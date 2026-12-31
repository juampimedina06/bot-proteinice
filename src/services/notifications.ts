import { toWhatsAppRecipient } from '../domain/phone.js';
import type { ChannelSender, OrderStatus } from '../domain/types.js';
import type { BotStore } from './supabase.js';

export type PanelNotificationEvent = OrderStatus | 'on_the_way' | 'outside';

export interface OrderNotificationPayload {
  orderNumber: number;
  customerName: string;
  customerPhone: string;
  deliveryMode: 'r' | 'd';
  event: PanelNotificationEvent;
}

export interface NotificationDeps {
  store: BotStore;
  whatsappSender: ChannelSender;
  templateName: string;
  templateLang: string;
  now?: () => number;
}

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export function buildNotificationCopy(payload: OrderNotificationPayload): string | null {
  const firstName = payload.customerName.trim().split(/\s+/)[0] || 'Hola';
  const num = payload.orderNumber;

  switch (payload.event) {
    case 'preparing':
      return `Hola ${firstName}! Ya estamos preparando tu pedido #${num} de Protenice.`;
    case 'ready':
      return payload.deliveryMode === 'd'
        ? `Hola ${firstName}! Tu pedido #${num} ya esta listo y saliendo para tu direccion.`
        : `Hola ${firstName}! Tu pedido #${num} ya esta listo para retirar.`;
    case 'on_the_way':
      return `Hola ${firstName}! Tu pedido #${num} ya esta en camino y llegando a tu direccion.`;
    case 'outside':
      return `Hola ${firstName}! Ya estamos afuera con tu pedido #${num}.`;
    case 'delivered':
      return `Pedido #${num} entregado. Gracias por elegir Protenice! Que lo disfrutes.`;
    case 'cancelled':
      return `Hola ${firstName}, tu pedido #${num} fue cancelado. Si queres coordinar otro, escribinos por aca.`;
    case 'new':
      return null;
  }
}

export function isWithin24hWindow(lastUserMessageAt: string | null, nowMs: number): boolean {
  if (!lastUserMessageAt) return false;
  const lastMs = Date.parse(lastUserMessageAt);
  if (!Number.isFinite(lastMs)) return false;
  return nowMs - lastMs < TWENTY_FOUR_HOURS_MS;
}

export async function sendOrderNotification(
  payload: OrderNotificationPayload,
  deps: NotificationDeps
): Promise<{ sent: boolean; mode: 'skipped' | 'free_text' | 'template' }> {
  const text = buildNotificationCopy(payload);
  if (!text) return { sent: false, mode: 'skipped' };

  const recipient = toWhatsAppRecipient(payload.customerPhone);
  if (!recipient) return { sent: false, mode: 'skipped' };

  const conversation = await deps.store.findConversationByPhone('whatsapp', payload.customerPhone);
  const nowMs = (deps.now ?? Date.now)();

  if (conversation && isWithin24hWindow(conversation.lastUserMessageAt, nowMs)) {
    await deps.whatsappSender.sendMessage(recipient, { text });
    await deps.store.recordMessage(conversation.id, 'assistant', text);
    return { sent: true, mode: 'free_text' };
  }

  // Outside Meta's 24h window (or web order with no prior chat): use approved utility template.
  await deps.whatsappSender.sendTemplate(recipient, deps.templateName, deps.templateLang, [
    payload.customerName.trim().split(/\s+/)[0] || 'Cliente',
    String(payload.orderNumber),
    text,
  ]);

  if (conversation) {
    await deps.store.recordMessage(conversation.id, 'assistant', `[template:${deps.templateName}] ${text}`);
  }
  return { sent: true, mode: 'template' };
}
