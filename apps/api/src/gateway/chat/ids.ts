/**
 * Chat messages among the stored messages. A chat message's id is
 * "<channel>.<conversation>.<message>", so a reply in its thread can be
 * matched to it, as an email's Message-ID is.
 */

export const chatMessageId = (channel: string, conversation: string, message: string): string => channel + '.' + conversation + '.' + message;

/** Where a stored chat message is: its channel, conversation and message. Null for anything else, such as an email. */
export function chatPlace(messageId: string | null): { channel: string; conversation: string; message: string } | null {
  const [, channel, conversation, message] = messageId?.match(/^([a-z][a-z0-9-]*)\.([^.]+)\.(.+)$/) ?? [];
  return channel && conversation && message ? { channel, conversation, message } : null;
}

/** A LIKE pattern for every message id that starts with this one. */
export const startingWith = (prefix: string): string => prefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
