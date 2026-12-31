import type { ChannelSender, OutgoingMessage } from '../../domain/types.js';

export interface WhatsAppSenderConfig {
  accessToken: string;
  phoneNumberId: string;
  apiVersion: string;
  fetchImpl?: typeof fetch;
}

export class WhatsAppSender implements ChannelSender {
  readonly channel = 'whatsapp' as const;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: WhatsAppSenderConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private get endpoint(): string {
    return `https://graph.facebook.com/${this.config.apiVersion}/${this.config.phoneNumberId}/messages`;
  }

  async sendMessage(recipientId: string, message: OutgoingMessage): Promise<void> {
    const buttons = message.buttons?.slice(0, 3);
    const payload =
      buttons && buttons.length > 0
        ? {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: recipientId,
            type: 'interactive',
            interactive: {
              type: 'button',
              body: { text: message.text.slice(0, 1024) },
              action: {
                buttons: buttons.map((b) => ({
                  type: 'reply',
                  reply: {
                    id: b.id.slice(0, 256),
                    title: b.title.slice(0, 20),
                  },
                })),
              },
            },
          }
        : {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: recipientId,
            type: 'text',
            text: {
              preview_url: false,
              body: message.text.slice(0, 4096),
            },
          };

    await this.post(payload);
  }

  async sendTemplate(
    recipientId: string,
    templateName: string,
    languageCode: string,
    bodyParams: string[]
  ): Promise<void> {
    const payload = {
      messaging_product: 'whatsapp',
      to: recipientId,
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
        components:
          bodyParams.length > 0
            ? [
                {
                  type: 'body',
                  parameters: bodyParams.map((text) => ({ type: 'text', text })),
                },
              ]
            : [],
      },
    };

    await this.post(payload);
  }

  private async post(body: Record<string, unknown>): Promise<void> {
    if (!this.config.accessToken || !this.config.phoneNumberId) {
      throw new Error('whatsapp_not_configured');
    }

    const res = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => '');
      throw new Error(`whatsapp_send_failed:${res.status}:${errorText.slice(0, 300)}`);
    }
  }
}
