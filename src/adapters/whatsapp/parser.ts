import type { IncomingMessage } from '../../domain/types.js';

interface MetaWebhookBody {
  entry?: Array<{
    changes?: Array<{
      value?: {
        contacts?: Array<{
          wa_id?: string;
          profile?: { name?: string };
        }>;
        messages?: Array<{
          id?: string;
          from?: string;
          timestamp?: string;
          type?: string;
          text?: { body?: string };
          interactive?: {
            type?: string;
            button_reply?: { id?: string; title?: string };
            list_reply?: { id?: string; title?: string };
          };
          button?: { payload?: string; text?: string };
        }>;
      };
    }>;
  }>;
}

export function parseWhatsAppWebhook(payload: unknown): IncomingMessage[] {
  const body = payload as MetaWebhookBody | null;
  if (!body?.entry || !Array.isArray(body.entry)) return [];

  const result: IncomingMessage[] = [];

  for (const entry of body.entry) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      const messages = value?.messages;
      if (!messages?.length) continue;

      const namesByWaId = new Map<string, string>();
      for (const contact of value?.contacts ?? []) {
        if (contact.wa_id && contact.profile?.name) {
          namesByWaId.set(contact.wa_id, contact.profile.name);
        }
      }

      for (const msg of messages) {
        if (!msg.id || !msg.from) continue;

        let text = '';
        let interactiveId: string | undefined;

        if (msg.type === 'text' && msg.text?.body) {
          text = msg.text.body.trim();
        } else if (msg.type === 'interactive') {
          const reply = msg.interactive?.button_reply ?? msg.interactive?.list_reply;
          if (reply) {
            interactiveId = reply.id;
            text = (reply.title ?? reply.id ?? '').trim();
          }
        } else if (msg.type === 'button' && msg.button) {
          interactiveId = msg.button.payload;
          text = (msg.button.text ?? msg.button.payload ?? '').trim();
        } else {
          // Unsupported media types (audio/image/sticker) are still surfaced as a placeholder
          // so the bot can guide the customer or hand off cleanly.
          text = `[${msg.type ?? 'mensaje no soportado'}]`;
        }

        if (!text && !interactiveId) continue;

        const tsSeconds = Number(msg.timestamp);
        const timestamp = Number.isFinite(tsSeconds)
          ? new Date(tsSeconds * 1000).toISOString()
          : new Date().toISOString();

        result.push({
          channel: 'whatsapp',
          messageId: msg.id,
          externalUserId: msg.from,
          senderName: namesByWaId.get(msg.from),
          text,
          interactiveId,
          timestamp,
        });
      }
    }
  }

  return result;
}
