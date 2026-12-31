import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { normalizeArPhone, toWhatsAppRecipient } from '../src/domain/phone.js';
import { verifyMetaSignature, verifyWebhookChallenge } from '../src/adapters/whatsapp/verify.js';
import { parseWhatsAppWebhook } from '../src/adapters/whatsapp/parser.js';
import { InMemoryBotStore } from '../src/services/supabase.js';
import { GeminiSalesAgent } from '../src/services/gemini.js';
import { BotRouter } from '../src/engine/router.js';
import { sendOrderNotification } from '../src/services/notifications.js';
import { createBotServer } from '../src/server.js';
import { loadConfig } from '../src/config/env.js';
import type { CatalogSnapshot, ChannelSender, OutgoingMessage } from '../src/domain/types.js';

const SAMPLE_CATALOG: CatalogSnapshot = {
  store: {
    ordersOpen: true,
    closedMessage: 'Cerramos por hoy, volvemos mañana a las 12.',
    openingHours: 'Mar a Dom 12:00 a 22:00',
  },
  flavors: [
    { id: 'choco', name: 'Chocolate', shortName: 'Choco', description: 'Cacao intenso', available: true },
    { id: 'cookies', name: 'Cookies & Cream', shortName: 'Cookies', description: 'Con galletitas', available: true },
    { id: 'dubai', name: 'Dubai', shortName: 'Dubai', description: 'Pistacho', available: false },
  ],
  sizes: [
    { id: 'q', label: '1/4 kg', proteinGrams: 22, pricePickup: 6500, priceDelivery: 7500 },
    { id: 'm', label: '1/2 kg', proteinGrams: 44, pricePickup: 11500, priceDelivery: 12500 },
  ],
  combos: [
    {
      id: 'sem',
      name: 'Pack Semanal',
      description: '3 potes de 1/4',
      price: 18000,
      sizeId: 'q',
      potCount: 3,
      allowMix: true,
      deliveries: 1,
      available: true,
    },
  ],
  stock: [
    { flavorId: 'choco', sizeId: 'm', pots: 10, tracked: true },
    { flavorId: 'cookies', sizeId: 'q', pots: 5, tracked: true },
  ],
};

class FakeWhatsAppSender implements ChannelSender {
  readonly channel = 'whatsapp' as const;
  sentMessages: Array<{ to: string; message: OutgoingMessage }> = [];
  sentTemplates: Array<{ to: string; name: string; lang: string; params: string[] }> = [];

  async sendMessage(recipientId: string, message: OutgoingMessage): Promise<void> {
    this.sentMessages.push({ to: recipientId, message });
  }

  async sendTemplate(
    recipientId: string,
    templateName: string,
    languageCode: string,
    bodyParams: string[]
  ): Promise<void> {
    this.sentTemplates.push({ to: recipientId, name: templateName, lang: languageCode, params: bodyParams });
  }
}

describe('phone normalization', () => {
  it('normalizes Argentine WhatsApp numbers to 10 digits and back', () => {
    assert.equal(normalizeArPhone('5493511234567'), '3511234567');
    assert.equal(normalizeArPhone('+54 9 11 15 2345-6789'), '1123456789');
    assert.equal(normalizeArPhone('0351 15 1234567'), '3511234567');
    assert.equal(toWhatsAppRecipient('3511234567'), '5493511234567');
  });
});

