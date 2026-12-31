import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from './config/env.js';
import { WhatsAppSender } from './adapters/whatsapp/sender.js';
import { InstagramSenderPlaceholder } from './adapters/instagram/placeholder.js';
import { SupabaseBotStore } from './services/supabase.js';
import { GeminiSalesAgent } from './services/gemini.js';
import { BotRouter } from './engine/router.js';
import { createBotServer } from './server.js';

function loadDotEnv(): void {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

loadDotEnv();
const config = loadConfig();

if (!config.supabaseUrl || !config.supabaseSecretKey) {
  console.error('[startup] Missing SUPABASE_URL or SUPABASE_SECRET_KEY in .env');
  process.exit(1);
}

const store = new SupabaseBotStore(config.supabaseUrl, config.supabaseSecretKey);
const whatsappSender = new WhatsAppSender({
  accessToken: config.whatsappAccessToken,
  phoneNumberId: config.whatsappPhoneNumberId,
  apiVersion: config.whatsappApiVersion,
});
const instagramSender = new InstagramSenderPlaceholder();

const agent = new GeminiSalesAgent({
  apiKey: config.geminiApiKey,
  model: config.geminiModel,
  storeWebUrl: config.storeWebUrl,
});

const router = new BotRouter({
  store,
  agent,
  senders: {
    whatsapp: whatsappSender,
    instagram: instagramSender,
  },
  storeWebUrl: config.storeWebUrl,
  ownerNotifyPhone: config.ownerNotifyPhone,
});

const server = createBotServer({
  config,
  store,
  router,
  whatsappSender,
});

server.listen(config.port, () => {
  console.log(`[bot-proteinice] listening on http://localhost:${config.port}`);
});
