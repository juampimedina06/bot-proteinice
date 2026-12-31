import { createHmac, randomUUID } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { normalizeArPhone } from '../domain/phone.js';
import type {
  CatalogSnapshot,
  Channel,
  ConversationMode,
  ConversationRecord,
  CreatedOrderResult,
  CreateOrderInput,
  OrderSummary,
  StoredMessage,
} from '../domain/types.js';

export interface BotStore {
  getCatalog(): Promise<CatalogSnapshot>;
  getLatestOrderByPhone(phone: string): Promise<OrderSummary | null>;
  createOrder(input: CreateOrderInput): Promise<{ ok: true; order: CreatedOrderResult } | { ok: false; code: string }>;
  getOrCreateConversation(
    channel: Channel,
    externalId: string,
    customerName?: string
  ): Promise<ConversationRecord>;
  getConversationById(conversationId: string): Promise<ConversationRecord | null>;
  findConversationByPhone(channel: Channel, phone: string): Promise<ConversationRecord | null>;
  isActiveStaffToken(jwt: string): Promise<boolean>;
  touchUserMessage(conversationId: string, timestamp: string, customerName?: string): Promise<void>;
  setConversationMode(conversationId: string, mode: ConversationMode, reason?: string | null): Promise<void>;
  recordMessage(conversationId: string, role: 'user' | 'assistant' | 'system', content: string, externalMessageId?: string): Promise<void>;
  getRecentMessages(conversationId: string, limit: number): Promise<StoredMessage[]>;
}

function hashBotClient(secret: string, phone: string): string {
  return createHmac('sha256', secret).update(`bot:${phone}`).digest('hex');
}

export class SupabaseBotStore implements BotStore {
  private readonly client: SupabaseClient;

