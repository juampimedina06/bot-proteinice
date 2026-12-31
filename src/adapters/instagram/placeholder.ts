import type { ChannelSender, OutgoingMessage } from '../../domain/types.js';

/**
 * Placeholder adapter for Instagram Messaging API.
 * Plug in Meta's Messenger/Instagram Send API when Instagram is connected.
 */
export class InstagramSenderPlaceholder implements ChannelSender {
  readonly channel = 'instagram' as const;

  async sendMessage(_recipientId: string, _message: OutgoingMessage): Promise<void> {
    throw new Error('instagram_channel_not_enabled_yet');
  }

  async sendTemplate(
    _recipientId: string,
    _templateName: string,
    _languageCode: string,
    _bodyParams: string[]
  ): Promise<void> {
    throw new Error('instagram_channel_not_enabled_yet');
  }
}
