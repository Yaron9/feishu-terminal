import { randomUUID } from 'node:crypto';
import { auditRecord } from './store.js';
import { lookupCli } from './cli-table.js';
import { cleanTitle } from './topics.js';
import { clean } from './render.js';

// Mirror contract: one Feishu topic per hc Claude session, created when the
// session appears, retitled "（已关闭）" when it ends, and never pushed to again
// afterwards. Only Claude sessions are mirrored: shell, agy and test panes are
// left alone.
const CLOSED_SUFFIX = '（已关闭）';
const escape = text => clean(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export class Mirror {
  constructor(bridge, { scanMs = 5000, closeAfterMs = 10000 } = {}) {
    Object.assign(this, { bridge, scanMs, closeAfterMs, lastScan: -Infinity, misses: new Map(), baseline: null,
      titleSeen: new Map(), lastRenameAt: new Map(), renameEveryMs: 10 * 60000 });
  }
  claudePane(pane) {
    return pane?.state === 'live' && lookupCli(pane)?.cli === 'claude';
  }
  // A pane labelled ft.mirror=off is never mirrored: no topic, no rename, no
  // close. Tests and throwaway panes use it so they cannot disturb the group.
  excluded(pane) {
    return String(pane?.labels?.['ft.mirror'] ?? '').toLowerCase() === 'off';
  }
  // One canonical form for comparison and for the card: no control glyphs, no
  // repeated whitespace, no trailing spaces.
  normalize(text) {
    return String(text ?? '').replace(/[⠀-⣿]/gu, '').replace(/\s+/gu, ' ').trim();
  }
  // Session name from the CLI's own window title; the hc address otherwise.
  title(pane) {
    const address = String(pane.pane_id ?? '').replace(/^hc:/, '');
    const named = cleanTitle(pane.title) || cleanTitle(pane.terminal_title_stripped);
    // A pane whose title is only a spinner or the shell prompt has no name yet.
    const usable = named && !/^(?:管理员|administrator)?\s*[:：]?\s*[a-z]:[\\/]/i.test(named) &&
      !/^(?:bash|sh|zsh|node|claude|命令(?:行)?)$/i.test(named) && !/[\u2800-\u28ff]/u.test(named);
    return this.normalize(usable ? named : address);
  }
  card(title, pane) {
    const address = String(pane.pane_id ?? '').replace(/^hc:/, '');
    return { schema: '2.0', config: { update_multi: true },
      header: { title: { tag: 'plain_text', content: title } },
      body: { elements: [{ tag: 'markdown', content: `<font color='grey'>Claude · ${escape(pane.cwd ?? '')} · ${escape(address)}</font>` },
        { tag: 'markdown', content: '直接在这里发消息即可与这个会话对话。' }] } };
  }
  async tick(terminals = null) {
    const b = this.bridge;
    if (!b.mirror || b.stopped) return;
    if (b.now() - this.lastScan < this.scanMs) return;
    this.lastScan = b.now();
    let panes;
    try { panes = terminals ?? await b.backend.list(); } catch { return; }
    const live = new Map(panes.filter(p => p.state === 'live').map(p => [p.pane_id, p]));
    const blocked = new Set(panes.filter(p => p.state !== 'live').map(p => p.pane_id));
    const bound = new Map((b.store.data.bindings ?? []).map(item => [item.paneId, item]));
    // First scan after startup: sessions that were already over (dormant, or no
    // live pane) are closed silently. Retitling dozens of old topics would push
    // them all back to the phone.
    if (!this.baseline) {
      this.baseline = new Set((b.store.data.bindings ?? []).filter(item => item.cli === 'claude').map(item => item.paneId));
      // Remember each live session's title as it is now: renaming those would
      // bump dozens of old topics on the first scan after a deploy.
      for (const [paneId, pane] of live) if (this.claudePane(pane)) this.titleSeen.set(paneId, this.title(pane));
      for (const binding of b.store.data.bindings ?? []) {
        if (binding.closed || binding.cli !== 'claude') continue;
        if (b.headless && binding.dormant) continue; // answered headless; not a session that ended
        const pane = live.get(binding.paneId);
        if (pane && this.claudePane(pane)) continue;
        this.misses.delete(binding.paneId);
        await this.close(binding, { silent: true });
      }
    }
    for (const pane of live.values()) {
      if (!this.claudePane(pane) || this.excluded(pane)) continue;
      this.misses.delete(pane.pane_id);
      const binding = bound.get(pane.pane_id);
      if (binding) await this.syncTitle(binding, pane);
      else await this.open(pane, live);
    }
    for (const binding of b.store.data.bindings ?? []) {
      if (binding.closed || binding.cli !== 'claude') continue;
      if (b.headless && binding.dormant) continue; // answered headless; not a session that ended
      const pane = live.get(binding.paneId);
      if (pane && this.excluded(pane)) continue;
      // The pane ended (finished or gone): close at once.
      if (!pane || blocked.has(binding.paneId)) { this.misses.delete(binding.paneId); await this.close(binding); continue; }
      if (this.claudePane(pane)) { this.misses.delete(binding.paneId); continue; }
      // Still live but not recognised as Claude: one bad observation is not an
      // exit, so require two scans at least closeAfterMs apart.
      const miss = this.misses.get(binding.paneId);
      if (!miss) { this.misses.set(binding.paneId, { at: b.now(), count: 1 }); continue; }
      miss.count += 1;
      if (miss.count < 2 || b.now() - miss.at < this.closeAfterMs) continue;
      this.misses.delete(binding.paneId);
      await this.close(binding);
    }
  }
  async open(pane, live = new Map()) {
    const b = this.bridge, chatId = b.config.chatIds?.[0];
    if (!chatId || !b.registry.get(chatId)) return null;
    const facts = await b.sessionFollow?.describe?.(pane).catch?.(() => null) ?? null;
    const sessionId = facts?.sessionId ?? null;
    // A resumed session in a new pane is a new mirror topic; only a still-open
    // binding whose pane is really running this session is a duplicate.
    const running = sessionId ? (b.store.data.bindings ?? []).some(item =>
      item.sessionId === sessionId && !item.closed && item.paneId !== pane.pane_id &&
      !item.topicWithdrawn && this.claudePane(live.get(item.paneId) ?? {})) : false;
    if (running) return null;
    if ((b.store.data.bindings ?? []).some(item => item.paneId === pane.pane_id)) return null;
    // A desktop open resuming a topic's session is that topic's pane, not a new one.
    if (b.headless && (b.store.data.bindings ?? []).some(item => !item.topicWithdrawn && (item.wakeTarget?.paneId === pane.pane_id ||
      (sessionId && item.sessionId === sessionId && (item.wakePending || b.wake?.desktop?.has(item.topicId)))))) return null;
    const title = this.title(pane);
    const topicId = await b.feishu.send(chatId, this.card(title, pane));
    await b.store.bind({ chatId, topicId, paneId: pane.pane_id, identity: b.backend.identity(pane), cli: 'claude',
      cwd: pane.foreground?.cwd ?? pane.cwd ?? null, sessionId, sessionSource: sessionId ? 'verified' : null,
      sessionTitle: title, mirror: true, dormant: false, closed: false, queuedInputs: [],
      topicRoot: { type: 'interactive', text: title, publishedTitle: title, createdAt: b.now() } });
    try { await b.audit(auditRecord({ topicId, paneId: pane.pane_id, action: 'topic_created', hash: null })); } catch { /* ignore */ }
    b.resubscribe?.();
    return topicId;
  }
  async syncTitle(binding, pane) {
    const b = this.bridge;
    if (binding.closed || !binding.topicRoot?.publishedTitle) return;
    const title = this.title(pane);
    // The first observation of a session only records its name; a PATCH is for
    // a real change after that.
    if (!this.titleSeen.has(pane.pane_id)) { this.titleSeen.set(pane.pane_id, title); return; }
    if (this.titleSeen.get(pane.pane_id) === title) return;
    this.titleSeen.set(pane.pane_id, title);
    if (this.normalize(title) === this.normalize(binding.topicRoot.publishedTitle)) return;
    // At most one rename per topic per ten minutes, whatever else changes.
    const last = this.lastRenameAt.get(binding.topicId) ?? -Infinity;
    if (b.now() - last < this.renameEveryMs) return;
    this.lastRenameAt.set(binding.topicId, b.now());
    try { await b.feishu.patch(binding.topicId, this.card(title, pane)); }
    catch { return; /* a deleted root is handled by the send guard */ }
    await b.store.update(binding.chatId, binding.topicId, {
      sessionTitle: title, topicRoot: { ...binding.topicRoot, text: title, publishedTitle: this.normalize(title) } });
    try { await b.audit(auditRecord({ topicId: binding.topicId, paneId: pane.pane_id, action: 'topic_renamed', hash: null })); } catch { /* ignore */ }
  }
  async close(binding, { silent = false } = {}) {
    const b = this.bridge;
    const name = binding.sessionTitle || binding.topicRoot?.publishedTitle || String(binding.paneId ?? '').replace(/^hc:/, '');
    const closedTitle = name.endsWith(CLOSED_SUFFIX) ? name : name + CLOSED_SUFFIX;
    // Only a card root can be retitled. A topic that started from a user's own
    // message is left exactly as it is: closing never posts a new message.
    // "silent" is the startup sweep: state only, no Feishu write at all.
    if (!silent && binding.topicRoot?.type === 'interactive') {
      try {
        await b.feishu.patch(binding.topicId, this.card(closedTitle, { pane_id: binding.paneId, cwd: binding.cwd }));
      } catch { /* deleted root: the send guard closes it */ }
    }
    await b.store.update(binding.chatId, binding.topicId, {
      closed: true, closedAt: b.now(), closedReason: silent ? 'pre_existing' : 'session_ended', dormant: true,
      sessionTitle: closedTitle, topicRoot: { ...(binding.topicRoot ?? {}), text: closedTitle, publishedTitle: closedTitle } });
    const state = b.runtime.get(binding.topicId);
    if (state) { state.cardPending = false; state.forceTurnCard = false; state.menu = null; }
    try { await b.audit(auditRecord({ topicId: binding.topicId, paneId: binding.paneId, action: 'topic_closed', hash: null })); } catch { /* ignore */ }
  }
}
