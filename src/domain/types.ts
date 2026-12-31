export type Channel = 'whatsapp' | 'instagram';

export type ConversationMode = 'bot' | 'human';

export interface IncomingMessage {
  channel: Channel;
  messageId: string;
  externalUserId: string;
  senderName?: string;
  text: string;
  interactiveId?: string;
  timestamp: string;
}

export interface ReplyButton {
  id: string;
  title: string;
}

export interface OutgoingMessage {
  text: string;
  buttons?: ReplyButton[];
}

export interface ConversationRecord {
  id: string;
  channel: Channel;
  externalId: string;
  phone: string | null;
  customerName: string | null;
  mode: ConversationMode;
  handoffReason: string | null;
  lastUserMessageAt: string | null;
}

export interface StoredMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string;
}

export interface FlavorItem {
  id: string;
  name: string;
  shortName: string;
  description: string;
  available: boolean;
}

export interface SizeItem {
  id: string;
  label: string;
  proteinGrams: number;
  pricePickup: number;
  priceDelivery: number;
}

export interface ComboItem {
  id: string;
  name: string;
  description: string;
  price: number;
  sizeId: string;
  potCount: number;
  allowMix: boolean;
  deliveries: number;
  available: boolean;
}

export interface StockItem {
  flavorId: string;
  sizeId: string;
  pots: number;
  tracked: boolean;
}

export interface StoreSettings {
  ordersOpen: boolean;
  closedMessage: string;
  openingHours: string;
}

export interface CatalogSnapshot {
  store: StoreSettings;
  flavors: FlavorItem[];
  sizes: SizeItem[];
  combos: ComboItem[];
  stock: StockItem[];
}

export type OrderStatus = 'new' | 'preparing' | 'ready' | 'delivered' | 'cancelled';

export interface OrderSummary {
  id: string;
  number: number;
  status: OrderStatus;
  deliveryMode: 'r' | 'd';
  customerName: string;
  customerPhone: string;
  customerAddress: string | null;
  total: number;
  shippingCost: number | null;
  createdAt: string;
}

export interface CreateOrderInput {
  idempotencyKey: string;
  name: string;
  phone: string;
  deliveryMode: 'r' | 'd';
  items: Record<string, number>;
  address?: string | null;
  note?: string | null;
}

export interface CreatedOrderResult {
  id: string;
  number: number;
  status: OrderStatus;
  deliveryMode: 'r' | 'd';
  subtotal: number;
  shippingCost: number | null;
  discount: number;
  total: number;
  replayed: boolean;
}

export interface ChannelSender {
  channel: Channel;
  sendMessage(recipientId: string, message: OutgoingMessage): Promise<void>;
  sendTemplate(
    recipientId: string,
    templateName: string,
    languageCode: string,
    bodyParams: string[]
  ): Promise<void>;
}