  constructor(
    supabaseUrl: string,
    private readonly secretKey: string
  ) {
    this.client = createClient(supabaseUrl, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  async getCatalog(): Promise<CatalogSnapshot> {
    const [settingsRes, flavorsRes, sizesRes, combosRes, stockRes] = await Promise.all([
      this.client.from('store_settings').select('orders_open, closed_message, opening_hours').limit(1).maybeSingle(),
      this.client
        .from('flavors')
        .select('id, name, short_name, description, available, sort_order')
        .order('sort_order', { ascending: true }),
      this.client
        .from('sizes')
        .select('id, label, protein_grams, price_pickup, price_delivery, sort_order')
        .order('sort_order', { ascending: true }),
      this.client
        .from('combos')
        .select('id, name, description, price, size_id, pot_count, allow_mix, deliveries, available, sort_order')
        .order('sort_order', { ascending: true }),
      this.client.from('stock').select('flavor_id, size_id, pots, tracked'),
    ]);

    if (settingsRes.error || flavorsRes.error || sizesRes.error || combosRes.error || stockRes.error) {
      throw new Error('catalog_unavailable');
    }

    return {
      store: {
        ordersOpen: settingsRes.data?.orders_open ?? true,
        closedMessage: settingsRes.data?.closed_message ?? 'Por ahora no estamos tomando pedidos.',
        openingHours: settingsRes.data?.opening_hours ?? '',
      },
      flavors: (flavorsRes.data ?? []).map((f) => ({
        id: f.id,
        name: f.name,
        shortName: f.short_name,
        description: f.description ?? '',
        available: Boolean(f.available),
      })),
      sizes: (sizesRes.data ?? []).map((s) => ({
        id: s.id,
        label: s.label,
        proteinGrams: Number(s.protein_grams ?? 0),
        pricePickup: Number(s.price_pickup),
        priceDelivery: Number(s.price_delivery),
      })),
      combos: (combosRes.data ?? []).map((c) => ({
        id: c.id,
        name: c.name,
        description: c.description ?? '',
        price: Number(c.price),
        sizeId: c.size_id,
        potCount: Number(c.pot_count),
        allowMix: Boolean(c.allow_mix),
        deliveries: Number(c.deliveries ?? 1),
        available: Boolean(c.available),
      })),
      stock: (stockRes.data ?? []).map((st) => ({
        flavorId: st.flavor_id,
        sizeId: st.size_id,
        pots: Number(st.pots),
        tracked: Boolean(st.tracked),
      })),
    };
  }

  async getLatestOrderByPhone(phone: string): Promise<OrderSummary | null> {
    const normalized = normalizeArPhone(phone);
    if (!normalized) return null;

    const { data, error } = await this.client
      .from('orders')
      .select(
        'id, number, status, delivery_mode, customer_name, customer_phone, customer_address, total, shipping_cost, created_at'
      )
      .eq('customer_phone', normalized)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !data) return null;

    return {
      id: data.id,
      number: Number(data.number),
      status: data.status,
      deliveryMode: data.delivery_mode,
      customerName: data.customer_name,
      customerPhone: data.customer_phone,
      customerAddress: data.customer_address,
      total: Number(data.total),
      shippingCost: data.shipping_cost === null ? null : Number(data.shipping_cost),
      createdAt: data.created_at,
    };
  }

  async createOrder(
    input: CreateOrderInput
  ): Promise<{ ok: true; order: CreatedOrderResult } | { ok: false; code: string }> {
    const normalizedPhone = normalizeArPhone(input.phone);
    const { data, error } = await this.client.rpc('create_web_order', {
      p_idempotency_key: input.idempotencyKey,
      p_ip_hash: hashBotClient(this.secretKey, normalizedPhone || input.phone),
      p_name: input.name.trim(),
      p_phone: normalizedPhone || input.phone,
      p_delivery_mode: input.deliveryMode,
      p_items: input.items,
      p_address: input.deliveryMode === 'd' ? (input.address?.trim() ?? null) : null,
      p_note: input.note?.trim() || null,
    });

    if (error) {
      return { ok: false, code: error.message || 'order_failed' };
    }

    const row = data as Record<string, unknown> | null;
    if (!row || typeof row.number !== 'number') {
      return { ok: false, code: 'unexpected_response' };
    }

    return {
      ok: true,
      order: {
        id: String(row.id ?? ''),
        number: Number(row.number),
        status: (row.status as CreatedOrderResult['status']) ?? 'new',
        deliveryMode: (row.delivery_mode as 'r' | 'd') ?? input.deliveryMode,
        subtotal: Number(row.subtotal ?? 0),
        shippingCost: row.shipping_cost === null || row.shipping_cost === undefined ? null : Number(row.shipping_cost),
        discount: Number(row.discount ?? 0),
        total: Number(row.total ?? 0),
        replayed: row.replayed === true,
      },
    };
  }

  async getOrCreateConversation(
    channel: Channel,
    externalId: string,
    customerName?: string
  ): Promise<ConversationRecord> {
    const { data: existing, error: readErr } = await this.client
      .from('bot_conversations')
      .select('id, channel, external_id, phone, customer_name, mode, handoff_reason, last_user_message_at')
      .eq('channel', channel)
      .eq('external_id', externalId)
      .maybeSingle();

    if (readErr) throw new Error(`bot_conversations_read_failed:${readErr.message}`);
    if (existing) return mapConversation(existing);

    const phone = channel === 'whatsapp' ? normalizeArPhone(externalId) || null : null;
    const { data: created, error: insertErr } = await this.client
      .from('bot_conversations')
      .insert({
        channel,
        external_id: externalId,
        phone,
        customer_name: customerName ?? null,
        mode: 'bot',
      })
      .select('id, channel, external_id, phone, customer_name, mode, handoff_reason, last_user_message_at')
      .single();

    if (insertErr || !created) {
      throw new Error(`bot_conversations_insert_failed:${insertErr?.message ?? 'unknown'}`);
    }
    return mapConversation(created);
  }

  async getConversationById(conversationId: string): Promise<ConversationRecord | null> {
    const { data, error } = await this.client
      .from('bot_conversations')
      .select('id, channel, external_id, phone, customer_name, mode, handoff_reason, last_user_message_at')
      .eq('id', conversationId)
      .maybeSingle();

    if (error || !data) return null;
    return mapConversation(data);
  }

  async findConversationByPhone(channel: Channel, phone: string): Promise<ConversationRecord | null> {
    const normalized = normalizeArPhone(phone);
    if (!normalized) return null;

    const { data, error } = await this.client
      .from('bot_conversations')
      .select('id, channel, external_id, phone, customer_name, mode, handoff_reason, last_user_message_at')
      .eq('channel', channel)
      .eq('phone', normalized)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !data) return null;
    return mapConversation(data);
  }

