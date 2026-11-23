import { markCard } from './events.js';

/**
 * The core uses only these Feishu operations. The host owns connections.
 * All methods return promises and must propagate failures (no blind mutation retries).
 * @typedef {Object} Transport
 * @property {(chatId: string, content: string|Object, uuid?: string) => Promise<string>} send A bot root post creates a topic.
 * @property {(topicId: string, content: string|Object, type?: string, uuid?: string) => Promise<string>} reply Reply in thread; default type is text.
 * @property {(messageId: string, card: Object) => Promise<unknown>} patch Update cards, titles and retire old cards.
 * @property {(messageId: string) => Promise<Object>} getMessage Fetch root metadata for recovery.
 * @property {(messageId: string, emojiType: string) => Promise<unknown>} [react] Optional fire-and-forget emoji receipt ack on a user message.
 * @property {string} [botOpenId] Own mention identity, supplied by the host or built-in transport.
 *
 * No resource download, chat-info, delete or separate topic API is used by the core.
 * threadMessages is a standalone selftest helper, not a required core operation.
 */
// Feishu answers a write to a deleted/withdrawn message with one of these.
export const DELETED_CODES = ['230011', '230031', '230110'];
const deletedError = error => DELETED_CODES.includes(String(error?.code ?? error?.response?.data?.code ?? ''));
// Last line of defence: nothing may be written into a topic whose root the user
// deleted. The guard sees every send/reply/patch and can also learn about a
// deletion from Feishu's error code. Dropping a send never fails the caller and
// never notifies anybody.
export function bridgeTransport(transport, { isDeleted = () => false, onDrop = () => {} } = {}) {
  for (const method of ['send', 'reply', 'patch', 'getMessage'])
    if (typeof transport?.[method] !== 'function') throw new TypeError(`Missing transport.${method}`);
  const guarded = async (target, call, fallback) => {
    if (target && isDeleted(target)) { await onDrop(target, 'deleted'); return fallback; }
    try { return await call(); }
    catch (error) {
      if (target && deletedError(error)) { await onDrop(target, 'deleted'); return fallback; }
      throw error;
    }
  };
  const dropped = id => id ?? 'om_dropped_' + String(Date.now());
  return {
    send: (chatId, content, uuid) => transport.send(chatId, markCard(content), uuid),
    reply: (topicId, content, type, uuid) => guarded(topicId,
      () => transport.reply(topicId, markCard(content), type, uuid), dropped()),
    patch: (id, card) => guarded(id, () => transport.patch(id, markCard(card)), undefined),
    getMessage: id => transport.getMessage(id),
    ...(typeof transport.react === 'function' ? {
      react: (messageId, emojiType) => (messageId && isDeleted(messageId))
        ? Promise.resolve(undefined)
        : transport.react(messageId, emojiType),
    } : {}),
    ...(typeof transport.streamCreate === 'function' && typeof transport.streamSend === 'function' &&
      typeof transport.streamContent === 'function' && typeof transport.streamOpen === 'function' && typeof transport.streamClose === 'function' ? {
        streamCreate: card => transport.streamCreate(markCard(card)),
        streamSend: (topicId, cardId, uuid) => transport.streamSend(topicId, cardId, uuid),
        streamContent: (cardId, elementId, content, sequence, uuid) => transport.streamContent(cardId, elementId, content, sequence, uuid),
        streamOpen: (cardId, sequence, uuid) => transport.streamOpen(cardId, sequence, uuid),
        streamClose: (cardId, sequence, uuid) => transport.streamClose(cardId, sequence, uuid),
      } : {}),
  };
}