describe('Meta webhook security & parser', () => {
  it('verifies valid HMAC-SHA256 signature and rejects tampered body', () => {
    const secret = 'test-app-secret';
    const raw = Buffer.from('{"entry":[]}');
    const sig = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;

    assert.equal(verifyMetaSignature(raw, sig, secret), true);
    assert.equal(verifyMetaSignature(Buffer.from('{"entry":[1]}'), sig, secret), false);
    assert.equal(verifyMetaSignature(raw, 'sha256=deadbeef', secret), false);
  });

  it('verifies GET webhook challenge', () => {
    const url = new URL('http://localhost/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=tok&hub.challenge=12345');
    assert.deepEqual(verifyWebhookChallenge(url, 'tok'), { ok: true, challenge: '12345' });
    assert.deepEqual(verifyWebhookChallenge(url, 'wrong'), { ok: false });
  });

  it('parses text and interactive button replies', () => {
    const messages = parseWhatsAppWebhook({
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: '5493511234567', profile: { name: 'Juan Perez' } }],
                messages: [
                  { id: 'wamid.1', from: '5493511234567', timestamp: '1700000000', type: 'text', text: { body: 'Hola' } },
                  {
                    id: 'wamid.2',
                    from: '5493511234567',
                    timestamp: '1700000005',
                    type: 'interactive',
                    interactive: {
                      type: 'button_reply',
                      button_reply: { id: 'btn_sabores', title: 'Ver sabores' },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    assert.equal(messages.length, 2);
    assert.equal(messages[0]?.text, 'Hola');
    assert.equal(messages[0]?.senderName, 'Juan Perez');
    assert.equal(messages[1]?.interactiveId, 'btn_sabores');
  });
});

describe('Hybrid BotRouter (Layer 1 rules -> Layer 2 Gemini -> Layer 3 handoff)', () => {
  it('answers greetings and catalog queries in Layer 1 without calling Gemini', async () => {
    const store = new InMemoryBotStore(SAMPLE_CATALOG);
    const sender = new FakeWhatsAppSender();
    let geminiCalls = 0;

    const agent = new GeminiSalesAgent({
      apiKey: 'fake-key',
      model: 'gemini-2.5-flash',
      storeWebUrl: 'https://protenice.com',
      fetchImpl: async () => {
        geminiCalls++;
        throw new Error('Gemini should not be called for Layer 1 rules');
      },
    });

    const router = new BotRouter({
      store,
      agent,
      senders: { whatsapp: sender },
      storeWebUrl: 'https://protenice.com',
    });

    const r1 = await router.handleIncoming({
      channel: 'whatsapp',
      messageId: 'm1',
      externalUserId: '5493511234567',
      senderName: 'Juampi',
      text: 'Hola!',
      timestamp: new Date().toISOString(),
    });
    assert.equal(r1.layer, 'rules');
    assert.equal(sender.sentMessages[0]?.message.buttons?.length, 3);

    const r2 = await router.handleIncoming({
      channel: 'whatsapp',
      messageId: 'm2',
      externalUserId: '5493511234567',
      text: 'que sabores tienen',
      interactiveId: 'btn_sabores',
      timestamp: new Date().toISOString(),
    });
    assert.equal(r2.layer, 'rules');
    assert.match(sender.sentMessages[1]!.message.text, /Chocolate/);
    assert.doesNotMatch(sender.sentMessages[1]!.message.text, /Dubai/);
    assert.equal(geminiCalls, 0);
  });

  it('uses Gemini tool calling to create a real order and silences bot after human handoff', async () => {
    const store = new InMemoryBotStore(SAMPLE_CATALOG);
    const sender = new FakeWhatsAppSender();
    let turn = 0;

    const agent = new GeminiSalesAgent({
      apiKey: 'fake-key',
      model: 'gemini-2.5-flash',
      storeWebUrl: 'https://protenice.com',
      fetchImpl: async () => {
        turn++;
        const payload =
          turn === 1
            ? {
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          functionCall: {
                            name: 'create_order',
                            args: {
                              name: 'Juampi',
                              delivery_mode: 'r',
                              items: { 'h|choco|m': 1 },
                            },
                          },
                        },
                      ],
                    },
                  },
                ],
              }
            : {
                candidates: [
                  {
                    content: {
                      parts: [{ text: 'Listo Juampi! Cargue tu pedido #101 de Chocolate 1/2 kg para retirar.' }],
                    },
                  },
                ],
              };

        return new Response(JSON.stringify(payload), { status: 200 });
      },
    });

    const router = new BotRouter({
      store,
      agent,
      senders: { whatsapp: sender },
      storeWebUrl: 'https://protenice.com',
      ownerNotifyPhone: '5493519999999',
    });

    const res = await router.handleIncoming({
      channel: 'whatsapp',
      messageId: 'm-ai-1',
      externalUserId: '5493511234567',
      senderName: 'Juampi',
      text: 'Quiero pedir medio kilo de chocolate para retirar, soy Juampi',
      timestamp: new Date().toISOString(),
    });

    assert.equal(res.layer, 'gemini');
    assert.equal(store.orders.length, 1);
    assert.equal(store.orders[0]?.number, 101);
    assert.match(sender.sentMessages[0]!.message.text, /#101/);

    // Customer asks for human -> pauses bot & notifies owner
    const handoff = await router.handleIncoming({
      channel: 'whatsapp',
      messageId: 'm-human-1',
      externalUserId: '5493511234567',
      senderName: 'Juampi',
      text: 'Quiero hablar con alguien por un reclamo',
      timestamp: new Date().toISOString(),
    });
    assert.equal(handoff.layer, 'rules');
    assert.equal(sender.sentMessages.some((m) => m.to === '5493519999999'), true);

    // Next message while paused should NOT send any bot reply
    const countBefore = sender.sentMessages.length;
    const paused = await router.handleIncoming({
      channel: 'whatsapp',
      messageId: 'm-paused-1',
      externalUserId: '5493511234567',
      text: 'Hola siguen ahi?',
      timestamp: new Date().toISOString(),
    });
    assert.equal(paused.layer, 'human_paused');
    assert.equal(sender.sentMessages.length, countBefore);
  });
});

