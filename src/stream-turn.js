import { randomUUID } from 'node:crypto';
import { turnSignature } from './turns.js';

// A bounded component leaves headroom below Feishu's 30 KB card limit even
// for wide Unicode and escaped JSON. Splitting never drops a code point.
export function splitStreamText(text, limit = 1200) {
  const chars = Array.from(String(text ?? '')), parts = [];
  for (let i = 0; i < chars.length; i += limit) parts.push(chars.slice(i, i + limit).join(''));
  return parts.length ? parts : [''];
}

export class StreamTurns {
  constructor(bridge) {
    this.bridge = bridge;
    // Streaming buffers live in memory only. bridge.json used to be rewritten
    // for every preview/content byte, which cost ~5 MB/s of disk and half a
    // core during a stream. Only the card ids and small offsets are persisted,
    // and at most every few seconds.
    this.memory = new Map();
    this.persistAt = new Map();
  }
  available() { return ['streamCreate', 'streamSend', 'streamContent', 'streamOpen', 'streamClose'].every(k => typeof this.bridge.feishu[k] === 'function'); }
  current(binding) {
    const snapshot = this.bridge.store.binding(binding.chatId, binding.topicId);
    if (!snapshot) return snapshot;
    const topicId = snapshot.topicId;
    if (!this.memory.has(topicId)) {
      // Rebuild a minimal view from the small durable fields after a restart.
      // A full snapshot exists only while an operation is uncertain; otherwise
      // the small id/offset view is enough and the transcript is re-read.
      const full = snapshot.streamPending;
      const saved = full?.entries ?? snapshot.streamCards ?? null;
      this.memory.set(topicId, saved ? JSON.parse(JSON.stringify(saved)) : (snapshot.streamTurns ?? {}));
    }
    snapshot.streamTurns = this.memory.get(topicId);
    return snapshot;
  }
  // Small, throttled durable view: ids and offsets only, never the text.
  async save(binding, entries) {
    const b = this.bridge;
    if (!this.current(binding)) return false;
    this.memory.set(binding.topicId, entries);
    const now = b.now();
    // Crash safety wins over the write budget: an uncertain send/reopen must be
    // durable at once so its UUID/sequence can be retried instead of replayed.
    const uncertain = Object.values(entries).some(entry => (entry.parts ?? []).some(part => part.pendingUncertain));
    if (uncertain) {
      this.persistAt.set(binding.topicId, now);
      return (await b.updateGeneration(binding, { streamPending: { entries, at: now } })) !== false;
    }
    const last = this.persistAt.get(binding.topicId) ?? -Infinity;
    if (now - last < 3000) return true;
    this.persistAt.set(binding.topicId, now);
    const small = {};
    for (const [key, entry] of Object.entries(entries)) {
      small[key] = { turnId: entry.turnId ?? null, createdAt: entry.createdAt,
        parts: (entry.parts ?? []).map(part => ({ messageId: part.messageId ?? null, entityId: part.entityId ?? null,
          sequence: part.sequence ?? 0, closed: Boolean(part.closed), chars: Array.from(part.text ?? '').length })) };
    }
    const ok = await b.updateGeneration(binding, { streamCards: small, streamPending: null });
    if (ok === false) return false;
    return true;
  }
  // Forget the in-memory buffer of a finished topic (the durable view stays).
  release(topicId) { this.memory.delete(topicId); this.persistAt.delete(topicId); }
  // Entries created at input time carry turnId: null and used to live forever,
  // because pruning only removed entries whose turnId was known. Close and drop
  // them once they are old and no longer the active stream.
  async prune(binding, { maxAgeMs = 10 * 60000 } = {}) {
    const b = this.bridge, current = this.current(binding);
    if (!current) return false;
    const entries = current.streamTurns ?? {};
    let changed = false;
    for (const [key, entry] of Object.entries(entries)) {
      if (entry.turnId || key === current.streamInputId) continue;
      if (b.now() - (entry.createdAt ?? 0) < maxAgeMs) continue;
      for (let i = 0; i < (entry.parts ?? []).length; i += 1) {
        const part = entry.parts[i];
        if (part?.messageId && !part.closed) await this.operation(binding, key, i, 'close', null).catch(() => {});
      }
      delete entries[key]; changed = true;
    }
    if (!changed) return false;
    return (await this.save(binding, entries)) !== false;
  }
  async start(binding, key, agent = 'Claude', turnId = null) {
    const b = this.bridge;
    let current = this.current(binding);
    if (!b.sameGeneration(binding, current)) return false;
    let entries = current.streamTurns ?? {}, entry = entries[key];
    const activeTurns = new Set((current.outputBatch?.chunks ?? []).slice(current.outputBatch?.next ?? 0).map(chunk => chunk.turn?.id).filter(Boolean));
    let pruned = false;
    for (const [oldKey, old] of Object.entries(entries)) {
      if (oldKey !== key && old.turnId && old.turnId !== current.turn?.id && !activeTurns.has(old.turnId) &&
          old.parts?.length && old.parts.every(part => part.closed && !part.pending)) { delete entries[oldKey]; pruned = true; }
    }
    if (pruned && await this.save(binding, entries) === false) return false;
    if (!entry) {
      entry = { turnId, parts: [], createdAt: b.now() };
      entries[key] = entry;
      if (await this.save(binding, entries) === false) return false;
    }
    if (turnId && entry.turnId !== turnId) {
      entry.turnId = turnId;
      if (await this.save(binding, entries) === false) return false;
    }
    return this.ensurePart(binding, key, 0, agent);
  }
  async ensurePart(binding, key, index, agent) {
    const b = this.bridge;
    let current = this.current(binding), entries = current?.streamTurns ?? {}, entry = entries[key];
    if (!b.sameGeneration(binding, current) || !entry) return false;
    let part = entry.parts[index];
    if (!part) {
      part = { messageUuid: randomUUID(), sequence: 0, text: '', closed: false };
      entry.parts[index] = part;
      if (await this.save(binding, entries) === false) return false;
    }
    if (!part.entityId) {
      const card = { schema: '2.0', config: { update_multi: true, streaming_mode: true,
        streaming_config: { print_frequency_ms: { default: 20 }, print_step: { default: 4 }, print_strategy: 'fast' } },
        header: { title: { tag: 'plain_text', content: `🤖 ${String(agent).slice(0, 40)}` } },
        body: { elements: [{ tag: 'markdown', element_id: 'ft_output', content: '（等待回复）' }] } };
      // An ambiguous entity create can leave an orphan, never a visible message.
      if (index === 0) b.tracePhase?.(key, 'card_entity_request');
      part.entityId = await b.feishu.streamCreate(card);
      if (index === 0) b.tracePhase?.(key, 'card_entity_created');
      if (await this.save(binding, entries) === false) return false;
    }
    if (!part.messageId) {
      // Persist the UUID before sending; a lost response retries the same UUID.
      if (part.messageAttemptAt !== undefined && b.now() - part.messageAttemptAt >= 55 * 60 * 1000)
        throw Object.assign(new Error('stream send retry expired'), { code: 'stream_send_retry_expired' });
      if (part.messageAttemptAt === undefined) {
        part.messageAttemptAt = b.now();
        if (await this.save(binding, entries) === false) return false;
      }
      if (index === 0) b.tracePhase?.(key, 'card_send_request');
      part.messageId = await b.feishu.streamSend(binding.topicId, part.entityId, part.messageUuid);
      if (index === 0) b.tracePhase?.(key, 'card_send_completed');
      if (await this.save(binding, entries) === false) return false;
      b.tracePhase?.(key, 'card_created');
      await b.rememberCard(part.messageId, { schema: '2.0' }, 'turn');
    }
    return true;
  }
  async operation(binding, key, index, kind, text) {
    const b = this.bridge;
    let current = this.current(binding), entries = current?.streamTurns ?? {}, part = entries[key]?.parts[index];
    if (!b.sameGeneration(binding, current) || !part) return false;
    if (!part.pending) {
      part.pending = { kind, text, sequence: part.sequence + 1, uuid: randomUUID() };
      if (await this.save(binding, entries) === false) return false;
    }
    const op = part.pending;
    try {
      if (op.kind === 'content') await b.feishu.streamContent(part.entityId, 'ft_output', op.text, op.sequence, op.uuid);
      else if (op.kind === 'open') await b.feishu.streamOpen(part.entityId, op.sequence, op.uuid);
      else await b.feishu.streamClose(part.entityId, op.sequence, op.uuid);
    } catch (error) {
      // The outcome is unknown now: keep the full entry so the same UUID and
      // sequence can be retried after a restart.
      part.pendingUncertain = true;
      await this.save(binding, entries).catch(() => {});
      if (String(error?.code) !== '300309' || !['content', 'close'].includes(op.kind)) throw error;
      // A 300309 response confirms that this request was rejected because the
      // server has already closed streaming. Never abandon an uncertain send.
      if (op.kind === 'close') {
        part.closed = true;
        delete part.pending;
        return await this.save(binding, entries) !== false;
      }
      if ((op.recoveryCount ?? 0) >= 3) throw error;
      part.closed = true;
      part.pending = { kind: 'open', sequence: op.sequence, uuid: randomUUID(),
        resumeContent: op.text, recoveryCount: (op.recoveryCount ?? 0) + 1 };
      if (await this.save(binding, entries) === false) return false;
      return this.operation(binding, key, index, 'open', null);
    }
    part.sequence = op.sequence;
    part.pendingUncertain = false;
    if (op.kind === 'content') { part.text = op.text; b.tracePhase?.(key, 'card_updated'); } else part.closed = op.kind === 'close';
    if (op.kind === 'open' && Object.hasOwn(op, 'resumeContent')) {
      // Save the next operation before sending it. A restart or lost reply can
      // then retry with exactly the same sequence and UUID.
      part.pending = { kind: 'content', text: op.resumeContent, sequence: op.sequence + 1,
        uuid: randomUUID(), recoveryCount: op.recoveryCount };
      if (await this.save(binding, entries) === false) return false;
      return this.operation(binding, key, index, 'content', op.resumeContent);
    }
    delete part.pending;
    return await this.save(binding, entries) !== false;
  }
  async suspend(binding, key) {
    let part = this.current(binding)?.streamTurns?.[key]?.parts?.at(-1);
    if (!part?.messageId) return null;
    const index = this.current(binding).streamTurns[key].parts.length - 1;
    if (part.pending && !await this.operation(binding, key, index, part.pending.kind, part.pending.text)) return null;
    part = this.current(binding)?.streamTurns?.[key]?.parts[index];
    if (!part.closed && !await this.operation(binding, key, index, 'close', null)) return null;
    return part.messageId;
  }
  async preview(binding, key, text, agent = 'Claude') {
    const b = this.bridge;
    if (!await this.start(binding, key, agent)) return false;
    const parts = splitStreamText(text);
    for (let i = 0; i < parts.length; i++) {
      if (!await this.ensurePart(binding, key, i, agent)) return false;
      let part = this.current(binding)?.streamTurns?.[key]?.parts[i];
      if (!part) return false;
      if (part.pending && !await this.operation(binding, key, i, part.pending.kind, part.pending.text)) return false;
      part = this.current(binding)?.streamTurns?.[key]?.parts[i];
      if (parts[i] && part.text !== parts[i]) {
        if (part.closed && !await this.operation(binding, key, i, 'open', null)) return false;
        if (!await this.operation(binding, key, i, 'content', parts[i])) return false;
      }
      part = this.current(binding)?.streamTurns?.[key]?.parts[i];
      if (i < parts.length - 1 && !part.closed)
        if (!await this.operation(binding, key, i, 'close', null)) return false;
    }
    return true;
  }
  async publish(binding, turn) {
    const b = this.bridge, key = turn.inputId ?? `turn:${turn.id}`;
    const existing = this.current(binding), known = existing?.streamTurns?.[key];
    const parts = splitStreamText(turn.streamText ?? turn.text ?? '');
    if (known && existing.cardTurnId === turn.id && existing.cardSignature === turnSignature(turn) &&
        known.parts.length === parts.length && known.parts.every((part, i) => part?.messageId && !part.pending &&
          (part.text === parts[i] || (!turn.settled && part.text.startsWith(parts[i]))) &&
          (!(i < parts.length - 1 || turn.settled || turn.status === 'blocked') || part.closed))) return true;
    if (!await this.start(binding, key, turn.agent, turn.id)) return false;
    for (let i = 0; i < parts.length; i++) {
      if (!await this.ensurePart(binding, key, i, turn.agent)) return false;
      let part = this.current(binding)?.streamTurns?.[key]?.parts[i];
      if (!part) return false;
      // Complete any in-flight request first with its original sequence/UUID.
      if (part.pending && !await this.operation(binding, key, i, part.pending.kind, part.pending.text)) return false;
      part = this.current(binding)?.streamTurns?.[key]?.parts[i];
      if (parts[i] && part.text !== parts[i]) {
        // A screen preview may be ahead of a still-arriving transcript. Keep
        // the longer matching prefix until the final record catches up.
        const transcriptBehindPreview = !turn.settled && part.text.startsWith(parts[i]) && part.text.length > parts[i].length;
        if (!transcriptBehindPreview) {
          if (part.closed && !await this.operation(binding, key, i, 'open', null)) return false;
          if (!await this.operation(binding, key, i, 'content', parts[i])) return false;
        }
      }
      part = this.current(binding)?.streamTurns?.[key]?.parts[i];
      if ((i < parts.length - 1 || turn.settled || turn.status === 'blocked') && !part.closed)
        if (!await this.operation(binding, key, i, 'close', null)) return false;
    }
    const current = this.current(binding), part = current?.streamTurns?.[key]?.parts[parts.length - 1];
    if (!b.sameGeneration(binding, current) || !part?.messageId) return false;
    if (await b.updateGeneration(binding, { cardId: part.messageId, cardTurnId: turn.id,
      cardSignature: turnSignature(turn), cardCreatedAt: b.now(), cardNonce: current.nonce,
      streamActiveKey: key, streamLastText: part.text }) === false) return false;
    if (turn.settled) {
      b.tracePhase?.(key, 'turn_final');
      b.deliveryEvents.emit('turnSettled', { chatId: binding.chatId, topicId: binding.topicId,
        text: turn.fullText ?? turn.text, sessionId: current.sessionId, turnId: turn.id });
    }
    return true;
  }
}