  async isActiveStaffToken(jwt: string): Promise<boolean> {
    if (!jwt) return false;
    const { data: userData, error: userErr } = await this.client.auth.getUser(jwt);
    if (userErr || !userData?.user?.id) return false;

    const { data: staffRow, error: staffErr } = await this.client
      .from('staff')
      .select('active')
      .eq('user_id', userData.user.id)
      .maybeSingle();

    return !staffErr && staffRow?.active === true;
  }

  async touchUserMessage(conversationId: string, timestamp: string, customerName?: string): Promise<void> {
    const update: Record<string, unknown> = {
      last_user_message_at: timestamp,
      updated_at: new Date().toISOString(),
    };
    if (customerName) update.customer_name = customerName;

    await this.client.from('bot_conversations').update(update).eq('id', conversationId);
  }

  async setConversationMode(
    conversationId: string,
    mode: ConversationMode,
    reason: string | null = null
  ): Promise<void> {
    await this.client
      .from('bot_conversations')
      .update({
        mode,
        handoff_reason: mode === 'human' ? reason : null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', conversationId);
  }

  async recordMessage(
    conversationId: string,
    role: 'user' | 'assistant' | 'system',
    content: string,
    externalMessageId?: string
  ): Promise<void> {
    await this.client.from('bot_messages').insert({
      conversation_id: conversationId,
      role,
      content,
      external_message_id: externalMessageId ?? null,
    });
  }

  async getRecentMessages(conversationId: string, limit: number): Promise<StoredMessage[]> {
    const { data, error } = await this.client
      .from('bot_messages')
      .select('role, content, created_at')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error || !data) return [];

    return data
      .reverse()
      .map((row) => ({
        role: row.role as StoredMessage['role'],
        content: row.content,
        createdAt: row.created_at,
      }));
  }
}

function mapConversation(row: Record<string, unknown>): ConversationRecord {
  return {
    id: String(row.id),
    channel: row.channel as Channel,
    externalId: String(row.external_id),
    phone: row.phone ? String(row.phone) : null,
    customerName: row.customer_name ? String(row.customer_name) : null,
    mode: (row.mode as ConversationMode) ?? 'bot',
    handoffReason: row.handoff_reason ? String(row.handoff_reason) : null,
    lastUserMessageAt: row.last_user_message_at ? String(row.last_user_message_at) : null,
  };
}

/** In-memory store for automated tests and local dry runs. */
export class InMemoryBotStore implements BotStore {
  conversations = new Map<string, ConversationRecord>();
  messages = new Map<string, StoredMessage[]>();
  orders: OrderSummary[] = [];
  nextOrderNumber = 101;
  catalog: CatalogSnapshot;

  constructor(catalog: CatalogSnapshot) {
    this.catalog = catalog;
  }

  async getCatalog(): Promise<CatalogSnapshot> {
    return this.catalog;
  }

  async getLatestOrderByPhone(phone: string): Promise<OrderSummary | null> {
    const normalized = normalizeArPhone(phone);
    const matching = this.orders.filter((o) => normalizeArPhone(o.customerPhone) === normalized);
    return matching.at(-1) ?? null;
  }

