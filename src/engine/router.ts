import type { BotStore } from '../services/supabase.js';
import type { GeminiSalesAgent } from '../services/gemini.js';
import type { Channel, ChannelSender, IncomingMessage } from '../domain/types.js';
import { toWhatsAppRecipient } from '../domain/phone.js';
import { matchRule } from './rules.js';

export interface BotRouterDeps {
  store: BotStore;
  agent: GeminiSalesAgent;
  senders: Partial<Record<Channel, ChannelSender>>;
  storeWebUrl: string;
  ownerNotifyPhone?: string;
  log?: (message: string, detail?: Record<string, unknown>) => void;
}

const MAX_SEEN_IDS = 1000;
const HISTORY_LIMIT = 8;

export class BotRouter {
  private readonly seenMessageIds = new Set<string>();
  private readonly log: (message: string, detail?: Record<string, unknown>) => void;

  constructor(private readonly deps: BotRouterDeps) {
    this.log = deps.log ?? ((msg, detail) => console.log(msg, detail ?? ''));
  }

  async handleIncoming(msg: IncomingMessage): Promise<{ handled: boolean; layer: 'duplicate' | 'human_paused' | 'rules' | 'gemini' }> {
    if (this.seenMessageIds.has(msg.messageId)) {
      return { handled: false, layer: 'duplicate' };
    }
    this.trackSeen(msg.messageId);

    const sender = this.deps.senders[msg.channel];
    if (!sender) {
      this.log('[router] no sender configured for channel', { channel: msg.channel });
      return { handled: false, layer: 'rules' };
    }

    const conversation = await this.deps.store.getOrCreateConversation(
      msg.channel,
      msg.externalUserId,
      msg.senderName
    );

    await this.deps.store.touchUserMessage(conversation.id, msg.timestamp, msg.senderName);
    await this.deps.store.recordMessage(conversation.id, 'user', msg.text, msg.messageId);

    if (conversation.mode === 'human') {
      return { handled: true, layer: 'human_paused' };
    }

    // Layer 1: deterministic rules ($0 LLM tokens)
    const rule = await matchRule(msg, {
      catalog: () => this.deps.store.getCatalog(),
      latestOrder: () => this.deps.store.getLatestOrderByPhone(conversation.phone ?? msg.externalUserId),
      storeWebUrl: this.deps.storeWebUrl,
    });

    if (rule.matched) {
      if (rule.handoffReason) {
        await this.escalateToHuman(conversation.id, msg, rule.handoffReason);
      }
      await sender.sendMessage(msg.externalUserId, rule.reply);
      await this.deps.store.recordMessage(conversation.id, 'assistant', rule.reply.text);
      return { handled: true, layer: 'rules' };
    }

    // Layer 2: Gemini Flash with bounded history + Supabase function calling
    const history = await this.deps.store.getRecentMessages(conversation.id, HISTORY_LIMIT);
    const priorHistory = history.slice(0, -1); // exclude the current message we just stored

    const aiResult = await this.deps.agent.respond({
      store: this.deps.store,
      customerPhone: conversation.phone ?? msg.externalUserId,
      customerName: conversation.customerName ?? msg.senderName,
      history: priorHistory,
      userMessage: msg.text,
    });

    if (aiResult.handoffReason) {
      await this.escalateToHuman(conversation.id, msg, aiResult.handoffReason);
    }

    await sender.sendMessage(msg.externalUserId, aiResult.reply);
    await this.deps.store.recordMessage(conversation.id, 'assistant', aiResult.reply.text);
    return { handled: true, layer: 'gemini' };
  }

  private async escalateToHuman(conversationId: string, msg: IncomingMessage, reason: string): Promise<void> {
    await this.deps.store.setConversationMode(conversationId, 'human', reason);

    const ownerPhone = this.deps.ownerNotifyPhone?.trim();
    const waSender = this.deps.senders.whatsapp;
    if (!ownerPhone || !waSender) return;

    try {
      const customerLabel = msg.senderName ? `${msg.senderName} (${msg.externalUserId})` : msg.externalUserId;
      await waSender.sendMessage(toWhatsAppRecipient(ownerPhone), {
        text: `Derivacion a humano (${msg.channel}):\nCliente: ${customerLabel}\nMotivo: ${reason}\nUltimo mensaje: "${msg.text.slice(0, 200)}"`,
      });
    } catch (err) {
      this.log('[router] failed to notify owner on handoff', {
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  private trackSeen(id: string): void {
    this.seenMessageIds.add(id);
    if (this.seenMessageIds.size > MAX_SEEN_IDS) {
      const first = this.seenMessageIds.values().next().value;
      if (first) this.seenMessageIds.delete(first);
    }
  }
}