describe('Panel order status notifications (24h window)', () => {
  it('uses free text within 24h window and approved template outside 24h window', async () => {
    const store = new InMemoryBotStore(SAMPLE_CATALOG);
    const sender = new FakeWhatsAppSender();
    const now = Date.parse('2026-12-30T20:00:00Z');

    const conv = await store.getOrCreateConversation('whatsapp', '5493511234567', 'Juampi');
    await store.touchUserMessage(conv.id, '2026-12-30T19:00:00Z', 'Juampi');

    const r1 = await sendOrderNotification(
      {
        orderNumber: 55,
        customerName: 'Juampi',
        customerPhone: '3511234567',
        deliveryMode: 'd',
        event: 'outside',
      },
      {
        store,
        whatsappSender: sender,
        templateName: 'order_status_update',
        templateLang: 'es_AR',
        now: () => now,
      }
    );
    assert.deepEqual(r1, { sent: true, mode: 'free_text' });
    assert.match(sender.sentMessages[0]!.message.text, /afuera con tu pedido #55/);

    // Now simulate 30 hours later -> must fall back to approved WhatsApp template
    const r2 = await sendOrderNotification(
      {
        orderNumber: 55,
        customerName: 'Juampi',
        customerPhone: '3511234567',
        deliveryMode: 'd',
        event: 'on_the_way',
      },
      {
        store,
        whatsappSender: sender,
        templateName: 'order_status_update',
        templateLang: 'es_AR',
        now: () => now + 30 * 60 * 60 * 1000,
      }
    );
    assert.deepEqual(r2, { sent: true, mode: 'template' });
    assert.equal(sender.sentTemplates[0]?.name, 'order_status_update');
  });
});

describe('Panel human reply endpoint (Bearer staff JWT)', () => {
  it('sends reply from official WhatsApp number and switches conversation to human mode', async () => {
    const store = new InMemoryBotStore(SAMPLE_CATALOG);
    store.validStaffTokens.add('valid-staff-jwt');
    const sender = new FakeWhatsAppSender();
    const conv = await store.getOrCreateConversation('whatsapp', '5493511234567', 'Juampi');

    const config = loadConfig({ PORT: '0', INTERNAL_WEBHOOK_SECRET: 'sec' });
    const agent = new GeminiSalesAgent({ apiKey: '', model: 'gemini-2.5-flash', storeWebUrl: '' });
    const router = new BotRouter({ store, agent, senders: { whatsapp: sender }, storeWebUrl: '' });
    const server = createBotServer({ config, store, router, whatsappSender: sender });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/api/panel/conversations/${conv.id}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer bad-token' },
        body: JSON.stringify({ text: 'Hola!' }),
      });
      assert.equal(unauth.status, 401);

      const ok = await fetch(`http://127.0.0.1:${port}/api/panel/conversations/${conv.id}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-staff-jwt' },
        body: JSON.stringify({ text: 'Hola Juampi, te hablo desde el local!' }),
      });
      assert.equal(ok.status, 200);
      assert.equal(sender.sentMessages[0]?.to, '5493511234567');
      assert.equal(sender.sentMessages[0]?.message.text, 'Hola Juampi, te hablo desde el local!');
      assert.equal((await store.getConversationById(conv.id))?.mode, 'human');
    } finally {
      server.close();
    }
  });
});
