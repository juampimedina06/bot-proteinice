import { createServer, type IncomingMessage as HttpRequest, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AppConfig } from './config/env.js';
import type { BotRouter } from './engine/router.js';
import type { BotStore } from './services/supabase.js';
import { parseWhatsAppWebhook } from './adapters/whatsapp/parser.js';
import { verifyMetaSignature, verifyWebhookChallenge } from './adapters/whatsapp/verify.js';
import {
  sendOrderNotification,
  type PanelNotificationEvent,
} from './services/notifications.js';
import type { ChannelSender, ConversationMode, OrderStatus } from './domain/types.js';

export interface ServerDeps {
  config: AppConfig;
  store: BotStore;
  router: BotRouter;
  whatsappSender: ChannelSender;
  log?: (message: string, detail?: Record<string, unknown>) => void;
}

const MAX_BODY_BYTES = 1_048_576; // 1 MB

async function readRawBody(req: HttpRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error('payload_too_large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function corsHeaders(panelOrigin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': panelOrigin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-webhook-secret',
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(json);
}

function verifyInternalSecret(req: HttpRequest, expected: string): boolean {
  if (!expected) return false;
  const header = req.headers['x-webhook-secret'];
  const provided = Array.isArray(header) ? header[0] : header;
  if (!provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function authorizePanel(req: HttpRequest, expectedSecret: string, store: BotStore): Promise<boolean> {
  if (verifyInternalSecret(req, expectedSecret)) return true;
  const authHeader = req.headers.authorization;
  const value = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!value?.startsWith('Bearer ')) return false;
  const token = value.slice('Bearer '.length).trim();
  return store.isActiveStaffToken(token);
}

export function createBotServer(deps: ServerDeps): Server {
  const log = deps.log ?? ((msg, detail) => console.log(msg, detail ?? ''));

  return createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const cors = corsHeaders(deps.config.panelOrigin);

    if (method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    try {
      if (method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'bot-proteinice' }, cors);
      }

      // Meta WhatsApp Webhook verification
      if (method === 'GET' && url.pathname === '/webhooks/whatsapp') {
        const check = verifyWebhookChallenge(url, deps.config.metaVerifyToken);
        if (!check.ok) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(check.challenge);
        return;
      }

      // Meta WhatsApp incoming messages
      if (method === 'POST' && url.pathname === '/webhooks/whatsapp') {
        const rawBody = await readRawBody(req);
        const signature = req.headers['x-hub-signature-256'];
        const sigValue = Array.isArray(signature) ? signature[0] : signature;

        if (!verifyMetaSignature(rawBody, sigValue, deps.config.metaAppSecret)) {
          return sendJson(res, 401, { error: 'invalid_signature' });
        }

        let payload: unknown;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          return sendJson(res, 400, { error: 'invalid_json' });
        }

        // Meta requires a fast 200 OK; process messages asynchronously.
        const messages = parseWhatsAppWebhook(payload);
        sendJson(res, 200, { received: messages.length });

        for (const msg of messages) {
          deps.router.handleIncoming(msg).catch((err) => {
            log('[webhook] message processing failed', {
              messageId: msg.messageId,
              error: err instanceof Error ? err.message : 'unknown',
            });
          });
        }
        return;
      }

      // Supabase Database Webhook on `orders` UPDATE
      if (method === 'POST' && url.pathname === '/api/webhooks/order-status') {
        if (!verifyInternalSecret(req, deps.config.internalWebhookSecret)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }
        const rawBody = await readRawBody(req);
        const body = JSON.parse(rawBody.toString('utf8')) as {
          type?: string;
          record?: {
            number?: number;
            status?: OrderStatus;
            delivery_mode?: 'r' | 'd';
            customer_name?: string;
            customer_phone?: string;
          };
          old_record?: { status?: OrderStatus };
        };

        const rec = body.record;
        if (!rec?.status || !rec.customer_phone || typeof rec.number !== 'number') {
          return sendJson(res, 400, { error: 'invalid_record' });
        }
        if (body.old_record?.status === rec.status) {
          return sendJson(res, 200, { sent: false, reason: 'status_unchanged' });
        }

        const result = await sendOrderNotification(
          {
            orderNumber: rec.number,
            customerName: rec.customer_name ?? 'Cliente',
            customerPhone: rec.customer_phone,
            deliveryMode: rec.delivery_mode === 'd' ? 'd' : 'r',
            event: rec.status,
          },
          {
            store: deps.store,
            whatsappSender: deps.whatsappSender,
            templateName: deps.config.whatsappStatusTemplateName,
            templateLang: deps.config.whatsappStatusTemplateLang,
          }
        );

        return sendJson(res, 200, result);
      }

      // Panel trigger for custom delivery alerts ("on_the_way" / "outside")
      if (method === 'POST' && url.pathname === '/api/panel/notify') {
        if (!(await authorizePanel(req, deps.config.internalWebhookSecret, deps.store))) {
          return sendJson(res, 401, { error: 'unauthorized' }, cors);
        }
        const rawBody = await readRawBody(req);
        const body = JSON.parse(rawBody.toString('utf8')) as {
          orderNumber?: number;
          customerName?: string;
          customerPhone?: string;
          deliveryMode?: 'r' | 'd';
          event?: PanelNotificationEvent;
        };

        if (!body.orderNumber || !body.customerPhone || !body.event) {
          return sendJson(res, 400, { error: 'missing_fields' }, cors);
        }

        const result = await sendOrderNotification(
          {
            orderNumber: body.orderNumber,
            customerName: body.customerName ?? 'Cliente',
            customerPhone: body.customerPhone,
            deliveryMode: body.deliveryMode === 'r' ? 'r' : 'd',
            event: body.event,
          },
          {
            store: deps.store,
            whatsappSender: deps.whatsappSender,
            templateName: deps.config.whatsappStatusTemplateName,
            templateLang: deps.config.whatsappStatusTemplateLang,
          }
        );

        return sendJson(res, 200, result, cors);
      }

      // Panel human reply sent from the official bot WhatsApp number
      const replyMatch = url.pathname.match(/^\/api\/panel\/conversations\/([^/]+)\/reply$/);
      if (method === 'POST' && replyMatch) {
        if (!(await authorizePanel(req, deps.config.internalWebhookSecret, deps.store))) {
          return sendJson(res, 401, { error: 'unauthorized' }, cors);
        }
        const conversationId = replyMatch[1]!;
        const rawBody = await readRawBody(req);
        const body = JSON.parse(rawBody.toString('utf8')) as { text?: string };
        const text = body.text?.trim() ?? '';
        if (!text || text.length > 2000) {
          return sendJson(res, 400, { error: 'invalid_text' }, cors);
        }

        const conversation = await deps.store.getConversationById(conversationId);
        if (!conversation) {
          return sendJson(res, 404, { error: 'conversation_not_found' }, cors);
        }

        await deps.whatsappSender.sendMessage(conversation.externalId, { text });
        await deps.store.setConversationMode(conversation.id, 'human', conversation.handoffReason ?? 'Respuesta manual desde el panel');
        await deps.store.recordMessage(conversation.id, 'assistant', text);
        return sendJson(res, 200, { ok: true, conversationId: conversation.id }, cors);
      }

      // Panel toggle to pause/resume bot for a conversation
      const modeMatch = url.pathname.match(/^\/api\/panel\/conversations\/([^/]+)\/mode$/);
      if (method === 'POST' && modeMatch) {
        if (!(await authorizePanel(req, deps.config.internalWebhookSecret, deps.store))) {
          return sendJson(res, 401, { error: 'unauthorized' }, cors);
        }
        const conversationId = modeMatch[1]!;
        const rawBody = await readRawBody(req);
        const body = JSON.parse(rawBody.toString('utf8')) as { mode?: ConversationMode; reason?: string };
        if (body.mode !== 'bot' && body.mode !== 'human') {
          return sendJson(res, 400, { error: 'invalid_mode' }, cors);
        }
        await deps.store.setConversationMode(conversationId, body.mode, body.reason ?? null);
        return sendJson(res, 200, { ok: true, conversationId, mode: body.mode }, cors);
      }

      sendJson(res, 404, { error: 'not_found' }, cors);
    } catch (err) {
      log('[server] request error', {
        path: url.pathname,
        error: err instanceof Error ? err.message : 'unknown',
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error' }, cors);
      }
    }
  });
}
