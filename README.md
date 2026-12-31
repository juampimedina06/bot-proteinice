# bot-proteinice

WhatsApp (and future Instagram) sales & order-status bot for Protenice, connected to the shared Supabase database (`protenice-web-2` + `pedidos`).

## Architecture

1. **Layer 1 — Deterministic rules (`src/engine/rules.ts`)**: $0 LLM cost. Handles interactive WhatsApp buttons, greetings, live flavors/prices/combos, store hours, order status lookup, and direct human handoff.
2. **Layer 2 — Gemini Flash with Function Calling (`src/services/gemini.ts`)**: Runs only when Layer 1 does not match. Calls real Supabase tools (`get_catalog_and_stock`, `get_order_status`, `create_order`, `handoff_to_human`) so the model never invents prices or stock.
3. **Layer 3 — Human Handoff (`src/engine/router.ts`)**: Sets `bot_conversations.mode = 'human'`, silences the bot for that chat, and optionally notifies `OWNER_NOTIFY_PHONE`.
4. **Panel Status Notifications (`src/services/notifications.ts`)**: Sends WhatsApp updates (`preparing`, `ready`, `on_the_way`, `outside`, `delivered`, `cancelled`) respecting Meta's 24-hour customer service window (free text within 24h, approved template outside 24h).

## Setup

1. Copy `.env.example` to `.env` and fill in:
   - `SUPABASE_URL` and `SUPABASE_SECRET_KEY` (same project as `protenice-web-2`)
   - `META_APP_SECRET`, `META_VERIFY_TOKEN`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`
   - `GEMINI_API_KEY`
   - `INTERNAL_WEBHOOK_SECRET`
2. Apply `supabase/migrations/001_bot_tables.sql` in your Supabase SQL Editor.
3. Install & run:
   ```bash
   npm install
   npm run dev
   ```
4. Expose the webhook over HTTPS (e.g. Cloudflare Tunnel / ngrok locally, or deploy to Railway/Render/Fly.io) and configure Meta Webhook URL to `https://<your-domain>/webhooks/whatsapp` subscribed to `messages`.

## Endpoints

- `GET /health` — health check
- `GET /webhooks/whatsapp` — Meta webhook verification
- `POST /webhooks/whatsapp` — Meta incoming messages (`X-Hub-Signature-256` verified)
- `POST /api/webhooks/order-status` — Supabase Database Webhook on `orders` UPDATE (`x-webhook-secret`)
- `POST /api/panel/notify` — On-demand panel alerts (`on_the_way`, `outside`) (`x-webhook-secret`)
- `POST /api/panel/conversations/:id/mode` — Toggle `bot` / `human` mode (`x-webhook-secret`)