  async createOrder(
    input: CreateOrderInput
  ): Promise<{ ok: true; order: CreatedOrderResult } | { ok: false; code: string }> {
    if (!this.catalog.store.ordersOpen) {
      return { ok: false, code: 'store_closed' };
    }
    const count = Object.values(input.items).reduce((acc, qty) => acc + qty, 0);
    if (count <= 0) return { ok: false, code: 'empty_order' };
    if (input.deliveryMode === 'd' && (!input.address || input.address.trim().length < 5)) {
      return { ok: false, code: 'invalid_address' };
    }

    const total = count * 8500;
    const orderNumber = this.nextOrderNumber++;
    const id = randomUUID();
    const normalized = normalizeArPhone(input.phone);

    this.orders.push({
      id,
      number: orderNumber,
      status: 'new',
      deliveryMode: input.deliveryMode,
      customerName: input.name,
      customerPhone: normalized,
      customerAddress: input.address ?? null,
      total,
      shippingCost: input.deliveryMode === 'd' ? 0 : null,
      createdAt: new Date().toISOString(),
    });

    return {
      ok: true,
      order: {
        id,
        number: orderNumber,
        status: 'new',
        deliveryMode: input.deliveryMode,
        subtotal: total,
        shippingCost: input.deliveryMode === 'd' ? 0 : null,
        discount: 0,
        total,
        replayed: false,
      },
    };
  }

  async getOrCreateConversation(
    channel: Channel,
    externalId: string,
    customerName?: string
  ): Promise<ConversationRecord> {
    const key = `${channel}:${externalId}`;
    const existing = this.conversations.get(key);
    if (existing) return existing;

    const record: ConversationRecord = {
      id: randomUUID(),
      channel,
      externalId,
      phone: channel === 'whatsapp' ? normalizeArPhone(externalId) || null : null,
      customerName: customerName ?? null,
      mode: 'bot',
      handoffReason: null,
      lastUserMessageAt: null,
    };
    this.conversations.set(key, record);
    return record;
  }

  async getConversationById(conversationId: string): Promise<ConversationRecord | null> {
    for (const conv of this.conversations.values()) {
      if (conv.id === conversationId) return conv;
    }
    return null;
  }

  async findConversationByPhone(channel: Channel, phone: string): Promise<ConversationRecord | null> {
    const normalized = normalizeArPhone(phone);
    for (const conv of this.conversations.values()) {
      if (conv.channel === channel && conv.phone === normalized) {
        return conv;
      }
    }
    return null;
  }

  validStaffTokens = new Set<string>();

  async isActiveStaffToken(jwt: string): Promise<boolean> {
    return this.validStaffTokens.has(jwt);
  }

  async touchUserMessage(conversationId: string, timestamp: string, customerName?: string): Promise<void> {
    for (const conv of this.conversations.values()) {
      if (conv.id === conversationId) {
        conv.lastUserMessageAt = timestamp;
        if (customerName) conv.customerName = customerName;
      }
    }
  }

  async setConversationMode(
    conversationId: string,
    mode: ConversationMode,
    reason: string | null = null
  ): Promise<void> {
    for (const conv of this.conversations.values()) {
      if (conv.id === conversationId) {
        conv.mode = mode;
        conv.handoffReason = mode === 'human' ? reason : null;
      }
    }
  }

  async recordMessage(
    conversationId: string,
    role: 'user' | 'assistant' | 'system',
    content: string
  ): Promise<void> {
    const list = this.messages.get(conversationId) ?? [];
    list.push({ role, content, createdAt: new Date().toISOString() });
    this.messages.set(conversationId, list);
  }

  async getRecentMessages(conversationId: string, limit: number): Promise<StoredMessage[]> {
    const list = this.messages.get(conversationId) ?? [];
    return list.slice(-limit);
  }
}
