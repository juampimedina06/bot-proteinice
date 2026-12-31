import type { CatalogSnapshot, IncomingMessage, OrderSummary, OutgoingMessage } from '../domain/types.js';

export type RuleMatch =
  | { matched: false }
  | { matched: true; reply: OutgoingMessage; handoffReason?: string };

export interface RuleContext {
  catalog: () => Promise<CatalogSnapshot>;
  latestOrder: () => Promise<OrderSummary | null>;
  storeWebUrl: string;
}

function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[¡!¿?.,;:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatArs(amount: number): string {
  return `$${amount.toLocaleString('es-AR')}`;
}

export function formatCatalogText(catalog: CatalogSnapshot): string {
  const lines: string[] = [];

  if (!catalog.store.ordersOpen) {
    lines.push(catalog.store.closedMessage);
    if (catalog.store.openingHours) {
      lines.push(`Horarios: ${catalog.store.openingHours}`);
    }
    lines.push('');
  }

  const availableFlavors = catalog.flavors.filter((f) => f.available);
  lines.push('Sabores disponibles hoy:');
  for (const flavor of availableFlavors) {
    lines.push(`- ${flavor.name}`);
  }

  if (catalog.sizes.length > 0) {
    lines.push('');
    lines.push('Potes:');
    for (const size of catalog.sizes) {
      const protein = size.proteinGrams > 0 ? ` (${size.proteinGrams}g proteina)` : '';
      lines.push(
        `- ${size.label}${protein}: Retiro ${formatArs(size.pricePickup)} | Delivery ${formatArs(size.priceDelivery)}`
      );
    }
  }

  const activeCombos = catalog.combos.filter((c) => c.available);
  if (activeCombos.length > 0) {
    lines.push('');
    lines.push('Combos:');
    for (const combo of activeCombos) {
      lines.push(`- ${combo.name}: ${formatArs(combo.price)}`);
    }
  }

  lines.push('');
  lines.push('Decime que sabores y tamaño queres y te armo el pedido ahora.');
  return lines.join('\n');
}

export function formatOrderStatusText(order: OrderSummary): string {
  const statusLabels: Record<OrderSummary['status'], string> = {
    new: 'Recibido (pendiente de preparacion)',
    preparing: 'En preparacion',
    ready:
      order.deliveryMode === 'd'
        ? 'Listo y saliendo para delivery'
        : 'Listo para retirar',
    delivered: 'Entregado',
    cancelled: 'Cancelado',
  };

  const modeLabel = order.deliveryMode === 'd' ? 'Delivery' : 'Retiro';
  return [
    `Pedido #${order.number} (${modeLabel})`,
    `Estado: ${statusLabels[order.status]}`,
    `Total: ${formatArs(order.total)}`,
  ].join('\n');
}

const GREETING_PATTERNS = new Set([
  'hola',
  'holaa',
  'holaaa',
  'buenas',
  'buen dia',
  'buenos dias',
  'buenas tardes',
  'buenas noches',
  'menu',
  'inicio',
  'hi',
  'hello',
]);

const CATALOG_PATTERNS = [
  'sabores',
  'gustos',
  'precios',
  'precio',
  'carta',
  'catalogo',
  'combos',
  'cuanto sale',
  'cuanto cuesta',
  'que tienen',
];

const HOURS_PATTERNS = ['horario', 'horarios', 'estan abiertos', 'abierto', 'cuando abren'];

const ORDER_STATUS_PATTERNS = [
  'mi pedido',
  'estado de mi pedido',
  'donde esta mi pedido',
  'por donde viene',
  'ya salio',
  'esta llegando',
];

const HUMAN_PATTERNS = [
  'hablar con alguien',
  'hablar con una persona',
  'asesor',
  'humano',
  'reclamo',
  'queja',
  'mayorista',
  'revender',
];

/**
 * Layer 1 deterministic router ($0 LLM cost).
 * Resolves interactive buttons, greetings, FAQ, catalog, and order status directly from Supabase.
 */
export async function matchRule(msg: IncomingMessage, ctx: RuleContext): Promise<RuleMatch> {
  const buttonId = msg.interactiveId?.trim();
  const normalized = normalizeText(msg.text);

  if (buttonId === 'btn_humano' || HUMAN_PATTERNS.some((p) => normalized.includes(p))) {
    return {
      matched: true,
      handoffReason: `Solicitud directa del cliente: ${msg.text.slice(0, 120)}`,
      reply: {
        text: 'Te derivo con una persona del equipo ahora mismo. En breve te responden por aca.',
      },
    };
  }

  if (buttonId === 'btn_sabores' || CATALOG_PATTERNS.some((p) => normalized === p || normalized.startsWith(`${p} `))) {
    const catalog = await ctx.catalog();
    return {
      matched: true,
      reply: {
        text: formatCatalogText(catalog),
        buttons: [
          { id: 'btn_pedir', title: 'Hacer pedido' },
          { id: 'btn_estado', title: 'Mi pedido' },
          { id: 'btn_humano', title: 'Hablar con alguien' },
        ],
      },
    };
  }

  if (buttonId === 'btn_horarios' || HOURS_PATTERNS.some((p) => normalized.includes(p))) {
    const catalog = await ctx.catalog();
    const statusLine = catalog.store.ordersOpen
      ? 'Estamos abiertos tomando pedidos.'
      : catalog.store.closedMessage;
    const hoursLine = catalog.store.openingHours ? `\nHorarios: ${catalog.store.openingHours}` : '';
    return {
      matched: true,
      reply: {
        text: `${statusLine}${hoursLine}`,
        buttons: [
          { id: 'btn_sabores', title: 'Ver sabores' },
          { id: 'btn_pedir', title: 'Hacer pedido' },
        ],
      },
    };
  }

  if (buttonId === 'btn_estado' || ORDER_STATUS_PATTERNS.some((p) => normalized.includes(p))) {
    const order = await ctx.latestOrder();
    if (!order) {
      return {
        matched: true,
        reply: {
          text: 'No encontre pedidos asociados a este numero. Queres hacer un pedido ahora?',
          buttons: [
            { id: 'btn_sabores', title: 'Ver sabores' },
            { id: 'btn_pedir', title: 'Hacer pedido' },
          ],
        },
      };
    }

    return {
      matched: true,
      reply: {
        text: formatOrderStatusText(order),
        buttons: [
          { id: 'btn_pedir', title: 'Nuevo pedido' },
          { id: 'btn_humano', title: 'Hablar con alguien' },
        ],
      },
    };
  }

  if (buttonId === 'btn_pedir' || normalized === 'quiero pedir' || normalized === 'hacer pedido') {
    const catalog = await ctx.catalog();
    if (!catalog.store.ordersOpen) {
      return {
        matched: true,
        reply: {
          text: catalog.store.closedMessage,
        },
      };
    }
    const webHint = ctx.storeWebUrl ? `\nTambien podes pedir directo desde la web: ${ctx.storeWebUrl}` : '';
    return {
      matched: true,
      reply: {
        text:
          'Genial! Contame que sabores queres, tamaño (1/4 o 1/2 kg) y si es retiro o delivery (con direccion).' +
          webHint,
      },
    };
  }

  if (GREETING_PATTERNS.has(normalized)) {
    const greetingName = msg.senderName ? ` ${msg.senderName.split(' ')[0]}` : '';
    return {
      matched: true,
      reply: {
        text: `Hola${greetingName}! Bienvenido a Protenice. Que te gustaria hacer hoy?`,
        buttons: [
          { id: 'btn_sabores', title: 'Ver sabores' },
          { id: 'btn_pedir', title: 'Hacer pedido' },
          { id: 'btn_estado', title: 'Mi pedido' },
        ],
      },
    };
  }

  return { matched: false };
}
