import { randomUUID } from 'node:crypto';
import type { BotStore } from './supabase.js';
import type { OutgoingMessage, StoredMessage } from '../domain/types.js';

export interface GeminiAgentConfig {
  apiKey: string;
  model: string;
  storeWebUrl: string;
  fetchImpl?: typeof fetch;
}

export interface AgentResult {
  reply: OutgoingMessage;
  handoffReason?: string;
}

interface GeminiPart {
  text?: string;
  functionCall?: {
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
}

interface GeminiContent {
  role: 'user' | 'model' | 'function';
  parts: GeminiPart[];
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: GeminiPart[];
    };
  }>;
}

const SYSTEM_INSTRUCTION = `Sos el asistente virtual de ventas de Protenice (helados proteicos).
Reglas estrictas:
1. Tu objetivo principal es ayudar al cliente y cerrar la venta de helado de forma amable, clara y breve (estilo WhatsApp, maximo 4-5 lineas por mensaje).
2. NUNCA inventes sabores, precios, combos ni stock. Siempre usa la herramienta get_catalog_and_stock para consultar datos reales.
3. Si el cliente pregunta por su pedido, usa get_order_status.
4. Para crear un pedido con create_order, primero asegurate de tener: nombre del cliente, items exactos (formato "h|<flavor_id>|<size_id>" como "h|choco|m" o combos "c|<combo_id>|<cantidad_chocolate>"), modalidad ("r" retiro o "d" delivery) y direccion si es delivery. Confirma el resumen con el cliente si falta algun dato.
5. Si el cliente tiene un reclamo, problema con un pago, consulta mayorista, alergia medica grave o pide hablar con una persona, llama inmediatamente a handoff_to_human.
6. Si el cliente habla de temas que no tienen nada que ver con Protenice, responde breve y redirigilo con buena onda a probar un helado.`;

const TOOL_DECLARATIONS = [
  {
    functionDeclarations: [
      {
        name: 'get_catalog_and_stock',
        description: 'Obtiene el catalogo actual de Protenice: sabores disponibles, precios de retiro/delivery, combos, stock y si la tienda esta abierta.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      {
        name: 'get_order_status',
        description: 'Consulta el estado del ultimo pedido del cliente actual en la base de datos.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      {
        name: 'create_order',
        description: 'Crea un pedido real en Supabase cuando el cliente confirmo productos, nombre y modalidad.',
        parameters: {
          type: 'OBJECT',
          properties: {
            name: { type: 'STRING', description: 'Nombre del cliente (2 a 80 caracteres).' },
            delivery_mode: { type: 'STRING', enum: ['r', 'd'], description: 'r para retiro, d para delivery.' },
            address: { type: 'STRING', description: 'Direccion de entrega (obligatoria si delivery_mode es d).' },
            note: { type: 'STRING', description: 'Nota opcional del cliente.' },
            items: {
              type: 'OBJECT',
              description: 'Mapa de clave de carrito a cantidad entera. Ej: {"h|choco|m": 1, "h|cookies|q": 2, "c|sem|1": 1}',
            },
          },
          required: ['name', 'delivery_mode', 'items'],
        },
      },
      {
        name: 'handoff_to_human',
        description: 'Deriva la conversacion a un vendedor humano y pausa el bot para casos importantes, reclamos o pedidos especiales.',
        parameters: {
          type: 'OBJECT',
          properties: {
            reason: { type: 'STRING', description: 'Motivo corto de la derivacion para el equipo.' },
          },
          required: ['reason'],
        },
      },
    ],
  },
];

export class GeminiSalesAgent {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: GeminiAgentConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async respond(params: {
    store: BotStore;
    customerPhone: string;
    customerName?: string;
    history: StoredMessage[];
    userMessage: string;
  }): Promise<AgentResult> {
    if (!this.config.apiKey) {
      return {
        handoffReason: 'gemini_not_configured',
        reply: {
          text: 'Te paso con alguien del equipo para responderte esto enseguida.',
        },
      };
    }

    const contents: GeminiContent[] = params.history
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

    contents.push({ role: 'user', parts: [{ text: params.userMessage }] });

    let handoffReason: string | undefined;

    // Bounded tool-calling loop (max 3 rounds) to prevent runaway token spend.
    for (let turn = 0; turn < 3; turn++) {
      const response = await this.callGemini(contents);
      const parts = response.candidates?.[0]?.content?.parts ?? [];
      const toolCalls = parts.filter((p) => p.functionCall);

      if (toolCalls.length === 0) {
        const text = parts
          .map((p) => p.text ?? '')
          .join('')
          .trim();

        return {
          handoffReason,
          reply: {
            text:
              text ||
              'Contame que sabor de helado te gustaria probar hoy y te armo el pedido.',
          },
        };
      }

      contents.push({ role: 'model', parts });

      const toolResponses: GeminiPart[] = [];
      for (const callPart of toolCalls) {
        const fn = callPart.functionCall!;
        const result = await this.executeTool(fn.name, fn.args ?? {}, params);
        if (fn.name === 'handoff_to_human') {
          handoffReason = String(fn.args?.reason ?? 'Derivacion solicitada por IA');
        }
        toolResponses.push({
          functionResponse: {
            name: fn.name,
            response: result,
          },
        });
      }

      contents.push({ role: 'function', parts: toolResponses });

      if (handoffReason) {
        return {
          handoffReason,
          reply: {
            text: 'Te derivo con una persona del equipo para ayudarte mejor con esto. En breve te escriben por aca.',
          },
        };
      }
    }

    return {
      reply: {
        text: 'Decime que sabores y tamaño queres y te ayudo a cargar el pedido.',
      },
    };
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    params: { store: BotStore; customerPhone: string; customerName?: string }
  ): Promise<Record<string, unknown>> {
    try {
      if (name === 'get_catalog_and_stock') {
        const catalog = await params.store.getCatalog();
        return { ok: true, catalog, storeWebUrl: this.config.storeWebUrl || null };
      }

      if (name === 'get_order_status') {
        const order = await params.store.getLatestOrderByPhone(params.customerPhone);
        return order ? { ok: true, order } : { ok: true, order: null };
      }

      if (name === 'create_order') {
        const rawItems = (args.items ?? {}) as Record<string, unknown>;
        const items: Record<string, number> = {};
        for (const [key, val] of Object.entries(rawItems)) {
          const qty = Number(val);
          if (Number.isInteger(qty) && qty > 0) items[key] = qty;
        }

        const created = await params.store.createOrder({
          idempotencyKey: randomUUID(),
          name: String(args.name ?? params.customerName ?? 'Cliente'),
          phone: params.customerPhone,
          deliveryMode: args.delivery_mode === 'd' ? 'd' : 'r',
          address: args.address ? String(args.address) : null,
          note: args.note ? String(args.note) : null,
          items,
        });

        return created.ok
          ? { ok: true, order: created.order }
          : { ok: false, errorCode: created.code };
      }

      if (name === 'handoff_to_human') {
        return { ok: true, escalated: true };
      }

      return { ok: false, error: `unknown_tool:${name}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'tool_error' };
    }
  }

  private async callGemini(contents: GeminiContent[]): Promise<GeminiResponse> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.config.model}:generateContent?key=${encodeURIComponent(this.config.apiKey)}`;

    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents,
        tools: TOOL_DECLARATIONS,
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: 350,
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`gemini_request_failed:${res.status}:${errText.slice(0, 200)}`);
    }

    return (await res.json()) as GeminiResponse;
  }
}
