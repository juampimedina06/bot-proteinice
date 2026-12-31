export interface AppConfig {
  port: number;
  panelOrigin: string;
  internalWebhookSecret: string;
  supabaseUrl: string;
  supabaseSecretKey: string;
  metaAppSecret: string;
  metaVerifyToken: string;
  whatsappAccessToken: string;
  whatsappPhoneNumberId: string;
  whatsappApiVersion: string;
  whatsappStatusTemplateName: string;
  whatsappStatusTemplateLang: string;
  geminiApiKey: string;
  geminiModel: string;
  ownerNotifyPhone: string;
  storeWebUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = Number(env.PORT ?? '3001');
  return {
    port: Number.isFinite(port) && port > 0 ? port : 3001,
    panelOrigin: env.PANEL_ORIGIN?.trim() || '*',
    internalWebhookSecret: env.INTERNAL_WEBHOOK_SECRET?.trim() ?? '',
    supabaseUrl: env.SUPABASE_URL?.trim() ?? '',
    supabaseSecretKey: env.SUPABASE_SECRET_KEY?.trim() ?? '',
    metaAppSecret: env.META_APP_SECRET?.trim() ?? '',
    metaVerifyToken: env.META_VERIFY_TOKEN?.trim() ?? '',
    whatsappAccessToken: env.WHATSAPP_ACCESS_TOKEN?.trim() ?? '',
    whatsappPhoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID?.trim() ?? '',
    whatsappApiVersion: env.WHATSAPP_API_VERSION?.trim() || 'v22.0',
    whatsappStatusTemplateName: env.WHATSAPP_STATUS_TEMPLATE_NAME?.trim() || 'order_status_update',
    whatsappStatusTemplateLang: env.WHATSAPP_STATUS_TEMPLATE_LANG?.trim() || 'es_AR',
    geminiApiKey: env.GEMINI_API_KEY?.trim() ?? '',
    geminiModel: env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
    ownerNotifyPhone: env.OWNER_NOTIFY_PHONE?.trim() ?? '',
    storeWebUrl: env.STORE_WEB_URL?.trim() || '',
  };
}
