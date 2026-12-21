import { createConfigRegistry } from './registry.js';
import { terminalLabels } from './terminal-labels.js';
import { cardVersion, renderSchema, patchStoredCard, retirementCard } from './card-schema.js';
import { backgroundView, screenActivity, refreshBackgroundTails } from './transcripts/background.js';
import { planTurnTip } from './card-tips.js';
import { randomUUID, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { route, validKeys } from './router.js';
import { clean, screenCard, screenText, newOutput, splitText, stripChrome, outputCard, turnCard, userCard, menuCard, menuElements, withSessionHeader, engineCard, engineResultCard } from './render.js';
import { turnChunks, turnSignature, freshTurn } from './turns.js';
import { StreamTurns } from './stream-turn.js';
import { screenPromptCount, claudeScreenOutput } from './screen-stream.js';
import { inputHash, normalizeInput } from './input-echo.js';
import { transcriptAdapters } from './transcripts/index.js';
import { hcFiles } from './transcripts/files.js';
import { bridgeBackend } from './backends/index.js';
import { remoteTerminalAddress, terminalInScope } from './terminal-scope.js';
import { SessionFollow } from './session-follow.js';
import { Wake } from './wake.js';
import { Reap } from './reap.js';
import { Mirror } from './mirror.js';
import { TerminalTree } from './terminal-tree.js';
import { auditRecord, appendAudit } from './store.js';
import { topicTitle, sessionTitle, cleanTitle, listTitle } from './topics.js';
import { paneLabel } from './panes.js';
import { PanePicker } from './picker.js';
import { detectMenu, sameMenu, sameMenuChoices, approvalContext, resumeWarnings, menuControls, menuPageSize } from './menus.js';
import { lookupCli, CLI_TABLE, HEADLESS_ONLY_CLIS, shellQuote, topicRow, selectableEngines } from './cli-table.js';
import { currentClaudeAccount, inheritedClaudeAccount } from './claude-account.js';
import { modelKey, cleanModel, sameModel } from './group-model.js';
import { matchMember } from './members.js';
import { createUsageReader } from './usage.js';
import { createStatusReader, isSystemCommand, isSystemOperator, isUsageCommand } from './status-commands.js';

function screenBody(binding, pane, current, visible, limit = 20000) {
  const body = lookupCli(pane) ? stripChrome(visible).split('\n').filter(line => line.trim()).join('\n') :
    stripChrome(newOutput(binding.lastTranscript ?? '', current));
  if (Buffer.byteLength(body, 'utf8') <= limit) return body;
  const chars = Array.from(body);
  let start = chars.length, bytes = 0;
  while (start > 0) {
    const nextBytes = Buffer.byteLength(chars[start - 1], 'utf8');
    const note = `… 前面 ${start - 1} 字已折叠，发送 /t screen 查看\n`;
    if (bytes + nextBytes + Buffer.byteLength(note, 'utf8') > limit) break;
    bytes += nextBytes;
    start--;
  }
  return `… 前面 ${start} 字已折叠，发送 /t screen 查看\n${chars.slice(start).join('')}`;
}

const menuScreenHash = (menu, text) => menu.kind === 'list' && !menu.items.length ?
  createHash('sha256').update(clean(text)).digest('hex') : null;
// Every callback key a menu card may carry, including Claude's own
// "Type something"/"Chat about this" controls.
const MENU_KEY = /^menu:(?:select:\d+|confirm:\d+|other:\d+|discuss:\d+|more|back)$/;
const RECEIPT_EMOJI = 'OnIt';
const selectedMenuSignature = menu => JSON.stringify([menu.kind, menu.title, menu.context ?? '',
  menu.items.map(item => item.label.replace(/^\d+\s*(?:s|m|h|d|seconds?|minutes?|hours?|days?)\s+ago\b/i, '<age>'))]);

export class Bridge {
  constructor({ backend, herdr, feishu, store, config, now = Date.now, audit, onError = () => {}, onTerminal, adapters, sessionFollow, registry, wakeOptions, reapOptions, usageReader, statusReader, readUsage, timing, headless, onModelCommand, onEngineChange }) {
    Object.assign(this, { herdr, feishu, store, config, now, onError, onTerminal });
    this.readUsage = usageReader ?? readUsage ?? createUsageReader();
    this.readStatus = statusReader ?? createStatusReader(this.readUsage);
    this.backend = bridgeBackend(backend, herdr, onError);
    const hc = this.backend.backends?.get('hc');
    if (hc && config.terminalScope && hc.terminalScope !== config.terminalScope) {
      // A library host may share the original backend with another bridge.
      // Scope this instance without mutating that host's connection or filter.
      const scoped = Object.create(this.backend), scopedHc = Object.create(hc);
      scopedHc.terminalScope = config.terminalScope;
      scoped.backends = new Map(this.backend.backends).set('hc', scopedHc);
      this.backend = scoped;
    }
    this.sessionFollow = sessionFollow ?? new SessionFollow();
    this.sessionFollow.backend = this.backend;
    this.sessionFollow.terminalScope = config.terminalScope ?? 'all';
    this.sessionFollow.onCandidates = async candidates => {
      if (this.config.claudeCswapPath) await this.recordCswapSessions(candidates);
    };
    this.wake = new Wake(this, wakeOptions);
    this.audit = audit ?? (record => appendAudit(config.auditFile, record));
    this.deliveryChains = new Map(); this.deliveryEvents = new EventEmitter().setMaxListeners(0);
    this.streamTurns = new StreamTurns(this);
    this.timing = typeof timing === 'function' ? timing : null;
    this.timingQueues = new Map(); this.timingInputs = new Map();
    this.queues = new Map(); this.runtime = new Map(); this.pendingInputs = new Map(); this.stopped = false;
    this.followBoundWarnings = new Set();
    this.reap = new Reap(this, reapOptions);
    this.mirrorTopics = new Mirror(this);
    this.registry = registry ?? createConfigRegistry(config);
    this.picker = new PanePicker(this);
    this.tree = new TerminalTree(this);
    this.adapters = adapters ?? this.createAdapters();
    // Mirror contract (S1): Feishu only mirrors hc sessions. ft never wakes,
    // resumes or retargets a session, never kills a pane, and never writes into
    // a topic whose root the user deleted.
    this.mirror = config.mirrorMode !== false;
    this.droppedSends = 0; this.closedNotices = new Map();
    // Host-provided headless runner: answers a topic that has no live terminal.
    // Absent, every path below behaves exactly as before.
    this.headless = typeof headless?.run === 'function' ? headless : null;
    this.onModelCommand = onModelCommand;
    this.onEngineChange = typeof onEngineChange === 'function' ? onEngineChange : null;
    this.headlessRuns = new Map(); // topicId -> in-flight run promise
    this.reactErrorLogged = false;
  }
  // Snapshot group membership once per scan/resubscribe pass so hosts whose
  // registry reads config from disk do not stall the event loop O(bindings) times.
  groupLookup() {
    if (typeof this.registry?.list === 'function') {
      const groups = new Map(this.registry.list().map(group => [group.chatId, group]));
      return chatId => groups.get(chatId) ?? null;
    }
    const cache = new Map();
    return chatId => {
      if (!cache.has(chatId)) cache.set(chatId, this.registry.get(chatId) ?? null);
      return cache.get(chatId);
    };
  }
  // One headless reply turn for a topic without a live terminal. The host posts
  // the agent's reply itself; ft only refuses, reports failure, or records the
  // session the run produced. Never throws and is never silent.
  async headlessTurn(binding, text, event = null) {
    const fresh = this.store.binding(binding.chatId, binding.topicId);
    if (!fresh) return false;
    binding = fresh;
    const topicId = binding.topicId;
    const say = async message => { try { await this.feishu.reply(topicId, message); } catch { /* topic may be gone */ } };
    const audit = async (action, extra = {}) => {
      try { await this.audit({ ...auditRecord({ openId: event?.openId ?? undefined, topicId, paneId: binding.paneId, action, text: String(text ?? '') }), ...extra }); }
      catch { /* auditing must not break delivery */ }
    };
    const group = this.registry.get(binding.chatId), member = this.bindingMember(binding, group);
    const cli = binding.cli ?? this.store.data.groupEngines?.[modelKey(binding.chatId, binding)] ??
      (member?.cli ?? null) ?? this.store.data.groupEngines?.[binding.chatId] ?? group?.cli ?? null;
    // A topic that never had an engine (e.g. an old shell topic) in a headless-only
    // group has no session to lose and no desktop to open it on: it starts fresh.
    const freshHeadless = binding.cli == null && !binding.sessionId && HEADLESS_ONLY_CLIS.has(cli);
    if (binding.sessionId && !HEADLESS_ONLY_CLIS.has(cli)) {
      let live = [];
      try { live = await this.sessionFollow.candidates(binding.sessionId, { cli }); } catch { live = []; }
      if (live.length > 0) {
        await say('该会话正在电脑上的另一个终端运行；请在电脑上继续，或关闭它后再从飞书发送。'); return false;
      }
    } else if (!binding.sessionId && !binding.freshLaunch && !freshHeadless) {
      await say('该话题没有可靠的会话编号，无法在后台续写；请在电脑上打开该会话。'); return false;
    }
    const req = { chatId: binding.chatId, topicId, cli: cli ?? null,
      cwd: binding.cwd ?? member?.cwd ?? group?.cwd ?? this.config.defaultCwd ?? null,
      sessionId: binding.sessionId ?? null, member: binding.member ?? null,
      instructionsFile: binding.instructionsFile ?? (member ? member.instructionsFile : group?.instructionsFile) ?? null,
      model: (cli ? this.modelFor({ ...binding, cli }, group)?.model : null) ?? null,
      text: String(text ?? ''), openId: event?.openId ?? null };
    const previous = this.headlessRuns.get(topicId);
    const run = Promise.resolve(previous).catch(() => {}).then(() => this.headless.run(req));
    this.headlessRuns.set(topicId, run);
    let result;
    try { result = await run; }
    catch (error) {
      const code = /^[a-z_0-9]+$/i.test(String(error?.code)) ? String(error.code) : 'headless_failed';
      await audit('headless_failed', { code });
      await say(`后台回复失败（${code}），这条消息没有被处理，请稍后重试。`);
      return false;
    } finally {
      if (this.headlessRuns.get(topicId) === run) this.headlessRuns.delete(topicId);
    }
    const current = this.store.binding(binding.chatId, topicId);
    if (current && this.sameGeneration(binding, current)) {
      const patch = {}, sessionId = result?.sessionId;
      if (typeof sessionId === 'string' && /^[a-zA-Z0-9_-]+$/.test(sessionId) && sessionId !== current.sessionId)
        Object.assign(patch, { sessionId, sessionSource: 'headless', freshLaunch: false });
      if (!current.cli && cli) patch.cli = cli;
      // A closed (not withdrawn) topic that was answered is an ordinary dormant topic again.
      if (current.closed && !current.topicWithdrawn) Object.assign(patch, { closed: false, closedReason: null, closedAt: null });
      if (Object.keys(patch).length) await this.updateGeneration(current, patch);
    }
    await audit('headless_turn');
    return true;
  }
  // Only a deleted root blocks every write. A merely closed topic (session
  // ended) still accepts the one answer to a user's message.
  deletedTopics() {
    return new Set((this.store.data.bindings ?? []).filter(b => b.topicWithdrawn).map(b => b.topicId));
  }
  // Automatic pushes (cards, streams, notices) never reach a closed topic.
  mayPush(topicId) {
    const binding = this.bindingOfTopic(topicId);
    return !binding || (!binding.closed && !binding.topicWithdrawn);
  }
  bindingOfTopic(topicId) {
    return (this.store.data.bindings ?? []).find(b => b.topicId === topicId) ?? null;
  }
  // One durable state change per topic: closed, with an audit line.
  async markClosed(topicId, reason) {
    const binding = this.bindingOfTopic(topicId);
    if (!binding || (binding.closed && binding.closedReason === reason)) return;
    await this.store.transaction(data => {
      const current = data.bindings.find(b => b.chatId === binding.chatId && b.topicId === topicId);
      if (!current) return;
      Object.assign(current, { closed: true, closedAt: current.closedAt ?? this.now(), closedReason: reason,
        ...(reason === 'deleted' ? { topicWithdrawn: true } : {}),
        dormant: true, wakePending: false, wakeTarget: null, wakeAttempt: null,
        queuedInputs: [], pendingCard: null, pendingMenuCard: null });
    });
    const state = this.runtime.get(topicId);
    if (state) { state.cardPending = false; state.forceTurnCard = false; state.menu = null; }
    try { await this.audit(auditRecord({ topicId, paneId: binding.paneId, action: 'topic_closed', hash: null })); }
    catch { /* auditing must not break delivery */ }
  }
  // The one answer a user gets in a closed topic. It goes to that topic only:
  // never to the chat root, because that would open a brand new topic.
  async closedNotice(topicId) {
    const last = this.closedNotices.get(topicId) ?? -Infinity;
    if (this.now() - last < 10 * 60000) return false;
    this.closedNotices.set(topicId, this.now());
    try { await this.feishu.reply(topicId, '会话已关闭。'); }
    catch { /* the topic may be gone; nothing else is ever created for it */ }
    try { await this.audit(auditRecord({ topicId, action: 'closed_notice', hash: null })); }
    catch { /* ignore */ }
    return true;
  }
  // Timings use random local trace IDs only; no topic, message or text is logged.
  traceEvent(event, receivedAt, resolvedGroup = undefined) {
    if (!this.timing || event.kind !== 'message' || event.senderType !== 'user' || !event.topicId || typeof event.text !== 'string' ||
        route(event.text, true).type !== 'input') return;
    const group = resolvedGroup === undefined ? this.registry.get(event.chatId) : resolvedGroup;
    if (!group || !isSystemOperator(event, group, this.registry, this.config)) return;
    const pending = this.timingQueues.get(event.topicId) ?? [];
    const trace = { id: randomUUID(), receivedAt };
    pending.push(trace); if (pending.length > 20) pending.shift();
    this.timingQueues.set(event.topicId, pending);
    this.emitTiming(trace, 'event_received');
  }
  traceInput(topicId, inputId) {
    if (!this.timing) return;
    const pending = this.timingQueues.get(topicId) ?? [];
    const queued = this.store.data.bindings?.some(binding => binding.topicId === topicId && binding.queuedInputs?.length);
    while (!queued && pending.length && this.now() - pending[0].receivedAt > 300000) pending.shift();
    const trace = pending.shift();
    if (pending.length) this.timingQueues.set(topicId, pending); else this.timingQueues.delete(topicId);
    if (trace) {
      this.timingInputs.set(inputId, trace);
      if (this.timingInputs.size > 1000) this.timingInputs.delete(this.timingInputs.keys().next().value);
    }
  }
  traceRetry(topicId, inputId) {
    const trace = this.timingInputs.get(inputId);
    if (!trace) return;
    this.timingInputs.delete(inputId);
    const pending = this.timingQueues.get(topicId) ?? [];
    pending.unshift(trace);
    this.timingQueues.set(topicId, pending);
  }
  emitTiming(trace, phase, extra = null) {
    if (!trace || !this.timing) return;
    try {
      this.timing({ trace: trace.id, phase, at: new Date(this.now()).toISOString(), elapsedMs: this.now() - trace.receivedAt,
        ...(extra ?? {}) });
    } catch { /* telemetry must not affect a user turn */ }
  }
  tracePhase(inputId, phase) { this.emitTiming(this.timingInputs.get(inputId), phase); }
  traceQueuedPhase(topicId, phase) { this.emitTiming(this.timingQueues.get(topicId)?.[0], phase); }
  // Creation notifications must never delay or fail a message turn. Do not
  // log callback messages: hosts may include sensitive terminal data.
  notifyTerminal(binding, pane) {
    if (typeof this.onTerminal !== 'function' || !binding || !pane?.pane_id) return;
    const info = { chatId: binding.chatId, topicId: binding.topicId, member: binding.member ?? null,
      terminal: pane.pane_id, title: listTitle(binding, topicTitle(pane, binding.sessionTitle)) };
    Promise.resolve().then(() => this.onTerminal(info)).catch(() => {
      try { this.onError('on_terminal_failed'); } catch { /* logging must not affect the bridge */ }
    });
  }
  // One adapter set per machine: a remote hc terminal reads its transcripts
  // through hc (hc:mac/t42 -> mac); a local terminal keeps the local port.
  createAdapters() {
    const local = transcriptAdapters();
    const sets = new Map();
    const bridge = this;
    return {
      forPane(paneId) {
        const machine = /^hc:([^/]+)\//.exec(String(paneId ?? ''))?.[1];
        if (!machine) return local;
        let set = sets.get(machine);
        if (!set) {
          const client = bridge.backend.backends?.get('hc')?.client;
          set = client ? transcriptAdapters({ files: hcFiles(machine, client) }) : local;
          sets.set(machine, set);
        }
        return set;
      },
    };
  }
  inScope(paneId) { return terminalInScope(paneId, this.config?.terminalScope); }
  adaptersFor(paneId) {
    if (!this.inScope(paneId)) return {};
    return typeof this.adapters?.forPane === 'function' ? this.adapters.forPane(paneId) : this.adapters;
  }
  get queue() { return Promise.all([...this.queues.values()]); }
  enqueue(fn, key = 'control') {
    const result = (this.queues.get(key) ?? Promise.resolve()).then(fn);
    const tail = result.catch(error => this.reportFailure('bridge_operation_failed', error));
    this.queues.set(key, tail);
    tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    return result;
  }
  // Resolve topics serially per group/member. Ordinary concurrent calls can
  // reuse one topic; an explicit fresh delivery creates its own topic.
  deliver({ chatId, topicId, member = null, text, from, fresh = false, timeoutMs = 30 * 60e3 } = {}) {
    if (topicId && fresh !== true) return this.deliverTo({ chatId, topicId, text, from, timeoutMs });
    const key = JSON.stringify([chatId, member, 'target']);
    const task = (this.deliveryChains.get(key) ?? Promise.resolve()).catch(() => {})
      .then(() => this.deliverTarget({ chatId, member, text, from, fresh }));
    this.deliveryChains.set(key, task);
    const forget = () => { if (this.deliveryChains.get(key) === task) this.deliveryChains.delete(key); };
    task.then(forget, forget);
    return task.then(resolved => this.deliverTo({ chatId, topicId: resolved, text, from, timeoutMs }));
  }
  // Use the most recent usable topic unless a new one was requested.
  async deliverTarget({ chatId, member, text, from, fresh = false }) {
    const fail = code => Object.assign(new Error(code), { code });
    const group = this.registry.get(chatId);
    if (!group) throw fail('no_group');
    const owner = member === null ? null : (group.members ?? []).find(item => item?.key === member);
    if (member !== null && !owner) throw fail('no_member');
    const recent = fresh === true ? null : this.recentMemberTopic(chatId, member);
    if (recent) return recent.topicId;
    return this.createDeliverTopic({ chatId, member: owner, group, text, from });
  }
  // "Most recent" is the binding's own activity time, last input first.
  recentMemberTopic(chatId, member) {
    let best = null, at = -Infinity;
    for (const binding of this.store.list()) {
      if (!this.inScope(binding.paneId) || binding.chatId !== chatId || binding.frozen || (binding.needs_check && binding.queuedInputs?.length) ||
          (binding.member ?? null) !== member) continue;
      const when = binding.lastInputAt ?? binding.topicRoot?.createdAt ?? 0;
      if (when >= at) { at = when; best = binding; }
    }
    return best;
  }
  // Every project topic this host owns, newest activity first, for a desktop
  // picker (`metame open`) and the daemon's ft socket. Nothing is posted and no
  // state changes here: reading the list must never wake or type into a topic.
  async topics() {
    const panes = new Map();
    // A topic with no root message text still needs a name, so one list call
    // supplies the terminal title the user sees in hc as the last fallback.
    try {
      for (const pane of await this.backend.backends.get('hc')?.list() ?? []) panes.set(pane.pane_id, pane);
    } catch { /* a missing title must never fail the listing */ }
    const items = [];
    const bindings = this.store.list();
    const groupOf = bindings.length ? this.groupLookup() : () => null;
    for (const binding of bindings) {
      const group = groupOf(binding.chatId);
      if (!group || !this.inScope(binding.paneId)) continue;
      const pane = panes.get(binding.paneId) ?? {};
      const title = listTitle(binding, topicTitle(pane, binding.sessionTitle));
      items.push({ topicId: binding.topicId, chatId: binding.chatId, group: group.project ?? null,
        member: binding.memberName ?? binding.member ?? null, cli: binding.cli || 'shell', title,
        // A frozen binding has lost its pane identity and must be reopened from
        // /t ls; it cannot be attached, so it is not offered as live.
        state: binding.dormant || binding.frozen ? 'dormant' : 'live',
        paneId: binding.paneId ?? null,
        lastInputAt: binding.lastInputAt ?? binding.topicRoot?.createdAt ?? null });
    }
    return items.sort((a, b) => (b.lastInputAt ?? 0) - (a.lastInputAt ?? 0));
  }
  // An ambiguous delivery is never replayed without an explicit choice.
  async resolveQueuedInput(binding, decision) {
    const item = binding.queuedInputs?.[0];
    if (!binding.needs_check || !item) {
      await this.feishu.reply(binding.topicId, '当前没有等待确认的队首消息。'); return;
    }
    if (binding.wakePending || binding.frozen) {
      await this.feishu.reply(binding.topicId, '终端尚未就绪，队首消息仍保留；请先检查终端。'); return;
    }
    if (decision === 'retry-new' && (!binding.dormant || binding.sessionId || !CLI_TABLE.some(row => row.cli === binding.cli))) {
      await this.feishu.reply(binding.topicId, '当前不能新建会话重试，队首消息仍保留。'); return;
    }
    if (decision === 'retry' && binding.dormant && !binding.sessionId && !binding.freshLaunch && !binding.sessionReplay) {
      await this.feishu.reply(binding.topicId, '原终端已结束且没有可靠的会话编号。确认要新建会话并重试，请发送 /t retry-new；否则可用 /t skip 放弃队首。'); return;
    }
    const changed = await this.store.transaction(data => {
      const current = data.bindings.find(b => b.chatId === binding.chatId && b.topicId === binding.topicId);
      if (!this.sameGeneration(binding, current) || !current.needs_check || current.queuedInputs?.[0]?.id !== item.id) return false;
      current.queuedInputs = decision === 'skip' ? current.queuedInputs.slice(1) :
        [{ ...current.queuedInputs[0], retries: 0, retryAt: 0 }, ...current.queuedInputs.slice(1)];
      if (decision === 'retry-new') current.freshLaunch = true;
      current.needs_check = false; current.queueNotice = null; return true;
    });
    if (!changed) return;
    await this.feishu.reply(binding.topicId, decision === 'skip' ? '已跳过队首消息，继续处理后续消息。' :
      decision === 'retry-new' ? '已确认新建会话并重试队首消息。' : '已确认重试队首消息。');
    const current = this.store.binding(binding.chatId, binding.topicId);
    if (current?.queuedInputs?.length) {
      if (current.dormant || current.wakePending) await this.wake.ensure(current);
      else await this.wake.drain(current);
    }
  }
  // Wake a dormant topic exactly as a Feishu message would — its own session is
  // resumed by the wake path — but queue nothing and post no wake card, then
  // return the live pane for `hc attach`. A live topic is returned untouched so
  // picking one twice never types into it.
  async openTopic(topicId) {
    const fail = code => Object.assign(new Error(code), { code });
    const id = String(topicId ?? '').trim();
    if (!id) throw fail('topic_required');
    // Single writer: a headless turn for this topic finishes before a terminal resumes it.
    if (this.headless) await this.headlessRuns.get(id)?.catch(() => {});
    const binding = this.store.list().find(item => item.topicId === id && this.registry.get(item.chatId));
    if (!binding || !this.inScope(binding.paneId)) throw fail('topic_not_found');
    if (binding.frozen) throw fail('topic_frozen');
    if (this.headless && binding.topicWithdrawn) throw fail('topic_withdrawn');
    if (!binding.dormant) return { paneId: binding.paneId };
    await this.wake.ensure(binding, { wait: true, card: false, desktop: true });
    const current = this.store.binding(binding.chatId, binding.topicId);
    if (!current || current.dormant || current.wakePending) throw fail('wake_failed');
    return { paneId: current.paneId };
  }
  // A member with no topic yet gets one: the bot posts a NEW root message and
  // the same creation path a person's root message takes runs with it as the
  // topic root and NO queued prompt (the CLI starts and waits). The input then
  // goes through the ordinary delivery, so it shows as `[来自 <from>]`.
  async createDeliverTopic({ chatId, member, group, text, from }) {
    const label = member ? member.name ?? member.key : group.name ?? group.project ?? chatId;
    const root = `📨 ${from} → ${label}：${[...String(text ?? '')].slice(0, 60).join('')}`;
    const messageId = await this.feishu.send(chatId, root);
    const action = { type: 'input', text: root };
    const event = { kind: 'message', chatId, messageId, eventId: `deliver:${messageId}`,
      topicId: messageId, isReply: false, senderType: 'user', text: root };
    if (member) {
      if (!await this.createMemberTopic(event, action, group, { member, prompt: '' }, { queue: false }))
        throw Object.assign(new Error('no_cli'), { code: 'no_cli' });
    } else {
      const row = topicRow(this.store.data.groupEngines?.[chatId] ?? group.cli);
      if (!row) throw Object.assign(new Error('no_cli'), { code: 'no_cli' });
      await this.createDormantTopic(event, action, row, group, null, { queue: false });
    }
    return messageId;
  }
  // One delivery per topic is in flight at a time (the chain below), so the
  // first turn that starts after the send is unmistakably this input's turn.
  // The turn id read at send time, not a wall clock, is that boundary: turnChunks
  // mints a fresh id for the delivered input, so it never equals the old one.
  deliverTo({ chatId, topicId, text, from, timeoutMs = 30 * 60e3 } = {}) {
    const key = JSON.stringify([chatId, topicId]);
    const run = () => new Promise((resolve, reject) => {
      let sent = false, oldTurn = null, submitting = false, finished = false;
      const fail = code => Object.assign(new Error(code), { code });
      const finish = (error, result) => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        this.deliveryEvents.off('tick', check);
        this.deliveryEvents.off('turnSettled', settled);
        if (error) reject(error); else resolve(result);
      };
      const busy = binding => Boolean(binding.turn && !binding.turn.settled) ||
        Boolean(binding.queuedInputs?.length) || Boolean(binding.outputBatch);
      const settled = event => {
        if (!sent || !event.text?.trim() || event.chatId !== chatId || event.topicId !== topicId || event.turnId === oldTurn) return;
        finish(null, { answer: event.text, sessionId: event.sessionId ?? null });
      };
      // An earlier open turn is waited out, never taken as this answer.
      const check = () => {
        if (finished || sent || submitting) return;
        submitting = true;
        this.enqueue(async () => {
          if (finished) return;
          const binding = this.store.binding(chatId, topicId);
          if (!binding || !this.inScope(binding.paneId)) throw fail('no_topic');
          if (busy(binding)) return;
          oldTurn = binding.turn?.id ?? null; sent = true;
          const action = { type: 'input', text: `[来自 ${from}]\n${text}` };
          await this.feishu.reply(topicId, userCard(action.text), 'interactive');
          // The Feishu reply path: dormant topics wake and resume, live ones type.
          if (binding.dormant || binding.wakePending) await this.wake.route(binding, action);
          else await this.input(binding, action.text);
        }, topicId).catch(error => finish(error)).finally(() => { submitting = false; });
      };
      const timer = setTimeout(() => finish(fail('timeout')), timeoutMs);
      this.deliveryEvents.on('tick', check);
      this.deliveryEvents.on('turnSettled', settled);
      check();
    });
    const task = (this.deliveryChains.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
    this.deliveryChains.set(key, task);
    const forget = () => { if (this.deliveryChains.get(key) === task) this.deliveryChains.delete(key); };
    task.then(forget, forget);
    return task;
  }
  reportFailure(operation, error) {
    // verify() has already proved closure and made the binding dormant.
    if (error?.code === 'binding_dormant') return;
    // Upstream messages/details/stacks can contain terminal text or credentials.
    const code = String(error?.code ?? '');
    const type = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'AggregateError']
      .find(name => name === error?.name) ?? 'unknown';
    const evidence = [Number.isInteger(error?.httpStatus) && error.httpStatus >= 100 && error.httpStatus <= 599 ? `http=${error.httpStatus}` : null,
      error?.apiResponse ? 'source=api_response' : null, error?.rateLimited ? 'reason=rate_limit' : null].filter(Boolean).join(' ');
    this.onError(`${operation} ${/^[a-zA-Z0-9_.-]{1,64}$/.test(code) ? code : type}${evidence ? ` ${evidence}` : ''}`);
  }
  state(binding) {
    if (!this.runtime.has(binding.topicId)) this.runtime.set(binding.topicId, {
      status: 'unknown', agent: null, dirty: true, lastRead: -Infinity, lastCard: -Infinity,
      lastChange: this.now(), current: binding.lastTranscript ?? '', previous: binding.lastTranscript ?? '',
      pending: false, settle: false, blockedNotice: false, verified: false,
    });
    return this.runtime.get(binding.topicId);
  }
  async observeBinding(binding, terminal) {
    const state = this.state(binding), now = this.now();
    if (this.tickPending && state.observeTick === this.observeTick) return;
    if (state.observePromise) {
      if (this.tickPending) state.observeTick = this.observeTick;
      return state.observePromise;
    }
    if (now - (state.lastObserve ?? -Infinity) < 250) return;
    state.lastObserve = now;
    if (this.tickPending) state.observeTick = this.observeTick;
    const observation = this.wake.observe(binding, terminal);
    state.observePromise = observation;
    try { await observation; } finally { if (state.observePromise === observation) state.observePromise = null; }
  }
  // Remove remote topics before any recovery or follow scan can touch them.
  // Keep an archival copy and an idempotent notice in the same transaction.
  async detachRemoteBindings() {
    if (this.config.terminalScope !== 'local') return;
    if (!this.store.list().some(binding => !this.inScope(binding.paneId))) return;
    await this.store.transaction(data => {
      const detached = data.bindings.filter(binding => !this.inScope(binding.paneId));
      data.bindings = data.bindings.filter(binding => this.inScope(binding.paneId));
      const archive = data.scopeDetached ??= [], notices = data.scopeDetachNotices ??= [];
      for (const binding of detached) {
        const address = remoteTerminalAddress(binding.paneId);
        if (!address) continue;
        archive.push({ binding, detachedAt: this.now() });
        notices.push({ chatId: binding.chatId, topicId: binding.topicId, address, uuid: randomUUID() });
      }
    });
  }
  async flushScopeNotices() {
    if (this.config.terminalScope !== 'local') return;
    for (const notice of [...(this.store.data.scopeDetachNotices ?? [])]) {
      try {
        await this.feishu.reply(notice.topicId, `该话题绑定的是 ${notice.address}（远程），本机模式下已解绑，终端未受影响`, 'text', notice.uuid);
        await this.store.transaction(data => { data.scopeDetachNotices = (data.scopeDetachNotices ?? []).filter(item => item.uuid !== notice.uuid); });
      } catch { this.onError('scope_detach_notice_failed'); }
    }
  }
  async start({ timers = true } = {}) {
    this.starting = true;
    await this.detachRemoteBindings();
    await this.flushScopeNotices();
    await this.wake.recoverClaims();
    await this.scanSessions();
    await this.tree.tick();
    const initialBindings = this.store.list();
    const groupOf = initialBindings.length ? this.groupLookup() : () => null;
    for (const b of initialBindings) {
      this.state(b);
      if (!groupOf(b.chatId)) continue;
      await this.verify(b).catch(() => {});
      if (this.state(b).verified)
        await this.initializeTranscript(b).catch(() => this.onError('transcript_unavailable'));
      if (!this.store.binding(b.chatId, b.topicId).frozen && (b.pendingCard || b.retiredCardId))
        await this.refreshCard(b).catch(error => this.reportFailure('card_refresh_failed', error));
    }
    this.starting = false;
    this.resubscribe();
    if (timers) this.timer = setInterval(() => { this.tick({ waitForScan: false }).catch(() => {}); }, 250);
  }
  async stop() {
    this.stopped = true; clearInterval(this.timer); this.unsubscribe?.();
    await this.sessionScanPending?.catch(() => {});
    await this.treeScanPending?.catch(() => {});
    await this.scopeNoticePending?.catch(() => {});
    await this.queue; await this.backend.dispose();
  }
  resubscribe() {
    if (this.starting) return;
    this.unsubscribe?.();
    const verified = this.store.list().filter(b => !b.frozen && this.state(b).verified);
    const groupOf = verified.length ? this.groupLookup() : null;
    const panes = verified.filter(b => groupOf(b.chatId)).map(b => b.paneId);
    if (panes.length) this.unsubscribe = this.backend.subscribe(panes, event => {
      const data = event.data ?? {};
      const binding = this.store.forPane(data.pane_id ?? data.pane?.pane_id);
      if (!binding || !this.registry.get(binding.chatId) || binding.frozen || !this.state(binding).verified) return;
      this.enqueue(async () => {
        const state = this.state(binding); state.dirty = true;
        if (data.agent_status) this.status(state, data.agent_status, data.agent);
      }, binding.topicId).catch(() => {});
    }, (connection, affected = panes) => {
      if (connection === 'disconnected') {
        for (const b of this.store.list().filter(b => affected.includes(b.paneId))) {
          const state = this.state(b); state.dirty = true; state.status = 'unknown'; state.verified = false;
        }
      } else if (connection === 'connected') {
        this.enqueue(async () => {
          for (const b of this.store.list().filter(b => affected.includes(b.paneId) && !b.frozen && !this.state(b).verified)) await this.verify(b).catch(() => {});
        }, 'reconnect').catch(() => {});
      }
    });
  }
  status(state, status, agent = state.agent) {
    if (state.status === 'working' && ['idle', 'done'].includes(status)) state.settle = true;
    if (!['idle', 'done'].includes(status)) state.settle = false;
    if (status === 'blocked' && state.status !== 'blocked') state.blockedNotice = true;
    if (status !== 'blocked') state.blockedNotice = false;
    state.status = status; state.agent = agent;
  }
  rememberCard(id, card, kind, owner) {
    return this.store.transaction(data => {
      if (data.cardSchemas) delete data.cardSchemas[id];
      (data.cardSchemas ??= {})[id] = { schemaVersion: cardVersion(card), kind, updatedAt: this.store.now(),
        ...(owner ? { chatId: owner.chatId, topicId: owner.topicId, ...(owner.engine ? { engine: owner.engine } : {}) } : {}) };
    });
  }
  patchCard(id, card, kind) { return patchStoredCard(this, id, card, kind); }
  async claimEvent(event) {
    if (event.kind === 'button') this.onError('card_action_received ' + JSON.stringify({
      kind: 'button', topic: typeof event.topicId === 'string' ? event.topicId : null,
      cardId: typeof event.messageId === 'string' ? event.messageId : null }));
    if (this.stopped || (event.kind === 'message' && event.senderType !== 'user')) return false;
    const ids = [event.eventId && `event:${event.eventId}`];
    if (event.kind === 'message') ids.push(event.messageId && `message:${event.messageId}`);
    else ids.push(event.callbackToken && `callback:${event.callbackToken}`);
    return this.store.claim(ids);
  }
  // SDK callbacks await only the local durable claim, never socket/API work.
  trackInput(event) {
    const id = event.topicId;
    this.reap.input(id);
    this.pendingInputs.set(id, (this.pendingInputs.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return; released = true;
      const count = this.pendingInputs.get(id) - 1;
      if (count) this.pendingInputs.set(id, count); else this.pendingInputs.delete(id);
    };
  }
  // Only hosted project conversations can adopt an existing Feishu thread.
  // Commands keep their own routing, and standalone mode never opens a pane here.
  unboundReplyEngine(event, group) {
    if (!this.headless || !group || !event.topicId || !event.text?.trim() || event.text.trimStart().startsWith('/')) return null;
    return topicRow(this.store.data.groupEngines?.[event.chatId] ?? group.cli);
  }
  shouldAckReceipt(event, group) {
    if (this.stopped || event?.kind !== 'message' || event.senderType !== 'user') return false;
    if (typeof event.messageId !== 'string' || !event.messageId || typeof event.text !== 'string') return false;
    if (!group || !isSystemOperator(event, group, this.registry, this.config)) return false;
    if (isSystemCommand(event)) return false;
    if (this.store.data.topicPointers?.some(p => p.chatId === event.chatId && p.oldTopicId === event.topicId)) return false;
    const binding = this.store.binding(event.chatId, event.topicId);
    if (binding) {
      if (binding.topicWithdrawn) return false;
      const action = route(event.text, true);
      if (action.type !== 'input') return false;
      if (binding.closed && !this.headless) return false;
      return true;
    }
    if (event.isReply) return Boolean(this.unboundReplyEngine(event, group));
    return route(event.text, false).type === 'create';
  }
  ackReceipt(event, group = event?.chatId ? this.registry.get(event.chatId) : null) {
    if (typeof this.feishu?.react !== 'function' || !this.shouldAckReceipt(event, group)) return;
    const onError = error => {
      if (this.reactErrorLogged) return;
      this.reactErrorLogged = true;
      try { this.reportFailure('receipt_react_failed', error); } catch { /* logging must not affect delivery */ }
    };
    try { Promise.resolve(this.feishu.react(event.messageId, RECEIPT_EMOJI)).catch(onError); }
    catch (error) { onError(error); }
  }
  async accept(event) {
    const receivedAt = this.now(), release = this.trackInput(event);
    try {
      if (await this.claimEvent(event)) {
        const group = event.chatId ? this.registry.get(event.chatId) : null;
        this.traceEvent(event, receivedAt, group);
        this.ackReceipt(event, group);
        const key = event.key?.startsWith('picker:') ? 'picker' : event.topicId;
        const initialGroup = this.queues.has(key) ? undefined : group;
        this.enqueue(() => this.receive(event, initialGroup), key)
          .finally(release).catch(() => {});
        return;
      }
    } catch (error) { release(); throw error; }
    release();
  }
  async handle(event) {
    const receivedAt = this.now(), release = this.trackInput(event);
    try {
      if (await this.claimEvent(event)) {
        const group = event.chatId ? this.registry.get(event.chatId) : null;
        this.traceEvent(event, receivedAt, group);
        this.ackReceipt(event, group);
        const key = event.key?.startsWith('picker:') ? 'picker' : event.topicId;
        const initialGroup = this.queues.has(key) ? undefined : group;
        return await this.enqueue(() => this.receive(event, initialGroup), key);
      }
    } finally { release(); }
  }
  async refuse(event) {
    if (event.chatId && event.openId && await this.store.claim([`refusal:${event.chatId}:${event.openId}`])) {
      if (event.topicId && event.kind === 'message') await this.feishu.reply(event.topicId, '你还没有控制权限，请联系配置此机器人的人。');
      else await this.feishu.send(event.chatId, '你还没有控制权限，请联系配置此机器人的人。');
    }
  }
  async handleModelCommand(event, group, binding) {
    const text = (event.kind === 'button' ? event.settingsCommand : event.text)?.trim();
    if (!group || !event.topicId || !text) return false;
    if (event.kind === 'button' && /^\/engine(?:\s|$)/i.test(text)) {
      const args = text.split(/\s+/u).slice(1);
      await this.engine(event, binding, args.length ? args.join(' ').toLowerCase() : null);
      return true;
    }
    if (!this.onModelCommand || !/^\/(model|provider)(?:\s|$)/.test(text)) return false;
    const member = this.bindingMember(binding, group);
    const engines = this.store.data.groupEngines;
    const engine = binding?.cli ?? (binding && engines?.[modelKey(event.chatId, binding)]) ??
      member?.cli ?? engines?.[event.chatId] ?? group.cli;
    if (!engine) return false;
    const hasLiveTerminal = Boolean(binding && !binding.dormant && !binding.frozen && !HEADLESS_ONLY_CLIS.has(engine));
    if (event.kind === 'button') {
      const cardOwner = this.store.data.cardSchemas?.[event.messageId];
      if (cardOwner?.engine && cardOwner.engine !== engine) {
        await this.feishu.reply(event.topicId, '话题引擎已更改，请重新发送 /model。');
        return true;
      }
      if (!cardOwner?.engine && engine !== 'agy') {
        await this.feishu.reply(event.topicId, '话题引擎已更改，请重新发送 /model。');
        return true;
      }
    } else if (hasLiveTerminal) {
      return false;
    }
    if (await this.pointToTopic(event)) return true;
    const { chatId, topicId } = event;
    const sourceCardId = event.kind === 'button' ? (event.messageId ?? null) : null;
    const cardId = await this.onModelCommand({ text, chatId, topicId, engine, cwd: binding?.cwd ?? member?.cwd ?? group.cwd, sourceCardId });
    if (cardId) await this.rememberCard(cardId, {}, 'host-model', { chatId, topicId, engine });
    return true;
  }
  async receive(event, resolvedGroup = undefined) {
    if (this.stopped) return;
    if (event.kind === 'message' && event.senderType !== 'user') return; // never loop on bot output
    const group = resolvedGroup === undefined ? this.registry.get(event.chatId) : resolvedGroup;
    const systemCommand = isSystemCommand(event);
    if (!group && !(systemCommand && event.chatType === 'p2p')) return;
    if (!isSystemOperator(event, group, this.registry, this.config)) {
      if (group) await this.refuse(event); return;
    }
    let binding = group ? this.store.binding(event.chatId, event.topicId) : null;
    try {
      if (!binding?.topicWithdrawn && await this.handleModelCommand(event, group, binding)) return;
      // Mirror contract: a deleted topic gets nothing at all; a closed topic gets
      // one "会话已关闭。" for the user's message and no card pushes.
      if (binding?.topicWithdrawn || binding?.closed) {
        const action = isSystemCommand(event) ? { type: 'system' } : route(event.text, true);
        await this.log(event, binding, action.type ?? 'input', event.text ?? '');
        if (this.headless && !binding.topicWithdrawn && event.kind === 'message' && !systemCommand && action.type === 'input') {
          await this.headlessTurn(binding, action.text, event); return;
        }
        if (!binding.topicWithdrawn) await this.closedNotice(event.topicId);
        return;
      }
      if (event.kind === 'button') { await this.button(event, binding); return; }
      if (systemCommand) {
        await this.log(event, binding, isUsageCommand(event) ? 'usage' : 'health');
        let text;
        try { text = await (isUsageCommand(event) ? this.readUsage() : this.readStatus()); } catch { /* sanitized */ }
        if (typeof text !== 'string' || !text.trim()) text = '状态暂时无法读取，请稍后再试。';
        // The usage panel is a desktop popup: the topic card must stay the way
        // back into the conversation, so the answer lands on that card.
        if (binding) {
          const state = this.state(binding);
          state.systemStatusRequested = true;
          state.systemStatusText = text;
          try { await this.refresh(binding, true, false, true); await this.refreshCard(binding); }
          catch (error) {
            this.reportFailure('card_refresh_failed', error);
            await this.feishu.reply(event.topicId, text);
          } finally { state.systemStatusRequested = false; }
        } else if (event.isReply) await this.feishu.reply(event.topicId, text);
        else await this.feishu.send(event.chatId, text);
        return;
      }
      // A new user turn retires the previous status answer on the card.
      if (binding && event.kind === 'message') this.state(binding).systemStatusText = null;
      if (await this.pointToTopic(event)) return;
      const action = route(event.text, Boolean(binding));
      await this.log(event, binding, action.type, event.text ?? '');
      if (action.type === 'error') { await this.feishu.reply(event.topicId, action.message); return; }
      if (action.type === 'list') { await this.list(event); return; }
      if (action.type === 'info') {
        if (!binding.dormant && !binding.frozen) {
          try { await this.verify(binding); }
          catch (error) { if (!['binding_dormant', 'backend_unavailable'].includes(error.code)) throw error; }
        }
        const current = this.store.binding(binding.chatId, binding.topicId), session = this.sessionIdentity(current);
        await this.feishu.reply(binding.topicId, `会话：${session.title}\nCLI：${current.cli ?? '未知'}\n会话 ID：\n${session.sessionId ?? '未知，暂未取得可靠的会话编号'}`);
        return;
      }
      if (action.type === 'closePicker') { await this.picker.show(event, binding); return; }
      if (action.type === 'engine') { await this.engine(event, binding, action.name); return; }
      if (action.type === 'open') { await this.open(event, action.paneId); return; }
      if (action.type === 'move') { await this.move(event, action.paneId ?? binding.paneId); return; }
      if (action.type === 'create') {
        if (event.isReply) {
          const row = this.unboundReplyEngine(event, group);
          if (row) await this.createDormantTopic(event, action, row, group);
          else await this.feishu.reply(event.topicId, '这个话题还没有连接终端。请发送 /t ls，点 [打开] 进入终端话题。');
          return;
        }
        await this.createTopic(event, action, group);
        return;
      }
      if (action.type === 'close') {
        if (action.kill) {
          await this.verify(binding);
          const panes = await this.backend.list();
          if (!panes.some(p => p.pane_id === binding.paneId && p.terminal_id === binding.identity.terminalId))
            throw Object.assign(new Error('Binding unverified'), { code: 'binding_unverified' });
          await this.backend.close(binding.paneId);
        }
        await this.store.unbind(binding.chatId, binding.topicId); this.runtime.delete(binding.topicId); this.resubscribe();
        await this.feishu.reply(binding.topicId, action.kill ? '终端已关闭，话题已停止同步。' : '话题已停止同步，终端仍在 VPS 上运行。');
        return;
      }
      if (binding && ['input', 'raw', 'keys', 'screen', 'ok', 'retry', 'retry-new', 'skip'].includes(action.type)) {
        try { await this.verify(binding); }
        catch (error) { if (error.code !== 'binding_dormant') throw error; }
        binding = this.store.binding(binding.chatId, binding.topicId);
        if (['retry', 'retry-new', 'skip'].includes(action.type)) {
          await this.resolveQueuedInput(binding, action.type); return;
        }
        if (action.type === 'ok' && binding.needs_check && binding.queuedInputs?.length) {
          await this.feishu.reply(binding.topicId, '请先检查终端；确认队首未送达后发送 /t retry，已送达或要放弃队首时发送 /t skip。'); return;
        }
        const clearLine = binding.needs_check && action.type === 'keys' && action.keys.length === 1 && action.keys[0] === 'ctrl+u';
        if (binding.needs_check && binding.queuedInputs?.length && action.type === 'keys' && !clearLine) {
          await this.feishu.reply(binding.topicId, '消息等待确认；请先检查终端，再选择 /t retry 或 /t skip。'); return;
        }
        if (binding.dormant || binding.wakePending || (binding.queuedInputs?.length && !['screen', 'ok'].includes(action.type) && !clearLine)) {
          await this.wake.route(binding, this.headless ? { ...action, openId: event.openId ?? null } : action); return;
        }
      }
      if (action.type === 'screen') {
        this.state(binding).dirty = true; await this.refresh(binding, true);
        const { read } = await this.readVerified(binding, () => this.backend.read(binding.paneId, { source: 'visible' }));
        for (const part of splitText(clean(read.text), 4000)) {
          await this.verify(binding);
          await this.feishu.reply(binding.topicId, outputCard(part, { full: true }), 'interactive');
        }
        return;
      }
      if (action.type === 'ok') {
        await this.verify(binding);
        await this.store.update(binding.chatId, binding.topicId, { needs_check: false });
        await this.feishu.reply(binding.topicId, '已确认检查过屏幕，可以继续输入。'); return;
      }
      if (action.type === 'keys') await this.writeInput(binding, 'keys', { keys: action.keys }, action.keys.length === 1 && action.keys[0] === 'ctrl+u');
      if (action.type === 'raw') await this.writeInput(binding, 'text', { text: action.text });
      if (action.type === 'input' && !await this.menuReply(binding, event, action.text)) await this.input(binding, action.text);
      this.state(binding).dirty = true;
    } catch (error) {
      if (error.code === 'binding_dormant') return;
      if (error.code === 'backend_unavailable' && binding && !this.store.binding(binding.chatId, binding.topicId)?.frozen) {
        await this.outageNotice(binding); return;
      }
      if (error.code === 'binding_unverified') {
        await this.feishu.reply(event.topicId, '终端已变化（可能重启或迁移过），已暂停同步。发送 /t ls，点 [打开] 重新绑定'); return;
      }
      if (this.store.binding(event.chatId, event.topicId)?.needs_check) {
        let screen = '[暂时无法读取屏幕，请发送 /t screen 查看]';
        try { screen = screenText((await this.readVerified(binding, () => this.backend.read(binding.paneId, { source: 'visible', lines: 40 }))).read.text); } catch {}
        await this.feishu.reply(event.topicId, `请先检查输入是否成功，系统没有重复发送。查看下方屏幕；如需清空当前输入行，发送 /t k ctrl+u；确认后发送 /t ok，再继续输入。\n${screen}`); return;
      }
      // Never echo upstream error messages: they may contain terminal content.
      const code = /^[a-z_0-9]+$/i.test(String(error.code)) ? String(error.code) : 'operation_failed';
      await this.feishu.reply(event.topicId, `操作未完成（${code}），系统没有重复发送输入。请发送 /t screen 查看屏幕，或 /t ls 查看终端。`);
    }
  }
  async createTopic(event, action, resolvedGroup = undefined) {
    // Resuming a bound session is a migration request. Start the command in
    // the selected backend without creating a competing topic/binding; the
    // verified process scan will move the original topic once Claude runs.
    const resume = /(?:^|&&\s*)claude\s+--resume(?:=|\s+)(?:"([a-zA-Z0-9_-]+)"|'([a-zA-Z0-9_-]+)'|([a-zA-Z0-9_-]+))(?=\s|$)/u.exec(action.text);
    const sessionId = resume && (resume[1] ?? resume[2] ?? resume[3]);
    const original = this.config.sessionFollow !== 'warn' && sessionId &&
      this.store.list().find(b => b.chatId === event.chatId && (b.claudeSessionId === sessionId || b.sessionId === sessionId));
    if (this.config.claudeCswapPath && sessionId) {
      const candidates = await this.sessionFollow.candidates(sessionId);
      if (candidates.length > 1) {
        await this.feishu.reply(event.topicId, '检测到多个 Claude 进程正在使用同一会话；未新建或结束终端，请先检查。'); return;
      }
      if (candidates.length) {
        const terminals = await this.backend.list();
        const terminal = this.sessionFollow.terminal(candidates[0], terminals, this.backend);
        if (!terminal) { await this.feishu.reply(event.topicId, '该会话已在其他进程运行，无法安全绑定；未新建终端。'); return; }
        const owner = this.store.forPane(terminal.pane_id);
        if (owner) {
          if (owner.chatId !== event.chatId) { await this.feishu.reply(event.topicId, '该会话已由其他话题使用，未新建终端。'); return; }
          await this.store.transaction(data => { (data.topicPointers ??= []).push({ chatId: event.chatId, oldTopicId: event.messageId,
            topicId: owner.topicId, title: owner.topicRoot?.text ?? owner.topicId }); });
          await this.pointToTopic(event); return;
        }
        const identity = await this.identity(terminal.pane_id, true), root = await this.newRoot(terminal, action.text);
        await this.store.bind({ chatId: event.chatId, topicId: event.messageId, paneId: terminal.pane_id, identity, ...root.session,
          cli: 'claude', sessionId, claudeSessionId: sessionId, sessionSource: 'verified', sessionVerified: true,
          ...(candidates[0].claudeAccount ? { claudeAccount: candidates[0].claudeAccount } : {}),
          topicRoot: { type: 'user', text: action.text, createdAt: this.now() }, welcomePending: true });
        const bound = this.store.binding(event.chatId, event.messageId);
        await this.verify(bound); this.resubscribe();
        await this.feishu.reply(event.topicId, '已绑定正在运行的 Claude 会话，未新建终端。'); return;
      }
      if (original) {
        await this.store.transaction(data => { (data.topicPointers ??= []).push({ chatId: event.chatId, oldTopicId: event.messageId,
          topicId: original.topicId, title: original.topicRoot?.text ?? original.topicId }); });
        await this.pointToTopic(event); return;
      }
    }
    if (original) {
      await this.log(event, original, 'session_resume_input', action.text);
      const pane = await this.backend.create(action.text, this.registry.get(event.chatId)?.cwd ?? this.config.defaultCwd,
        { labels: terminalLabels(this.registry, event.chatId) });
      this.notifyTerminal(original, pane);
      await this.store.transaction(data => {
        (data.createdTerminals ??= []).push(pane.terminal_id);
        (data.topicPointers ??= []).push({ chatId: event.chatId, oldTopicId: event.messageId,
          topicId: original.topicId, title: original.topicRoot?.text ?? original.topicId });
      });
      await this.pointToTopic(event); return;
    }
    // A plain root message in a group with a default CLI skips the shell:
    // the topic binds dormant and the wake path launches the CLI directly.
    // /engine's stored group default wins over the static registry cli.
    // Explicit CLI starts, / commands and the resume migration keep the old path.
    const group = resolvedGroup === undefined ? this.registry.get(event.chatId) : resolvedGroup;
    // A NEW root message that starts with a team member's name opens that
    // member's own topic (their cwd, persona and CLI); the rest is the
    // prompt. A name inside a topic is ordinary input, never a switch.
    const call = this.memberCall(event, group, action.text);
    if (call && await this.createMemberTopic(event, action, group, call)) return;
    const defaultCli = this.store.data.groupEngines?.[event.chatId] ?? group?.cli;
    const defaultRow = defaultCli ? topicRow(defaultCli) : null;
    if (defaultRow && !/^\s*(?:codex|claude|pi)(?:\s|$)/i.test(action.text) && !/^\s*\//u.test(action.text)) {
      await this.createDormantTopic(event, action, defaultRow, group); return;
    }
    if (this.config.claudeCswapPath && /^\s*claude(?:\s|$)/i.test(action.text)) {
      let account;
      try { account = await inheritedClaudeAccount({ sessionId, savedAccounts: this.store.data.claudeAccounts,
        follow: this.sessionFollow, command: this.config.claudeCswapPath, status: this.currentClaudeAccount ?? currentClaudeAccount }); }
      catch {
        // A direct launch command is not a normal topic queue item. Persist it
        // before reporting the failure so a restart cannot discard the input.
        await this.store.transaction(data => {
          const pending = data.pendingClaudeLaunches ??= [];
          if (!pending.some(item => item.messageId === event.messageId)) pending.push({
            chatId: event.chatId, topicId: event.topicId, messageId: event.messageId, text: action.text, at: this.now() });
        });
        await this.feishu.reply(event.topicId, '无法读取当前 Claude 账号；启动命令已保留，未启动终端，请稍后重试。'); return;
      }
      if (sessionId && (await this.sessionFollow.candidates(sessionId)).length) {
        await this.feishu.reply(event.topicId, '该会话刚刚在其他终端启动；未新建终端，请在原话题继续。'); return;
      }
      const args = action.text.replace(/^\s*claude\b/i, '').trim();
      action = { ...action, text: `${shellQuote(this.config.claudeCswapPath)} run ${account} --${args ? ` ${args}` : ''}` };
    } else if (this.config.claudeCswapPath && (sessionId || /(?:^|[;&|]\s*)claude(?:\s|$)/i.test(action.text))) {
      await this.feishu.reply(event.topicId, '请单独使用 Claude 启动或恢复命令，未启动终端。'); return;
    }
    const pane = await this.createPane(event.chatId);
    const identity = await this.identity(pane.pane_id);
    const root = await this.newRoot(pane, action.text);
    const topicId = event.messageId;
    await this.store.bind({ chatId: event.chatId, topicId, paneId: pane.pane_id, identity, ...root.session,
      topicRoot: { type: 'user', text: action.text, createdAt: this.now() }, welcomePending: true });
    const created = this.store.binding(event.chatId, topicId);
    this.notifyTerminal(created, pane);
    await this.verify(created); this.resubscribe();
    await this.log(event, created, 'first_input', action.text);
    await this.input(created, action.text, false, true);
  }
  // "甲，…" / "甲：…" / "甲 …" on a new root message = call that member.
  memberCall(event, group, text) {
    if (event.isReply || !Array.isArray(group?.members) || !group.members.length) return null;
    if (/^\s*\//u.test(text)) return null;
    const call = matchMember(text, group.members);
    return call && call.member.key ? call : null;
  }
  // Every call opens a new session in the member's own topic: the binding
  // carries the member key (so engine/model memory is group + member), the
  // member's cwd, CLI row and persona; the stripped text is the first prompt.
  async createMemberTopic(event, action, group, { member, prompt }, options = {}) {
    const key = modelKey(event.chatId, { member: member.key });
    const cli = this.store.data.groupEngines?.[key] ?? member.cli ?? this.store.data.groupEngines?.[event.chatId] ?? group?.cli;
    const row = topicRow(cli);
    if (!row) return false;
    // A bare nickname queues nothing; a delivery's 📨 root is the topic root
    // only (`queue: false`), so the CLI starts and waits for the input.
    await this.createDormantTopic(event, { ...action, text: options.queue === false ? action.text : prompt },
      row, group, member, options);
    return true;
  }
  async createDormantTopic(event, action, row, group, member = null, { queue = Boolean(action.text) } = {}) {
    const cwd = member?.cwd ?? group?.cwd ?? this.config.defaultCwd;
    const root = this.dormantRoot(action.text, row, cwd, member);
    const topicId = event.topicId;
    const name = member ? member.name ?? member.key : null;
    // paneId is a placeholder until wake.rebind binds the launched terminal;
    // it must stay unique and durable so a restart never rejects the state.
    await this.store.bind({ chatId: event.chatId, topicId, paneId: `pending:${topicId}`, identity: null,
      ...root.session, cliCommand: row.launch, freshLaunch: true, modelFreshTopic: true, dormant: true,
      ...(member ? { member: member.key, memberName: name } : {}),
      instructionsFile: (member ? member.instructionsFile : group?.instructionsFile) ?? null,
      // A bare nickname opens the topic with nothing queued: the CLI starts
      // and waits for the user's next line in its own topic.
      queuedInputs: queue ? [{ id: randomUUID(), type: 'input', text: action.text,
        ...(this.headless ? { openId: event.openId ?? null } : {}) }] : [],
      topicRoot: { type: 'user', text: action.text || (name ?? ''), createdAt: this.now() }, welcomePending: true });
    const created = this.store.binding(event.chatId, topicId);
    if (this.headless && queue) {
      this.state(created); this.resubscribe();
      await this.log(event, created, 'first_input', action.text);
      // Start the runner on the existing topic without waiting on a member card.
      const memberCard = member ? this.postMemberCard(created, root.card)
        .catch(error => this.reportFailure('member_card_failed', error)) : null;
      await this.wake.ensure(created);
      if (memberCard) await memberCard;
      return;
    }
    // A member topic opens with its identity card (`🤖 甲 · Codex`): the
    // user's own message is the topic root, so this is the durable card that
    // names who was called and which CLI runs in the topic.
    if (member) await this.postMemberCard(created, root.card);
    this.state(created); this.resubscribe();
    await this.log(event, created, 'first_input', action.text);
    await this.wake.ensure(created);
  }
  async postMemberCard(binding, card) {
    const cardId = await this.feishu.reply(binding.topicId, card, 'interactive');
    await this.rememberCard(cardId, card, 'member', { chatId: binding.chatId, topicId: binding.topicId });
    await this.updateGeneration(binding, { memberCardId: cardId });
  }
  // Root card for a topic whose CLI has not launched yet: same shape as
  // topicCard, but the grey label shows the agent starting instead of a pane.
  dormantRoot(text, row, cwd, member = null) {
    const title = this.memberTitle(member, row.cli) ?? (sessionTitle(cleanTitle(text)) || this.agentName(row.cli));
    const card = withSessionHeader({ schema: '2.0', config: { update_multi: true },
      header: { title: { tag: 'plain_text', content: title } },
      body: { elements: [{ tag: 'markdown', content: `<font color='grey'>${this.agentName(row.cli)} · 启动中</font>` }] } },
      { title, sessionId: null });
    return { card, session: { cli: row.cli, cwd, sessionId: null, sessionSource: null, sessionTitle: title },
      metadata: { schemaVersion: cardVersion(card), type: 'interactive', text: title, publishedTitle: title,
        publishedSessionId: null, publishedTreeHeader: 'null', createdAt: this.now(), lastAttemptAt: null, stopped: false } };
  }
  // The root card of a member topic names the person, then the CLI it runs
  // (`🤖 甲 · Codex`), so one group can host several members of one CLI.
  memberTitle(member, cli) {
    const name = String(member?.name ?? member?.key ?? '').trim().slice(0, 40);
    return name && cli ? `🤖 ${name} · ${this.agentName(cli)}` : null;
  }
  memberOf(chatId, key, group = undefined) {
    if (!key) return null;
    const entry = group === undefined ? this.registry.get(chatId) : group;
    return (entry?.members ?? []).find(member => member?.key === key) ?? { key };
  }
  bindingMember(binding, group = undefined) { return binding?.member ? this.memberOf(binding.chatId, binding.member, group) : null; }
  async setGroupEngine(chatId, cli, member = null) {
    const key = modelKey(chatId, { member });
    await this.store.transaction(data => { (data.groupEngines ??= {})[key] = cli; });
  }
  // A topic owns its model; group memory is only a seed for a new topic.
  // Older pending topics have freshLaunch and no identity, but no marker yet.
  modelFor(binding, group = undefined) {
    const key = modelKey(binding?.chatId, binding), cli = binding?.cli;
    if (!key || !cli) return null;
    const own = (binding.modelCli == null || binding.modelCli === cli) ? cleanModel(binding.model) : null;
    if (own) return own;
    const fresh = binding.freshLaunch && !binding.sessionId && (binding.modelFreshTopic === true ||
      (binding.modelFreshTopic === undefined && !binding.identity && !binding.sessionReplay));
    const remembered = fresh ? cleanModel(this.store.data.groupModels?.[key]?.[cli]) : null;
    const entry = group === undefined ? this.registry.get(binding.chatId) : group;
    return remembered ?? cleanModel(entry?.defaultModels?.[cli]);
  }
  async rememberModel(binding, observed) {
    const current = this.store.binding(binding.chatId, binding.topicId);
    if (!this.sameGeneration(binding, current) || (binding.cli && binding.cli !== current.cli)) return;
    const key = modelKey(current.chatId, current), cli = current.cli, value = cleanModel(observed);
    if (!key || !cli || !value) return;
    if (current.modelCli === cli && sameModel(current.model, value) && sameModel(this.store.data.groupModels?.[key]?.[cli], value)) return;
    await this.store.transaction(data => {
      const target = data.bindings.find(item => item.chatId === binding.chatId && item.topicId === binding.topicId);
      if (!this.sameGeneration(binding, target) || target.cli !== cli) return;
      target.model = value; target.modelCli = cli;
      ((data.groupModels ??= {})[key] ??= {})[cli] = value;
    });
  }
  availableEngines(extraCli = null) {
    const rows = selectableEngines(Boolean(this.headless));
    if (extraCli && !rows.some(r => r.cli === extraCli)) {
      const extra = topicRow(extraCli);
      if (extra) rows.push(extra);
    }
    return rows;
  }
  // /engine: without a name, show one action card (current topic CLI, group
  // default, one button per selectable engine). With a name, switch the group
  // default and the current topic. Unknown names get the valid list as text.
  async engine(event, binding, name) {
    const group = this.registry.get(event.chatId), member = this.bindingMember(binding);
    // Inside a member topic the stored default belongs to that member only.
    const groupDefault = this.store.data.groupEngines?.[modelKey(event.chatId, binding)] ?? member?.cli ?? group?.cli ?? null;
    const engines = this.availableEngines(binding?.cli ?? groupDefault);
    if (!name) {
      if (!group) {
        await this.feishu.reply(event.topicId, '该群没有默认 CLI。');
        return;
      }
      const card = { kind: 'engine', chatId: event.chatId, topicId: event.topicId, inTopic: true,
        createdAt: this.now(), nonce: randomUUID() };
      const view = engineCard({ topicId: event.topicId, nonce: card.nonce, current: binding?.cli ?? null, group: groupDefault, engines });
      card.messageId = await this.feishu.reply(event.topicId, view, 'interactive');
      await this.rememberCard(card.messageId, view, 'engine', card);
      await this.store.saveActionCard(card, this.now());
      return;
    }
    const row = engines.find(r => r.cli === name);
    if (!row) {
      await this.feishu.reply(event.topicId, `未知引擎：${name}。可选：${engines.map(r => r.cli).join('、')}。也可发送 /engine 后点按钮选择。`);
      return;
    }
    await this.switchEngine(event, binding, row);
  }
  // Button path: same nonce/ownership checks as other management cards, and
  // the one-shot consume happens before any state change.
  async engineButton(event) {
    const card = this.store.actionCard(event.messageId);
    const cli = /^engine:([a-z][a-z0-9-]*)$/.exec(event.key ?? '')?.[1];
    const binding = card ? this.store.binding(card.chatId, card.topicId) : null;
    const group = card ? this.registry.get(card.chatId) : null;
    const member = this.bindingMember(binding, group);
    const groupDefault = card ? (this.store.data.groupEngines?.[modelKey(card.chatId, binding)] ?? member?.cli ?? group?.cli ?? null) : null;
    const row = this.availableEngines(binding?.cli ?? groupDefault).find(r => r.cli === cli);
    if (!card || card.kind !== 'engine' || card.spent || !row ||
        card.chatId !== event.chatId || card.topicId !== event.topicId || card.nonce !== event.nonce ||
        !await this.store.consumeActionCard(card)) {
      await this.feishu.reply(event.topicId || event.messageId, '这张卡片已失效，请重新发送 /engine。'); return;
    }
    await this.log(event, binding, 'engine_button', cli);
    await this.switchEngine(event, binding, row, card);
  }
  // One switch. The group default is remembered only once the change actually
  // applies; if the old CLI refuses to exit, nothing is modified. card = the
  // action card to patch (button path); text commands publish one result card.
  async switchEngine(event, binding, row, card = null) {
    const chatId = event.chatId;
    // A member topic stores its engine under group + member, so switching one
    // member's CLI never changes the group default or another member's row.
    const member = binding?.member ?? null, where = member ? '该成员' : '本群';
    const key = modelKey(chatId, { member });
    const previous = binding?.cli ?? this.store.data.groupEngines?.[key] ?? this.memberOf(chatId, member)?.cli ?? this.registry.get(chatId)?.cli ?? null;
    const done = async (text, ok = true, title) => {
      const modelButton = ok && this.onModelCommand && event.topicId
        ? { topicId: event.topicId, label: `🤖 选择 ${this.agentName(row.cli)} 模型 (/model)` }
        : null;
      const view = engineResultCard(text, ok, title, { modelButton });
      let cardId = null;
      if (card) {
        await this.patchCard(card.messageId, view, 'engine');
        cardId = card.messageId;
      } else {
        cardId = await this.feishu.reply(event.topicId, view, 'interactive');
      }
      if (modelButton && cardId) {
        await this.rememberCard(cardId, view, 'host-model', { chatId, topicId: event.topicId, engine: row.cli });
      }
    };
    const syncHostEngine = async () => {
      if (!this.onEngineChange) return;
      try {
        await this.onEngineChange({ chatId, topicId: event.topicId, member, engine: row.cli, previousEngine: previous });
      } catch (error) {
        this.reportFailure('engine_persist_failed', error);
      }
    };
    if (binding && binding.cli === row.cli) {
      await this.setGroupEngine(chatId, row.cli, member);
      await syncHostEngine();
      await done(`已经是 ${this.agentName(row.cli)}。`, true, '话题引擎');
      return;
    }
    if (binding?.frozen) {
      await this.setGroupEngine(chatId, row.cli, member);
      await syncHostEngine();
      await done(`已把${where}默认引擎设为 ${this.agentName(row.cli)}；这个话题已暂停同步，未做改动。`);
      return;
    }
    const isLiveTerminalBinding = Boolean(
      binding
      && !binding.dormant
      && !binding.wakePending
      && !HEADLESS_ONLY_CLIS.has(binding.cli)
      && !String(binding.paneId ?? '').startsWith('pending:')
    );
    if (isLiveTerminalBinding) {
      const hc = this.backend.backends.get('hc');
      if (!hc || !/^hc:/u.test(binding.paneId ?? '')) { await done('当前终端不在 hc 后端，暂不支持切换引擎。', false); return; }
      if (!await this.exitEngineCli(binding, hc)) {
        const running = lookupCli(await hc.inspect(binding.paneId).catch(() => null));
        await done(`未能退出 ${this.agentName(running?.cli ?? binding.cli ?? '命令行')}，未做任何修改。请稍后重试。`, false);
        return;
      }
    }
    await this.setGroupEngine(chatId, row.cli, member);
    await syncHostEngine();
    if (!binding) {
      await done(`✅ ${where}默认引擎已设为 ${this.agentName(row.cli)}；这个话题还没有绑定终端，新话题会直接使用。`);
      return;
    }
    // Retarget the topic: the old session stays on disk and stays resumable
    // via /t; the wake path performs a fresh launch of the new CLI here.
    if (!await this.updateGeneration(binding, { cli: row.cli, sessionId: null, sessionSource: null, sessionVerified: false,
      sessionHandoff: null, model: null, modelCli: null, modelFreshTopic: false, cliCommand: row.launch, cliCommandSentAt: null,
      freshLaunch: true, dormant: true, wakePending: false,
      wakeTarget: null, wakeAttempt: null, wakeCardId: null, unknownSessionNotified: false, needs_check: false,
      pendingCard: null, pendingMenuCard: null, outputBatch: null, recoveryPending: null })) {
      throw Object.assign(new Error('Binding changed'), { code: 'binding_changed' });
    }
    await done(`✅ 引擎已切换：${previous ? this.agentName(previous) : '命令行'} → ${this.agentName(row.cli)}（${where}新话题也用 ${this.agentName(row.cli)}）`);
    const current = this.store.binding(chatId, binding.topicId);
    try { await this.wake.ensure(current); }
    catch (error) { this.reportFailure('engine_wake_failed', error); }
  }
  // Retire the CLI that the live terminal actually runs, mirroring reap's
  // finish(): send that row's exit keys, poll until the CLI is gone, then
  // close a surviving wrapper shell. Returns false if the CLI never exits.
  async exitEngineCli(binding, hc, timeoutMs = 15000) {
    const gone = error => ['not_found', 'pane_not_found'].includes(error.code);
    const exited = terminal => terminal.terminal_id !== binding.identity?.terminalId || terminal.state !== 'live' || !lookupCli(terminal);
    let terminal;
    try { terminal = await hc.inspect(binding.paneId); }
    catch (error) { if (gone(error)) return true; throw error; }
    if (terminal.terminal_id !== binding.identity?.terminalId) return true;
    const row = lookupCli(terminal);
    if (row) {
      const deadline = this.now() + timeoutMs;
      const attempts = Math.max(1, row.exit?.maxAttempts ?? 1);
      const budget = Math.floor(timeoutMs / attempts);
      for (let attempt = 0; attempt < attempts && !exited(terminal); attempt++) {
        await hc.sendKeys(binding.paneId, row.exit.keys);
        const until = Math.min(deadline, this.now() + budget);
        while (this.now() < until && !exited(terminal)) {
          await this.reap.sleep(100);
          try { terminal = await hc.inspect(binding.paneId); }
          catch (error) { if (gone(error)) return true; throw error; }
        }
      }
      if (!exited(terminal)) return false;
    }
    // CLI gone: close the shell that wrapped it, if one survived. Mirror mode
    // never closes a pane.
    if (terminal.state === 'live' && !this.mirror) { try { await hc.close(binding.paneId); } catch { /* reap reclaims it later */ } }
    return true;
  }
  async pointToTopic(event) {
    const pointer = this.store.data.topicPointers?.find(p => p.chatId === event.chatId && p.oldTopicId === event.topicId);
    if (!pointer) return false;
    const title = this.store.binding(pointer.chatId, pointer.topicId)?.topicRoot?.text ?? pointer.title;
    await this.feishu.reply(event.topicId, `已在新话题「${title}」打开，请到那里继续`);
    return true;
  }
  sessionIdentity(binding) {
    const current = this.store.binding(binding.chatId, binding.topicId) ?? binding;
    return { title: sessionTitle(current.sessionTitle || current.topicRoot?.publishedTitle || current.topicRoot?.text || '终端'),
      sessionId: current.sessionId ?? current.claudeSessionId ?? null };
  }
  sessionCard(card, binding) {
    const current = this.store.binding(binding.chatId, binding.topicId) ?? binding;
    const decorated = this.tree.decorate(withSessionHeader(card, this.sessionIdentity(current)), current);
    const status = this.runtime.get(binding.topicId)?.systemStatusText;
    if (status) {
      const escaped = clean(status).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/`/g, '`​');
      const elements = decorated.body?.elements ?? decorated.elements;
      elements.splice(1, 0, { tag: 'markdown', content: '**状态查询**\n```text\n' + escaped + '\n```' });
    }
    return decorated;
  }
  async newRoot(pane, fallback, known = {}) {
    const title = topicTitle(pane, fallback), facts = await this.sessionFollow.describe(pane);
    const sessionId = (facts.sessionVerified ? facts.sessionId : null) ?? known.sessionId ?? null;
    const card = this.tree.root(pane, title, sessionId, known), publishedTitle = card.header.title.content;
    return { card, session: { ...facts, sessionId, sessionSource: facts.sessionVerified ? 'verified' : known.sessionSource ?? null, sessionTitle: title },
      metadata: { schemaVersion: cardVersion(card), type: 'interactive', text: publishedTitle, publishedTitle, publishedSessionId: sessionId,
      publishedTreeHeader: JSON.stringify(this.tree.view({ ...known, sessionTitle: title }, pane)),
      createdAt: this.now(), lastAttemptAt: null, stopped: false } };
  }
  async syncTopicTitle(binding, pane) {
    // Mirror mode has a single title authority (Mirror.syncTitle). Two writers
    // reverted each other's title and produced one PATCH per minute forever.
    if (this.mirror) return;
    if (!this.mayPush(binding?.topicId)) return;
    const root = this.store.binding(binding.chatId, binding.topicId)?.topicRoot;
    // Legacy roots have unknown sender, edit count and administrator edit window.
    // Never infer edit eligibility from a text prefix or migrate their type.
    if (root?.type !== 'interactive' || root.stopped) return;
    const state = this.state(binding), now = this.now();
    if (now - root.createdAt >= 14 * 86400000) {
      await this.updateGeneration(binding, { topicRoot: { ...root, stopped: true } }); return;
    }
    const current = this.store.binding(binding.chatId, binding.topicId), session = this.sessionIdentity(current);
    const ownTitle = topicTitle(pane, session.title), title = this.tree.title(pane, ownTitle, current), sessionId = session.sessionId;
    const treeHeader = JSON.stringify(this.tree.view(current, pane));
    const candidate = JSON.stringify([title, sessionId, treeHeader]);
    if (state.titleCandidate !== candidate) { state.titleCandidate = candidate; state.titleSince = now; }
    if ((title === root.publishedTitle && sessionId === (root.publishedSessionId ?? null) && treeHeader === (root.publishedTreeHeader ?? 'null')) || now - state.titleSince < 10000 ||
        (root.lastAttemptAt !== null && now - root.lastAttemptAt < 60000)) return;
    await this.verify(binding);
    const attempted = { ...root, lastAttemptAt: now };
    await this.updateGeneration(binding, { topicRoot: attempted });
    try {
      await this.patchCard(binding.topicId, this.tree.root(pane, ownTitle, sessionId, current), 'root');
      await this.updateGeneration(binding, { topicRoot: { ...attempted, text: title, publishedTitle: title, publishedSessionId: sessionId, publishedTreeHeader: treeHeader } });
    } catch (error) {
      if (['230031', '230011', '230110'].includes(String(error.code)))
        await this.updateGeneration(binding, { topicRoot: { ...attempted, stopped: true } });
      else this.onError('topic_title_update_failed');
    }
  }
  log(event, binding, action, text = '') {
    return this.audit(auditRecord({ openId: event.openId, topicId: binding?.topicId ?? event.topicId, paneId: binding?.paneId, action, text }));
  }
  async identity(paneId, allowDesktop = false) {
    const pane = await this.backend.get(paneId, { allowDesktop });
    return this.backend.identity(pane);
  }

  async verify(binding) {
    const expected = binding;
    binding = this.store.binding(binding.chatId, binding.topicId);
    if (!this.sameGeneration(expected, binding)) throw Object.assign(new Error('Binding changed'), { code: 'binding_changed' });
    if (binding.dormant) throw Object.assign(new Error('Binding dormant'), { code: 'binding_dormant' });
    if (binding.frozen || !binding.identity) throw Object.assign(new Error('Binding unverified'), { code: 'binding_unverified' });
    const state = this.state(binding);
    await this.outageNotice(binding);
    if (this.now() < (state.verifyRetryAt ?? 0)) throw Object.assign(new Error('Verification backing off'), { code: 'backend_unavailable' });
    try {
      const terminal = await this.backend.get(binding.paneId, { allowDesktop: binding.allowDesktop });
      const current = this.backend.identity(terminal);
      const latest = this.store.binding(binding.chatId, binding.topicId);
      if (!this.sameGeneration(binding, latest) || latest.frozen) throw Object.assign(new Error('Binding changed'), { code: 'binding_changed' });
      if (Object.keys(current).some(key => current[key] !== binding.identity[key] || current[key] !== expected.identity?.[key] || current[key] !== latest.identity?.[key]))
        throw Object.assign(new Error('Identity mismatch'), { code: 'identity_mismatch', identityProof: true });
      Object.assign(state, { verified: true, verifyRetryAt: 0 });
      await this.observeBinding(binding, terminal);
      if (!state.ioOutage) Object.assign(state, { outageSince: null, outageNotified: false, verifyAttempts: 0 });
    } catch (error) {
      if (error.code === 'binding_changed') throw error;
      let proven = error.identityProof === true;
      if (['pane_not_found', 'terminal_finished', 'not_found'].includes(error.code)) {
        // A failed aggregate list hides backend outages. Only a successful
        // list from this binding's own backend can prove absence.
        try {
          const panes = await this.backend.backend(binding.paneId).list();
          const pane = panes.find(p => p.pane_id === binding.paneId);
          if (!pane || pane.state === 'finished') {
            await this.wake.dormant(binding);
            throw Object.assign(new Error('Binding dormant'), { code: 'binding_dormant' });
          }
          proven = !pane || !this.identitiesMatch(binding, pane);
        } catch (listError) { if (listError.code === 'binding_dormant') throw listError; error = listError; }
      }
      if (!proven) {
        return this.backendUnavailable(binding, error);
      }
      if (binding && this.sameGeneration(binding, this.store.binding(binding.chatId, binding.topicId))) {
        await this.updateGeneration(binding, { frozen: true, discardedOutput: Boolean(binding.outputBatch) || binding.discardedOutput,
          outputBatch: null, pendingCard: null });
        this.runtime.delete(binding.topicId);
        this.resubscribe();
      }
      throw Object.assign(new Error('Binding unverified'), { code: 'binding_unverified' });
    }
  }
  async backendUnavailable(binding, error, ioOutage = false) {
    const state = this.state(binding);
    state.verified = false;
    state.ioOutage ||= ioOutage;
    state.outageSince ??= this.now();
    state.verifyRetryAt = this.now() + Math.min(1000 * 2 ** (state.verifyAttempts ?? 0), 30000);
    state.verifyAttempts = Math.min((state.verifyAttempts ?? 0) + 1, 5);
    this.backend.reportError(this.backend.backend(binding.paneId), error);
    await this.outageNotice(binding);
    throw Object.assign(new Error('Terminal backend temporarily unavailable'), { code: 'backend_unavailable' });
  }
  async outageNotice(binding) {
    const state = this.state(binding);
    if (state.outageSince != null && this.now() - state.outageSince > 120000 && !state.outageNotified) {
      await this.feishu.reply(binding.topicId, '暂时连不上终端服务，正在重试');
      state.outageNotified = true;
    }
  }
  identitiesMatch(binding, pane) {
    const current = this.backend.identity(pane), stored = binding.identity;
    return Boolean(stored?.terminalId && current.terminalId && pane.pane_id === binding.paneId &&
      [...new Set([...Object.keys(current), ...Object.keys(stored)])].every(k => current[k] === stored[k]));
  }
  async healBinding(binding) {
    if (binding.frozen) {
      const state = this.state(binding);
      if (this.now() < (state.healRetryAt ?? 0)) return;
      let pane;
      try { pane = await this.backend.get(binding.paneId, { allowDesktop: binding.allowDesktop }); }
      catch (error) {
        state.healRetryAt = this.now() + 30000;
        this.backend.reportError(this.backend.backend(binding.paneId), error);
        return;
      }
      if (!this.identitiesMatch(binding, pane)) return;
      const generation = randomUUID();
      if (!await this.updateGeneration(binding, { frozen: false, generation, nonce: randomUUID(), menuNonce: randomUUID(),
        pendingMenuCard: null, menuConfirm: null, cardSignature: null,
        pendingCard: binding.pendingCard ? { ...binding.pendingCard, staleNonce: true } : null,
        outputBatch: binding.outputBatch ? { ...binding.outputBatch, generation } : null,
        recoveryPending: { uuid: randomUUID(), createdAt: this.now() } })) return;
      this.runtime.delete(binding.topicId);
      binding = this.store.binding(binding.chatId, binding.topicId);
    }
    if (!binding.recoveryPending) return;
    if (!binding.recoveryPending.cardDone) {
      await this.resumeTopic(binding);
      const recoveryPending = { ...binding.recoveryPending, cardDone: true };
      if (!await this.updateGeneration(binding, { recoveryPending })) return;
      binding = this.store.binding(binding.chatId, binding.topicId);
    }
    await this.verify(binding);
    await this.feishu.reply(binding.topicId, { schema: '2.0', body: { elements: [
      { tag: 'markdown', content: '<font color="grey">已恢复同步</font>' },
    ] } }, 'interactive', binding.recoveryPending.uuid);
    await this.updateGeneration(binding, { recoveryPending: null });
    this.resubscribe();
  }
  sameGeneration(binding, current) {
    return Boolean(current && (binding.generation ?? 0) === (current.generation ?? 0));
  }
  updateGeneration(binding, patch) {
    return this.store.transaction(data => {
      const current = data.bindings.find(b => b.chatId === binding.chatId && b.topicId === binding.topicId);
      if (!this.sameGeneration(binding, current)) return false;
      Object.assign(current, patch); return true;
    });
  }
  async readVerified(binding, read) {
    await this.verify(binding);
    let result;
    try { result = await read(); }
    catch (error) {
      if (['unavailable', 'connection_error', 'connection_closed', 'timeout', 'backend_unavailable',
        'backend_unreachable', 'startup_not_ready', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error.code))
        return this.backendUnavailable(binding, error, true);
      throw error;
    }
    // Neither read API carries terminal identity. Discard both snapshots if
    // the server changed between verification and the completed reads.
    await this.verify(binding);
    return result;
  }
  async writeInput(binding, method, params, allowClear = false, staged = false) {
    this.reap.input(binding.topicId);
    await this.verify(binding);
    const wasChecking = this.store.binding(binding.chatId, binding.topicId).needs_check && !staged;
    if (wasChecking && !allowClear) throw Object.assign(new Error('Inspect input'), { code: 'needs_check' });
    // Persist intent before the mutation, so a crash also requires inspection.
    await this.store.update(binding.chatId, binding.topicId, { needs_check: true });
    if (method === 'text') {
      await this.initializeTranscript(binding);
      await this.rememberInput(binding, params.text);
    }
    await (method === 'text' ? this.backend.sendText(binding.paneId, params.text) : this.backend.sendKeys(binding.paneId, params.keys));
    if (!wasChecking) await this.store.update(binding.chatId, binding.topicId, { needs_check: false });
  }
  agentName(agent) { return ({ claude: 'Claude', codex: 'Codex', pi: 'Pi', agy: 'Agy' })[String(agent).toLowerCase()] ?? String(agent); }
  inputHash(text) { return inputHash(text); }
  async rememberInput(binding, text) {
    const id = randomUUID(), now = this.now(), normalized = normalizeInput(text);
    await this.store.transaction(data => {
      const b = data.bindings.find(b => b.chatId === binding.chatId && b.topicId === binding.topicId);
      if (!this.sameGeneration(binding, b)) throw new Error('Binding changed');
      if (/^\s*(?:codex|pi)(?:\s|$)/i.test(text)) { b.cliCommand = text.trim(); b.cliCommandSentAt = now; }
      b.sentInputs = [...(b.sentInputs ?? []).filter(item => item.expires > now),
        { id, hash: this.inputHash(text), prefix: normalized.slice(0, 64), length: normalized.length,
          sentAt: now, terminalId: binding.identity.terminalId, expires: now + 600000 }].slice(-100);
    });
    return id;
  }
  async initializeTranscript(binding, pane) {
    const state = this.state(binding);
    try {
      if (!pane) pane = await this.readVerified(binding, () => this.backend.get(binding.paneId));
      const key = String(pane.agent ?? '').toLowerCase(), adapter = this.adaptersFor(pane.pane_id)[key];
      if (!adapter) { state.transcriptSource = null; return; }
      const path = await this.readVerified(binding, () => adapter.locate(pane, this.store.binding(binding.chatId, binding.topicId), this.store.list(), this.now()));
      if (!path) { state.transcriptSource = null; return; }
      if (state.failedTranscript === path && this.now() < state.transcriptRetryAt) { state.transcriptSource = null; return; }
      const current = this.store.binding(binding.chatId, binding.topicId);
      if (!this.sameGeneration(binding, current)) return;
      // Legacy bindings and resumed sessions start at EOF: never replay history.
      // A pending batch owns its old checkpoint until delivery is reconciled.
      if ((!current.transcript || current.transcript.path !== path || current.transcript.adapter !== key) && !current.outputBatch?.transcript) {
        const session = adapter.sessions?.get(path);
        const cursor = session?.cursor ?? (['codex', 'pi'].includes(key) && session?.fresh
          ? null : (await this.readVerified(binding, () => adapter.read(path, { atEnd: true }))).cursor);
        const patch = { transcript: { adapter: key, path, cursor, lastRecordAt: this.now() } };
        if (!current.turn && cursor?.background?.running?.length) {
          patch.turn = freshTurn({ key, path }, this.agentName(key), state.status);
          if (['idle', 'done'].includes(state.status)) { patch.turn.settled = true; patch.turn.status = 'idle'; }
        }
        if (!await this.updateGeneration(binding, patch)) return;
      }
      if (current.transcript?.path === path && current.transcript.lastRecordAt == null)
        await this.updateGeneration(binding, { transcript: { ...current.transcript, lastRecordAt: this.now() } });
      state.transcriptSource = { key, path, adapter };
      const session = adapter.sessions?.get(path);
      if (!current.outputBatch?.transcript && ['codex', 'pi'].includes(key) && session?.sessionId && (current.sessionId !== session.sessionId || current.sessionSource !== 'verified'))
        await this.updateGeneration(binding, { sessionId: session.sessionId, sessionSource: 'verified', sessionVerified: true });
      if (key === 'claude' && session?.sessionId && current.claudeSessionId !== session.sessionId)
        await this.updateGeneration(binding, { claudeSessionId: session.sessionId, sessionId: session.sessionId, sessionHandoff: null });
    } catch (error) {
      state.transcriptSource = null;
      if (error.code === 'binding_unverified' || error.code === 'binding_changed') throw error;
      this.onError('transcript_unavailable');
    }
  }
  async transcriptBatch(binding) {
    const state = this.state(binding), source = state.transcriptSource;
    const current = this.store.binding(binding.chatId, binding.topicId), checkpoint = current.transcript;
    if (!checkpoint || checkpoint.path !== source.path || checkpoint.adapter !== source.key) return null;
    const { items, cursor, model } = await this.readVerified(binding, () => source.adapter.read(source.path, checkpoint.cursor));
    if (JSON.stringify(cursor) === JSON.stringify(checkpoint.cursor)) return null;
    if (items.some(item => item.role === 'user' || item.role === 'assistant'))
      await this.updateGeneration(binding, { inputTranscriptSeen: true });
    const inputs = (current.sentInputs ?? []).filter(item => item.expires > this.now());
    const { chunks, consumedInputs, checkedInputs } = turnChunks(items, current.turn, source,
      this.agentName(source.key), state.status, inputs, text => this.inputHash(text), { now: this.now(), terminalId: current.identity.terminalId });
    for (const chunk of chunks) if (chunk.turn?.inputId && chunk.turn.streamText) {
      const trace = this.timingInputs.get(chunk.turn.inputId);
      if (trace && !trace.transcriptSeen) { trace.transcriptSeen = true; this.emitTiming(trace, 'first_transcript_output'); }
      if (state.streamScreen?.inputId === chunk.turn.inputId) state.streamScreen = null;
    }
    if (!current.turn && !chunks.some(chunk => chunk.turn) && cursor.background?.running?.length) {
      const turn = freshTurn(source, this.agentName(source.key), state.status);
      if (['idle', 'done'].includes(state.status)) { turn.settled = true; turn.status = 'idle'; }
      chunks.push({ turn });
    }
    return { generation: binding.generation ?? 0, checkpoint: state.current, next: 0, chunks, consumedInputs, checkedInputs,
      transcript: { adapter: source.key, path: source.path, cursor,
        lastRecordAt: cursor.offset !== checkpoint.cursor?.offset ? this.now() : checkpoint.lastRecordAt ?? this.now() },
      ...(model ? { model } : {}) };
  }
  async createPane(chatId) {
    return this.enqueue(() => this.createPaneSerial(chatId), 'pane-create');
  }
  async createPaneSerial(chatId) {
    const pane = await this.backend.create(null, this.registry.get(chatId)?.cwd ?? this.config.defaultCwd,
      { labels: terminalLabels(this.registry, chatId) });
    if (pane?.terminal_id) await this.store.transaction(data => {
      data.createdTerminals ??= [];
      if (!data.createdTerminals.includes(pane.terminal_id)) data.createdTerminals.push(pane.terminal_id);
    });
    return pane;
  }
  label(pane) {
    const binding = this.store.list().find(b => b.paneId === pane.pane_id);
    return paneLabel(pane, { bound: Boolean(binding), frozen: Boolean(binding?.frozen),
      owned: this.store.data.createdTerminals?.includes(pane.terminal_id) });
  }
  async list(event) {
    await this.picker.show(event);
  }
  async open(event, paneId, expectedTerminalId) {
    return this.enqueue(() => this.openSerial(event, paneId, expectedTerminalId), `open:${paneId}`);
  }
  async openSerial(event, paneId, expectedTerminalId, options = {}) {
    if (!this.inScope(paneId)) {
      if (!options.automatic) await this.feishu.reply(event.topicId, '本机模式下不能打开远程终端。');
      return;
    }
    const existing = this.store.forPane(paneId);
    if (options.automatic && existing) return existing.topicId;
    if (existing && existing.chatId !== event.chatId) throw new Error('终端已变化，请重新 /t ls');
    if (existing && !existing.frozen) return this.recoverOpen(event, existing, expectedTerminalId);
    const identity = await this.identity(paneId, Boolean(expectedTerminalId));
    if (expectedTerminalId && identity.terminalId !== expectedTerminalId) throw new Error('终端已变化，请重新 /t ls');
    if (existing) {
      await this.store.update(existing.chatId, existing.topicId, { identity, generation: randomUUID(), frozen: false, dormant: false,
        cli: null, cwd: null, sessionId: null, sessionTitle: null, model: null, modelCli: null, modelFreshTopic: false,
        cliCommand: null, cliCommandSentAt: null, wakeTarget: null, wakePending: false, wakeAttempt: null, queuedInputs: [],
        claudeSessionId: null, sessionHandoff: null,
        lastTranscript: undefined, transcript: null, turn: null, cardTurnId: null, cardSignature: null,
        cardMenu: null, cardMenuScreenHash: null, menuConfirm: null, menuPage: 0,
        menuCardId: null, menuNonce: null, pendingMenuCard: null, menuSelected: null, menuSignature: null,
        sentInputs: [], nonce: randomUUID(), pendingCard: null, outputBatch: null, discardedOutput: false });
      this.runtime.delete(existing.topicId);
      await this.verify(this.store.binding(existing.chatId, existing.topicId)); this.resubscribe();
      if (existing.outputBatch || existing.discardedOutput) await this.feishu.reply(existing.topicId, '旧终端未发送完的输出已丢弃');
      await this.feishu.reply(existing.topicId, '已重新绑定到当前终端');
      return this.recoverOpen(event, this.store.binding(existing.chatId, existing.topicId), expectedTerminalId);
    }
    // A fresh top-level bot post is a topic root, even when /t open was a reply.
    const panes = await this.backend.list();
    const pane = panes.find(p => p.pane_id === paneId && p.terminal_id === identity.terminalId);
    if (!pane) throw new Error('Unconfirmed pane identity');
    const tree = options.intent?.tree ?? this.tree.relation(pane, event.chatId);
    const root = options.intent?.root ?? await this.newRoot(pane, undefined, { tree, chatId: event.chatId });
    if (options.automatic) {
      const parent = this.store.binding(event.chatId, options.intent.parentTopicId);
      if (!parent || parent.frozen || parent.dormant || !this.registry.get(event.chatId) || this.tree.parentId(pane) !== parent.paneId) return;
      await this.verify(parent);
    }
    const topicId = await this.feishu.send(event.chatId, root.card, options.intent?.uuid);
    await this.rememberCard(topicId, root.card, 'root');
    await this.store.bind({ chatId: event.chatId, topicId, paneId, identity, ...root.session, ...(tree ? { tree } : {}), topicRoot: root.metadata, welcomePending: true,
      ...(expectedTerminalId ? { allowDesktop: true } : {}) });
    await this.verify(this.store.binding(event.chatId, topicId));
    await this.initializeTranscript(this.store.binding(event.chatId, topicId));
    this.resubscribe(); this.state(this.store.binding(event.chatId, topicId));
    return topicId;
  }
  async topicDescription(binding) {
    let root = this.store.binding(binding.chatId, binding.topicId)?.topicRoot;
    if (!root) {
      try {
        const message = await this.feishu.getMessage(binding.topicId);
        const text = JSON.parse(message.body.content).text;
        const createdAt = Number(message.create_time);
        if (typeof text === 'string' && Number.isFinite(createdAt)) {
          root = { text, createdAt };
          await this.updateGeneration(binding, { topicRoot: root });
        }
      } catch { /* Legacy roots may be unavailable; moving remains possible. */ }
    }
    const chars = Array.from(root?.text ?? binding.topicId);
    const title = chars.slice(0, 30).join('') + (chars.length > 30 ? '…' : '');
    const time = Number.isFinite(root?.createdAt) ? new Date(root.createdAt + 8 * 3600000).toISOString().slice(11, 16) : '--:--';
    return `「${title}」(${time})`;
  }
  move(event, paneId, expected) {
    // Share open's pane lock, then drain output and status publication before
    // changing destinations. No old batch/UUID can leak into the new topic.
    return this.enqueue(async () => {
      const binding = this.store.forPane(paneId);
      if (!binding || binding.chatId !== event.chatId || (expected &&
        (expected.bindingTopic !== binding.topicId || expected.generation !== binding.generation)))
        throw new Error('终端已变化，请重新 /t ls');
      return this.enqueue(async () => {
        await this.verify(binding);
        if (this.store.binding(binding.chatId, binding.topicId).outputBatch) {
          await this.flush(binding);
          if (this.store.binding(binding.chatId, binding.topicId).outputBatch) throw new Error('Output delivery pending');
        }
        return this.enqueue(async () => {
          // A turn may have an uncertain status publication without an output batch.
          if (this.store.binding(binding.chatId, binding.topicId).pendingCard) {
            await this.publishCard(binding);
            if (this.store.binding(binding.chatId, binding.topicId).pendingCard) throw new Error('Card delivery pending');
          }
          const panes = await this.backend.list();
          const pane = panes.find(p => p.pane_id === paneId && p.terminal_id === binding.identity.terminalId);
          if (!pane) throw new Error('终端已变化，请重新 /t ls');
          const root = await this.newRoot(pane, undefined, binding), text = root.metadata.text;
          await this.verify(binding);
          const topicId = await this.feishu.send(event.chatId, root.card);
          await this.rememberCard(topicId, root.card, 'root');
          await this.verify(binding);
          const moved = await this.store.transaction(data => {
            const current = data.bindings.find(b => b.chatId === binding.chatId && b.topicId === binding.topicId);
            if (!this.sameGeneration(binding, current) || current.frozen) throw new Error('终端已变化，请重新 /t ls');
            Object.assign(current, { topicId, generation: randomUUID(), nonce: randomUUID(), cardId: null,
              topicNavigation: null, childrenCard: null,
              cardCreatedAt: null, cardTurnId: null, cardSignature: null, pendingCard: null,
              welcomePending: true, firstTipTurnId: null, tipTurnId: null, tipText: null,
              lastTipAt: null, tipIndex: 0, backgroundTailCache: null,
              cardMenu: null, cardMenuScreenHash: null, menuConfirm: null, menuPage: 0,
              menuCardId: null, menuNonce: null, pendingMenuCard: null, menuSelected: null, menuSignature: null,
              retiredCardId: undefined, retiredCardKind: undefined, retiredCardAt: undefined, retiredCardAttempts: undefined, outputBatch: null,
              ...root.session, topicRoot: root.metadata });
            for (const child of data.bindings) if (child.chatId === binding.chatId && child.tree?.parentTopicId === binding.topicId)
              Object.assign(child.tree, { parentTopicId: topicId, parentTerminalId: current.identity.terminalId });
            for (const intent of data.childTopics ?? []) if (intent.chatId === binding.chatId && intent.parentTopicId === binding.topicId) {
              intent.parentTopicId = topicId; intent.tree.parentTopicId = topicId;
            }
            for (const pointer of data.topicPointers ?? []) {
              if (pointer.chatId === binding.chatId && pointer.topicId === binding.topicId)
                Object.assign(pointer, { topicId, title: text });
            }
            return structuredClone(current);
          });
          const state = this.state(binding);
          this.runtime.delete(binding.topicId);
          this.runtime.set(topicId, { ...state, verified: false, lastCard: -Infinity, cardRetryAt: 0,
            retireRetryAt: 0, cardPending: true, dirty: true });
          await this.verify(moved); this.resubscribe();
          try { await this.refresh(moved, true); }
          finally {
            await this.feishu.reply(binding.topicId, `已移到新话题「${text}」`).catch(() => {});
          }
          return topicId;
        }, `card:${binding.topicId}`);
      }, `output:${binding.topicId}`);
    }, `open:${paneId}`);
  }
  async recoverOpen(event, binding, expectedTerminalId) {
    const label = await this.resumeTopic(binding, expectedTerminalId);
    if (event.kind === 'message' && event.isReply && event.topicId !== binding.topicId)
      await this.feishu.reply(event.topicId, `该终端已绑定在话题「${label}」，已为你置顶该话题`);
    return binding.topicId;
  }
  async resumeTopic(binding, expectedTerminalId) {
    return this.enqueue(async () => {
      await this.verify(binding);
      if (expectedTerminalId && binding.identity.terminalId !== expectedTerminalId) throw new Error('终端已变化，请重新 /t ls');
      // Reconcile an older pending publication before preparing another version.
      if (this.store.binding(binding.chatId, binding.topicId).pendingCard) {
        await this.publishCard(binding, true);
        if (this.store.binding(binding.chatId, binding.topicId).pendingCard) throw new Error('Card delivery pending');
      }
      await this.retireCard(binding);
      if (this.store.binding(binding.chatId, binding.topicId).retiredCardId) throw new Error('Previous card retirement pending');
      await this.refresh(binding, true, false, true);
      let current = this.store.binding(binding.chatId, binding.topicId);
      if (this.state(binding).menu?.kind) {
        await this.publishCard(current, true);
        return this.state(binding).menu.title;
      }
      if (this.state(binding).transcriptSource && !current.turn) {
        const source = this.state(binding).transcriptSource;
        const turn = freshTurn(source, this.agentName(source.key), this.state(binding).status);
        if (['idle', 'done'].includes(this.state(binding).status)) { turn.settled = true; turn.status = 'idle'; }
        await this.updateGeneration(binding, { turn });
        current = this.store.binding(binding.chatId, binding.topicId);
      }
      const pending = await this.prepareCard(current, true);
      if (!await this.updateGeneration(current, { pendingCard: pending, ...pending.tipPatch })) throw new Error('Binding changed');
      await this.publishCard(current, true);
      if (this.store.binding(current.chatId, current.topicId)?.nonce !== pending.nonce) throw new Error('Card publication incomplete');
      return pending.card.header.title.content;
    }, `card:${binding.topicId}`);
  }
  // Codex's TUI on Windows can take the Enter that follows a paste as part of
  // the paste burst and leave the message in the composer. When the composer
  // (the last `›` line, followed only by footer lines) still holds this text a
  // moment after the send, press Enter again — at most twice. Never throws.
  async confirmSubmit(binding, text) {
    const wait = this.config?.submitCheckMs ?? 1500;
    const prefix = normalizeInput(text).slice(0, 24);
    const footers = CLI_TABLE.find(row => row.cli === 'codex')?.footerPatterns ?? [];
    // Returns whether an extra Enter was pressed.
    let retried = false;
    if (!prefix) return retried;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      let screen;
      try { ({ read: screen } = await this.backend.read(binding.paneId, { source: 'visible' })); } catch { return retried; }
      const lines = clean(screen?.text ?? '').split('\n');
      let index = -1;
      for (let i = lines.length - 1; i >= 0; i--) if (/^\s*›/.test(lines[i])) { index = i; break; }
      if (index < 0) return retried;
      const tail = lines.slice(index + 1).filter(line => line.trim());
      if (!tail.every(line => footers.some(pattern => pattern.test(line)))) return retried;
      if (!normalizeInput(lines[index].replace(/^\s*›\s*/, '')).startsWith(prefix)) return retried;
      try { await this.backend.sendKeys(binding.paneId, ['enter']); } catch { return retried; }
      retried = true;
      this.onError('codex_submit_retry');
    }
    return retried;
  }
  async input(binding, text, staged = false, firstInput = false, claim = null, onBlocked = null) {
    this.reap.input(binding.topicId);
    await this.verify(binding);
    if (this.store.binding(binding.chatId, binding.topicId).needs_check && !staged) throw Object.assign(new Error('Inspect input'), { code: 'needs_check' });
    const state = this.state(binding);
    await this.initializeTranscript(binding);
    // Establish the transcript baseline BEFORE input, including for /t open.
    if (!state.initialized) {
      const { read } = await this.readVerified(binding, () => this.backend.read(binding.paneId,
        state.transcriptSource ? { source: 'visible' } : {}));
      if (binding.lastTranscript === undefined) {
        state.previous = clean(read.text); state.current = state.previous;
        await this.store.update(binding.chatId, binding.topicId, { lastTranscript: state.previous });
      }
      state.initialized = true;
    }
    if (!state.transcriptSource) {
      const { read } = await this.readVerified(binding, () => this.backend.read(binding.paneId));
      state.previous = clean(read.text); state.current = state.previous; state.cardPending = true;
      await this.updateGeneration(binding, { lastTranscript: state.previous, screenCardFresh: true, screenInteraction: randomUUID() });
    }
    const { read: inputScreen } = await this.readVerified(binding, () => this.backend.read(binding.paneId, { source: 'visible' }));
    const inputInteraction = randomUUID();
    const current = this.store.binding(binding.chatId, binding.topicId);
    await this.updateGeneration(binding, { lastInputAt: this.now(), inputScreen: stripChrome(inputScreen.text).split('\n').filter(line => line.trim()).join('\n'),
      inputInteraction, inputTranscriptSeen: false, menuSelected: null,
      ...((firstInput && current?.cardId || binding.firstWakeCardId && binding.firstWakeCardId === binding.cardId) ?
        { cardInteraction: inputInteraction, screenCardFresh: false, firstWakeCardId: null } : {}) });
    const agent = (await this.backend.list()).find(p => p.pane_id === binding.paneId);
    this.status(state, agent ? this.backend.status(agent, state.visible) : 'unknown', agent?.agent ?? null);
    await this.updateGeneration(binding, { menuTurnContinuation: false });
    // A rating survey takes the next keystroke as its answer, so a text message
    // has to dismiss it first: the text belongs to the agent, not to the survey.
    const survey = detectMenu(inputScreen.text, { cli: agent?.agent ?? binding.cli });
    if (survey.dismissKey) await this.writeInput(binding, 'keys', { keys: [survey.dismissKey] });
    const inputId = await this.rememberInput(binding, text);
    if (this.streamTurns.available() && state.transcriptSource && (agent?.agent ?? binding.cli) === 'claude') {
      state.streamScreen = { inputId, prefix: normalizeInput(text).slice(0, 64), startedAt: this.now(),
        beforeCount: screenPromptCount(inputScreen.text, normalizeInput(text).slice(0, 64)), text: '' };
    }
    this.traceInput(binding.topicId, inputId);
    if (claim) await claim();
    else await this.store.update(binding.chatId, binding.topicId, { needs_check: true });
    try {
      await this.backend.sendText(binding.paneId, text, { submit: true, beforeSubmit: () => this.verify(binding) });
      this.tracePhase(inputId, 'input_written');
      if ((agent?.agent ?? binding.cli) === 'codex') await this.confirmSubmit(binding, text);
      await this.updateGeneration(binding, { needs_check: false });
      if (this.streamTurns.available() && state.transcriptSource && ['claude', 'codex', 'pi'].includes(agent?.agent ?? binding.cli) && !state.menu?.kind) {
        try {
          await this.updateGeneration(binding, { streamInputId: inputId });
          await this.enqueue(() => this.streamTurns.start(binding, inputId, this.agentName(agent?.agent ?? binding.cli)), `card:${binding.topicId}`);
        } catch { this.onError('stream_card_start_failed'); }
      }
    } catch (error) {
      if (['connection_error', 'connection_closed', 'timeout'].includes(error.code)) error.inputId = inputId;
      if (!['agent_blocked', 'blocked'].includes(error.code)) throw error;
      this.traceRetry(binding.topicId, inputId);
      if (onBlocked) await onBlocked(inputId);
      else await this.store.transaction(data => {
        const b = data.bindings.find(b => b.chatId === binding.chatId && b.topicId === binding.topicId);
        if (!this.sameGeneration(binding, b)) return;
        b.needs_check = false;
        b.sentInputs = (b.sentInputs ?? []).filter(item => item.id !== inputId);
      });
      this.status(state, 'blocked', agent?.agent); state.dirty = true;
      await this.refresh(binding, true, true); return false;
    }
    state.dirty = true;
    return true;
  }
  async button(event, binding) {
    if (event.key?.startsWith('tree:')) { await this.tree.navigate(event, binding); return; }
    if (/^picker:(?:open|move|close|unbind|kill|cancel):\d+$/.test(event.key ?? '')) { await this.picker.button(event); return; }
    if (/^engine:[a-z][a-z0-9-]*$/.test(event.key ?? '')) { await this.engineButton(event); return; }
    // A card callback may only carry a key the card really offers: the generic
    // allowlist stays shut on a key no menu put on screen, while a menu's own
    // option keys (a survey's "0: Dismiss" included) stay tappable.
    const offered = MENU_KEY.test(event.key ?? '') ||
      binding?.cardMenu?.kind === 'numbered' &&
      binding.cardMenu.items.some((item, i) => (item.key ?? String(i + 1)) === event.key);
    if (event.key !== 'refresh' && !validKeys([event.key]) && !offered) {

      await this.feishu.reply(event.topicId || event.messageId, '该按钮已停用'); return;
    }
    const isMenu = Boolean(binding?.menuCardId && event.messageId === binding.menuCardId);
    if (binding?.menuCardId && !isMenu && event.key !== 'refresh') {
      await this.staleCard(binding, event); return;
    }
    if (isMenu) binding = { ...binding, cardId: binding.menuCardId, nonce: binding.menuNonce, cardCreatedAt: binding.menuCreatedAt };
    else if (binding) binding = { ...binding, cardMenu: null };
    const menuAction = MENU_KEY.test(event.key ?? '');
    if (!binding || !binding.cardId || event.messageId !== binding.cardId || event.nonce !== binding.nonce ||
      (event.key !== 'refresh' && !validKeys([event.key]) && !(menuAction ||
        binding?.cardMenu?.kind === 'numbered' &&
        binding.cardMenu.items.some((item, i) => (item.key ?? String(i + 1)) === event.key)))) {
      if (binding) { await this.staleCard(binding, event); return; }
      await this.feishu.reply(event.topicId || event.messageId, '这张卡片已失效或属于其他话题，请发送 /t screen 获取当前卡片。'); return;
    }
    const state = this.state(binding);
    try { await this.verify(binding); }
    catch (error) {
      if (error.code !== 'binding_dormant') {
        await this.feishu.reply(event.topicId, '终端已变化，请重新 /t ls'); return;
      }
    }
    const current = this.store.binding(binding.chatId, binding.topicId);
    if (current?.dormant || current?.wakePending) {
      if (menuAction && current.wakeCardId === event.messageId) return;
      if (!await this.store.consumeCard(binding.chatId, binding.topicId, event.messageId, event.nonce, isMenu)) return;
      await this.wake.button(current, event); return;
    }
    if (menuAction && binding.cardMenu?.kind !== 'list') {
      await this.staleCard(binding, event); return;
    }
    if (binding.cardMenu?.kind === 'numbered' && !['esc', 'refresh',
      ...binding.cardMenu.items.map((item, i) => item.key ?? String(i + 1))].includes(event.key)) {
      await this.staleCard(binding, event); return;
    }
    if (binding.cardMenu?.kind === 'list' && !menuControls(binding.cardMenu, {
      page: binding.menuPage, confirm: binding.menuConfirm, pageSize: binding.menuPageSize,
    }).some(([, key]) => key === event.key)) {
      await this.staleCard(binding, event); return;
    }
    // Consume the nonce durably before sending any key. A replay under a new
    // event_id cannot execute the same card action again, including on restart.
    if (!await this.store.consumeCard(binding.chatId, binding.topicId, event.messageId, event.nonce, isMenu)) {
      await this.feishu.reply(binding.topicId, '这张卡片已操作过，请发送 /t screen 获取当前卡片。'); return;
    }
    await this.log(event, binding, event.key === 'refresh' ? 'refresh' : 'button_key', event.key);
    if (event.key !== 'refresh') {
      if (binding.cardMenu?.kind) {
        if (await this.menuButton(event, binding) === false) { state.dirty = true; return; }
      } else {
        const { read } = await this.readVerified(binding, () => this.backend.read(binding.paneId, { source: 'visible' }));
        const panes = await this.backend.backend(binding.paneId).list(), pane = panes.find(p => p.pane_id === binding.paneId);
        if (!pane || this.backend.status(pane, read.text) !== 'blocked' || (await this.liveMenu(binding, read.text)).kind ||
            ((binding.cardScreenHash ?? null) !== this.approvalHash(read.text))) {
          await this.changedCard(binding, event); return;
        }
        const fresh = await this.readVerified(binding, () => this.backend.read(binding.paneId, { source: 'visible' }));
        if ((await this.liveMenu(binding, fresh.read.text)).kind || this.approvalHash(fresh.read.text) !== this.approvalHash(read.text)) {
          await this.changedCard(binding, event); return;
        }
        await this.writeInput(binding, 'keys', { keys: ['y', 'n'].includes(event.key) && !lookupCli(pane) ? [event.key, 'enter'] : [event.key] });
      }
    }
    state.dirty = true; await this.refresh(this.store.binding(binding.chatId, binding.topicId), true);
  }
  async menuButton(event, binding) {
    const { read } = await this.readVerified(binding, () => this.backend.read(binding.paneId, { source: 'visible' }));
    const menu = await this.liveMenu(binding, read.text);
    if (!sameMenuChoices(binding.cardMenu, menu) || (event.key.startsWith('menu:confirm:') && !sameMenu(binding.cardMenu, menu)) ||
        (binding.cardMenuScreenHash ?? null) !== menuScreenHash(menu, read.text)) {
      await this.changedCard(binding, event); return;
    }
    if (event.key === 'menu:more' || event.key === 'menu:back') {
      await this.updateGeneration(binding, { menuConfirm: null,
        menuPage: event.key === 'menu:more' ? ((binding.menuPage ?? 0) + 1) % Math.ceil(menu.items.length / (binding.menuPageSize ?? menuPageSize(menu))) : binding.menuPage ?? 0 });
      return;
    }
    const selection = /^menu:(select|confirm):(\d+)$/.exec(event.key);
    // Claude's own "Type something."/"Chat about this" rows: move the cursor
    // there but never record it as this question's answer.
    const controlPick = /^menu:(other|discuss):(\d+)$/.exec(event.key);
    if (controlPick) {
      const index = Number(controlPick[2]), delta = index - menu.cursorIndex;
      const checked = await this.readVerified(binding, () => this.backend.read(binding.paneId, { source: 'visible' }));
      if (!sameMenu(menu, await this.liveMenu(binding, checked.read.text)) ||
          menuScreenHash(menu, read.text) !== menuScreenHash(menu, checked.read.text)) { await this.changedCard(binding, event); return; }
      await this.writeInput(binding, 'keys', { keys: [...Array(Math.abs(delta)).fill(delta > 0 ? 'down' : 'up'), 'enter'] });
      this.state(binding).dirty = true;
      await this.refresh(this.store.binding(binding.chatId, binding.topicId), true);
      await this.feishu.reply(binding.topicId, controlPick[1] === 'other'
        ? '请直接发一条文字作为这道题的答案。' : '已切到“先讨论”，接下来发的文字会作为讨论内容。').catch(() => {});
      return;
    }
    const fallbackSelection = menu.kind === 'list' && !menu.items.length && (event.key === 'enter' || selection);
    let keys = [event.key];
    if (selection || fallbackSelection) {
      const index = selection ? Number(selection[2]) : 0;
      const panes = await this.backend.list();
      const warnings = resumeWarnings(menu, panes, binding.paneId, read.text)[index];
      if (warnings?.length && (selection?.[1] !== 'confirm' || binding.menuConfirm?.index !== index ||
          !sameMenu(binding.menuConfirm?.menu, menu) || JSON.stringify(binding.menuConfirm?.warnings) !== JSON.stringify(warnings))) {
        await this.updateGeneration(binding, { menuConfirm: { menu, index, warnings } }); return;
      }
      const delta = index - menu.cursorIndex;
      keys = fallbackSelection ? ['enter'] : [...Array(Math.abs(delta)).fill(delta > 0 ? 'down' : 'up'), 'enter'];
    }
    // Recheck after durable nonce consumption, auditing and duplicate lookup.
    // No movement or Enter is sent for a stale item/cursor/title snapshot.
    const fresh = await this.readVerified(binding, () => this.backend.read(binding.paneId, { source: 'visible' }));
    if (!sameMenu(menu, await this.liveMenu(binding, fresh.read.text)) || menuScreenHash(menu, read.text) !== menuScreenHash(menu, fresh.read.text)) {
      await this.changedCard(binding, event); return;
    }
    const picked = menu.kind === 'numbered' ? menu.items.find((item, i) => (item.key ?? String(i + 1)) === event.key) : null;
    const selected = selection ? menu.items[Number(selection[2])]?.label :
      picked ? `${event.key}. ${picked.label}` :
      event.key === 'enter' ? menu.items[menu.cursorIndex]?.label : null;
    let selectionPatchFailed = false;
    if (selected) {
      const interaction = binding.inputInteraction ?? randomUUID();
      await this.updateGeneration(binding, { menuConfirm: null, menuPage: 0, menuSelected: selected,
        menuTurnContinuation: true, lastInputAt: this.now(), selectedMenu: selectedMenuSignature(menu), selectedMenuAt: this.now(),
        inputInteraction: interaction, cardInteraction: interaction, inputTranscriptSeen: false });
      this.state(binding).menu = detectMenu('');
      const current = this.store.binding(binding.chatId, binding.topicId);
      const prepared = await this.prepareCard(current);
      const card = renderSchema(prepared.card, '2.0');
      card.body.elements.push({ tag: 'markdown', content: `已选择：${selected.replace(/[\\`*_\[\]<>]/g, '\\$&')}` });
      try { await this.enqueue(() => this.patchCard(event.messageId, card, 'menu'), `card:${binding.topicId}`); }
      catch (error) { selectionPatchFailed = true; this.reportFailure('menu_selection_patch_failed', error); }
    } else await this.updateGeneration(binding, { menuConfirm: null, menuPage: 0 });
    try { await this.writeInput(binding, 'keys', { keys }); }
    catch (error) {
      if (selected) {
        const current = this.store.binding(binding.chatId, binding.topicId);
        const prepared = await this.prepareCard(current);
        const card = renderSchema(prepared.card, '2.0');
        card.body.elements.push({ tag: 'markdown', content: '发送失败，请检查终端状态。' }, ...menuElements({ menu, topicId: binding.topicId,
          nonce: current.menuNonce, agent: this.agentName(this.state(binding).agent ?? binding.cli ?? '终端'),
          menuUI: { page: binding.menuPage ?? 0, pageSize: binding.menuPageSize } }));
        await this.patchCard(event.messageId, card, 'menu');
        await this.updateGeneration(binding, { menuSelected: null, menuSignature: null, menuAttemptAt: null });
      }
      throw error;
    }
    if (selectionPatchFailed) return false;
  }
  screenHash(text) { return createHash('sha256').update(clean(text)).digest('hex'); }
  async liveMenu(binding, text) {
    const panes = await this.backend.backend(binding.paneId).list();
    const pane = panes.find(p => p.pane_id === binding.paneId);
    return detectMenu(text, { status: pane ? this.backend.status(pane, text) : 'unknown', cli: pane?.agent ?? binding.cli });
  }
  async staleCard(binding, event) {
    const current = this.store.binding(binding.chatId, binding.topicId);
    if (![current.cardId, current.menuCardId].filter(Boolean).includes(event.messageId)) {
      await this.feishu.reply(event.topicId, '这张卡片已失效或属于其他话题，请发送 /t screen 获取当前卡片。'); return;
    }
    const state = this.state(current);
    state.forceTurnCard = true; state.cardPending = true;
    if (event.messageId === current.menuCardId) {
      // Keep a live duplicate-session confirmation intact on an old-nonce tap.
      state.menuRetryAt = 0;
      await this.updateGeneration(current, { menuSignature: null, menuAttemptAt: null });
    }
    state.cardRetryAt = 0; state.lastCard = -Infinity;
    await this.updateGeneration(current, { cardAttemptAt: null });
    await this.refresh(this.store.binding(current.chatId, current.topicId), true, false, true);
    state.forceCurrentCard = event.messageId;
    try { await this.publishCard(this.store.binding(current.chatId, current.topicId), true); }
    finally { state.forceCurrentCard = null; }
  }
  approvalHash(text) {
    const context = approvalContext(text);
    return context === null ? null : this.screenHash(context);
  }
  async changedCard(binding, event) {
    await this.updateGeneration(binding, { menuConfirm: null, menuPage: 0 });
    await this.refresh(binding, true, false, true);
    let current = this.store.binding(binding.chatId, binding.topicId);
    const state = this.state(current);
    state.menuRetryAt = 0; // This nonce admits one explicit refresh attempt.
    // Reconcile an uncertain version with its fixed payload before publishing
    // today's screen. Never discard a pending UUID or resurrect it afterward.
    if (current.pendingMenuCard) {
      await this.updateGeneration(current, { menuAttemptAt: null });
      await this.publishMenuCard(this.store.binding(current.chatId, current.topicId));
      current = this.store.binding(current.chatId, current.topicId);
    }
    if (event.messageId === current.menuCardId && state.menu?.kind) {
      await this.updateGeneration(current, { menuAttemptAt: null });
      await this.publishMenuCard(this.store.binding(current.chatId, current.topicId));
    } else if (event.messageId === current.cardId && event.messageId === current.menuCardId) {
      await this.publishMenuCard(current);
      await this.publishCard(this.store.binding(current.chatId, current.topicId), true);
    } else {
      await this.verify(current);
      // The screen still asks the user something: the card they are looking at
      // must keep the question and its options, never the bare terminal text.
      const card = state.menu?.kind ? menuCard({ menu: state.menu, topicId: current.topicId, nonce: current.nonce,
        agent: this.agentName(state.agent ?? current.cli ?? '终端'), menuUI: { page: 0, pageSize: menuPageSize(state.menu) } }) :
        outputCard(state.visible, { full: true });
      await this.patchCard(event.messageId, this.sessionCard(card, current),
        event.messageId === current.menuCardId ? 'menu' : current.cardTurnId ? 'turn' : 'status');
      if (event.messageId === current.menuCardId) await this.updateGeneration(current, {
        menuCardId: null, menuNonce: null, cardMenu: null, menuSignature: null, menuPublishedNonce: null,
      });
      current = this.store.binding(current.chatId, current.topicId);
      if (state.menu?.kind) await this.publishMenuCard(current);
    }
    await this.feishu.reply(binding.topicId, '菜单已变化，已更新卡片。');
  }
  async menuReply(binding, event, text) {
    if (!/^(?:\d+|[yn])$/i.test(text)) return false;
    const { read } = await this.readVerified(binding, () => this.backend.read(binding.paneId, { source: 'visible' }));
    const menu = await this.liveMenu(binding, read.text);
    if (!menu.kind) {
      const current = this.store.binding(binding.chatId, binding.topicId);
      if (!current.menuCardId) return false;
      await this.changedCard(current, { ...event, messageId: current.menuCardId }); return true;
    }
    if (!menu.items.length) return false;
    if (/^[yn]$/i.test(text) && !['yes', 'no'].every(label => menu.items.some(item => new RegExp(`^${label}\\b`, 'i').test(item.label)))) return false;
    const index = /^\d+$/.test(text) ? menu.items.findIndex((item, i) => (item.key ?? String(i + 1)) === text) :
      menu.items.findIndex(item => new RegExp(text.toLowerCase() === 'y' ? '^yes\\b' : '^no\\b', 'i').test(item.label));
    if (index < 0 || index >= menu.items.length) return false;
    let current = this.store.binding(binding.chatId, binding.topicId);
    if (!current.menuCardId) {
      await this.refresh(current, true); current = this.store.binding(current.chatId, current.topicId);
      if (!sameMenuChoices(menu, current.cardMenu)) {
        await this.feishu.reply(binding.topicId, '菜单已变化，已更新卡片。'); return true;
      }
    }
    if (menu.kind === 'list' && !current.menuConfirm) {
      const page = Math.floor(index / (current.menuPageSize ?? menuPageSize(menu)));
      if (page !== (current.menuPage ?? 0)) {
        await this.updateGeneration(current, { menuPage: page, menuAttemptAt: null });
        await this.publishMenuCard(this.store.binding(current.chatId, current.topicId));
        current = this.store.binding(current.chatId, current.topicId);
      }
    }
    const key = menu.kind === 'numbered' ? menu.items[index].key ?? String(index + 1) :
      `menu:${current.menuConfirm?.index === index ? 'confirm' : 'select'}:${index}`;
    await this.button({ ...event, kind: 'button', messageId: current.menuCardId, nonce: current.menuNonce, key }, current);
    return true;
  }
  tick({ waitForScan = true } = {}) {
    if (this.tickPending || this.stopped) return Promise.resolve();
    this.deliveryEvents.emit('tick');
    this.tickPending = true;
    this.observeTick = (this.observeTick ?? 0) + 1;
    return (async () => {
      if (this.config.terminalScope === 'local' && this.store.data.scopeDetachNotices?.length && !this.scopeNoticePending &&
          this.now() - (this.lastScopeNotice ?? -Infinity) >= 30000) {
        this.lastScopeNotice = this.now();
        const pending = this.flushScopeNotices().catch(() => this.onError('scope_detach_notice_failed'));
        this.scopeNoticePending = pending;
        pending.then(() => { if (this.scopeNoticePending === pending) this.scopeNoticePending = null; });
      }
      if (this.now() - (this.lastMaintenance ?? -Infinity) >= 60000) {
        await this.store.maintain(this.now()); this.lastMaintenance = this.now();
        const topics = new Set(this.store.list().map(b => b.topicId));
        for (const id of this.runtime.keys()) if (!topics.has(id)) this.runtime.delete(id);
      }
      // Following other sessions may require many backend calls. Keep one
      // scan in flight, but do not hold every topic's output behind it.
      if (!this.sessionScanPending) {
        const scan = this.scanSessions().catch(() => { try { this.onError('session_scan_failed'); } catch {} });
        this.sessionScanPending = scan;
        scan.then(() => { if (this.sessionScanPending === scan) this.sessionScanPending = null; });
      }
      if (waitForScan) await this.sessionScanPending;
      // Tree maintenance can make several remote API calls. Keep one run in
      // flight without delaying live terminal output and approval controls.
      if (!this.treeScanPending) {
        const scan = this.tree.tick().catch(error => this.reportFailure('tree_scan_failed', error));
        this.treeScanPending = scan;
        scan.then(() => { if (this.treeScanPending === scan) this.treeScanPending = null; });
      }
      if (waitForScan) await this.treeScanPending;
    })().then(() => {
      const live = this.store.list().filter(b => !b.frozen && this.state(b).verified);
      if (!live.length) return [];
      const groupOf = this.groupLookup();
      return Promise.all(live.filter(b => groupOf(b.chatId)).map(binding =>
        this.enqueue(async () => {
          if (!this.store.binding(binding.chatId, binding.topicId)) return;
          const state = this.state(binding);
          try {
            const interval = state.streamScreen && this.streamTurns.available() && this.now() - state.streamScreen.startedAt < 120000 &&
              (['working', 'blocked'].includes(state.status) || !binding.inputTranscriptSeen) ? 250 : 1000;
            if (state.dirty || this.now() - state.lastRead >= interval) await this.refresh(binding, false, false, true);
          } catch (error) { this.reportFailure('output_refresh_failed', error); }
          // Approvals should not wait behind a slow transcript publication.
          if (state.menu?.kind) {
            try { await this.refreshCard(binding); } catch (error) { this.reportFailure('card_refresh_failed', error); }
          }
          try { await this.streamTurns.prune(binding); } catch (error) { this.reportFailure('stream_prune_failed', error); }
          try { await this.flush(binding); } catch (error) { this.reportFailure('output_flush_failed', error); }
          try { await this.refreshCard(binding); } catch (error) { this.reportFailure('card_refresh_failed', error); }
        }, `output:${binding.topicId}`)
      ));
    }).then(() => this.reap.tick({ throttleMs: waitForScan ? 0 : 2000 })).finally(() => { this.tickPending = false; });
  }
  async recordCswapSessions(sessions = null) {
    if (!sessions && typeof this.sessionFollow.liveCswapSessions !== 'function') return;
    sessions ??= await this.sessionFollow.liveCswapSessions();
    const newest = new Map();
    for (const item of sessions) {
      const id = item.sessionId;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id) ||
          !Number.isSafeInteger(item.claudeAccount) || item.claudeAccount < 1 || newest.has(id)) continue;
      newest.set(id, item.claudeAccount);
    }
    if (![...newest].some(([id, account]) => this.store.data.claudeAccounts?.[id] !== account)) return;
    await this.store.transaction(data => {
      const accounts = data.claudeAccounts ??= {};
      for (const [id, account] of newest) accounts[id] = account;
    });
  }
  async scanSessions() {
    if (this.now() - (this.lastSessionScan ?? -Infinity) < 1000) return;
    this.lastSessionScan = this.now();
    if (this.config.claudeCswapPath && this.now() - (this.lastCswapAccountScan ?? -Infinity) >= 5000) {
      this.lastCswapAccountScan = this.now();
      try { await this.recordCswapSessions(); } catch { this.onError('cswap_session_scan_failed'); }
    }
    const bindings = this.store.list();
    const groupOf = bindings.length ? this.groupLookup() : () => null;
    for (const b of bindings.filter(b => (b.frozen || b.recoveryPending) && groupOf(b.chatId))) {
      await this.enqueue(() => this.enqueue(() => this.healBinding(b), `output:${b.topicId}`), b.topicId)
        .catch(() => this.onError('binding_recovery_failed'));
    }
    for (const snapshot of bindings.filter(b => groupOf(b.chatId))) {
      // Only enqueue wake.tick when the topic actually has pending wake/queue work;
      // idle dormant/headless topics must not contend for topic locks every second.
      const needsWake = Boolean(
        snapshot.queuedClaim
        || snapshot.wakePending
        || snapshot.queuedInputs?.length
      );
      if (needsWake && (!this.mirror || this.headless)) {
        await this.enqueue(() => this.wake.tick(this.store.binding(snapshot.chatId, snapshot.topicId)), snapshot.topicId)
          .catch(() => this.onError('wake_retry_failed'));
      }
      // Fast-path skip: idle dormant/headless topics in mirror mode need no session follow lock.
      const needsSessionFollow = Boolean(
        !this.mirror
        || (snapshot.sessionHandoff && !snapshot.sessionHandoff.done)
        || (!snapshot.claudeSessionId && snapshot.transcript?.adapter === 'claude')
        || (snapshot.claudeSessionId && !snapshot.frozen && !snapshot.dormant && this.state(snapshot).verified)
        || (['codex', 'pi'].includes(snapshot.cli) && snapshot.sessionSource !== 'verified' && !snapshot.dormant && !snapshot.frozen)
      );
      if (!needsSessionFollow) continue;
      // Input, output and card work all drain before the atomic retarget.
      await this.enqueue(() => this.enqueue(() => this.enqueue(async () => {
        let binding = this.store.binding(snapshot.chatId, snapshot.topicId);
        if (!binding || binding.wakeTarget || binding.wakeAttempt?.phase === 'launching') return;
        if (this.config.sessionFollow === 'warn') return;
        if (binding.sessionHandoff && !binding.sessionHandoff.done) {
          // Mirror mode sends no handoff notice: the topic simply keeps its name.
          if (!this.mirror) await this.finishHandoff(binding);
          return;
        }
        if (!binding.claudeSessionId && binding.transcript?.adapter === 'claude') {
          const sessionId = await this.sessionFollow.sessionIdOf(binding.transcript.cursor?.pid);
          if (sessionId) {
            await this.updateGeneration(binding, { claudeSessionId: sessionId });
            binding = this.store.binding(binding.chatId, binding.topicId);
          }
        }
        if (binding.claudeSessionId && !binding.frozen && this.state(binding).verified) {
          // /clear and /resume can replace the session in the same terminal.
          // Refresh that fact before following a previously stored session ID.
          const term = await this.backend.get(binding.paneId).catch(() => null);
          if (term && Object.entries(binding.identity ?? {}).every(([k, v]) => this.backend.identity(term)[k] === v)) {
            const pid = this.backend.processOf(term) ?? binding.transcript?.cursor?.pid;
            const sessionId = await this.sessionFollow.sessionIdOf(pid);
            const active = sessionId && await this.sessionFollow.process(pid, sessionId);
            if (active && active.terminalId === binding.paneId && sessionId !== binding.claudeSessionId) {
              await this.updateGeneration(binding, { claudeSessionId: sessionId, sessionId, sessionHandoff: null });
              binding = this.store.binding(binding.chatId, binding.topicId);
            }
          }
        }
        if (['codex', 'pi'].includes(binding.cli) && binding.sessionSource !== 'verified' && !binding.dormant && !binding.frozen) {
          const term = await this.backend.get(binding.paneId).catch(() => null);
          if (term && this.identitiesMatch(binding, term)) {
            const facts = await this.sessionFollow.describe(term);
            if (facts.sessionVerified && facts.sessionId === binding.sessionId) {
              await this.updateGeneration(binding, { sessionSource: 'verified', sessionVerified: true });
              binding = this.store.binding(binding.chatId, binding.topicId);
            }
          }
        }
        // Following a session into another pane (and the notice it posts) is
        // exactly the noise the mirror contract removes.
        if (this.mirror) return;
        const followedSession = binding.sessionId ?? binding.claudeSessionId;
        if (!followedSession || (['codex', 'pi'].includes(binding.cli) && binding.sessionSource !== 'verified')) return;
        const candidates = await this.sessionFollow.candidates(followedSession);
        if (!candidates.length) return;
        if ((binding.cli === 'claude' || binding.claudeSessionId || candidates.some(candidate => candidate.cli === 'claude')) && candidates.length > 1) {
          await this.wake.warnDuplicate(binding, candidates); return;
        }
        const winner = candidates[0], terminals = await this.backend.list();
        const terminal = this.sessionFollow.terminal(winner, terminals, this.backend);
        if (!terminal) return; // Bare ssh: ft24 warning only, no termination.
        if (binding.sessionHandoff?.done && binding.sessionHandoff.winner.pid === winner.pid &&
            binding.sessionHandoff.winner.start === winner.start && terminal.pane_id === binding.paneId) return;
        if (terminal.pane_id === binding.paneId && candidates.length === 1) return;
        if (this.store.forPane(terminal.pane_id)?.topicId && this.store.forPane(terminal.pane_id).topicId !== binding.topicId) {
          const key = JSON.stringify([binding.chatId, binding.topicId, followedSession]);
          if (!this.followBoundWarnings.has(key)) { this.followBoundWarnings.add(key); this.onError('session_follow_target_bound'); }
          return;
        }
        const identity = await this.identity(terminal.pane_id, true);
        const live = await this.sessionFollow.process(winner.pid, winner.sessionId);
        if (!live || live.start !== winner.start || live.terminalId !== winner.terminalId ||
          (winner.hcIdentity && live.hcIdentity?.terminalId !== winner.hcIdentity.terminalId)) return;
        const generation = randomUUID();
        const moved = await this.store.transaction(data => {
          const current = data.bindings.find(b => b.chatId === binding.chatId && b.topicId === binding.topicId);
          if (!this.sameGeneration(binding, current) || data.bindings.some(b => b !== current && b.paneId === terminal.pane_id)) return null;
          Object.assign(current, { paneId: terminal.pane_id, identity, generation, allowDesktop: true, frozen: false, dormant: false,
            wakePending: false, wakeTarget: null, wakeAttempt: null,
            nonce: randomUUID(), menuNonce: randomUUID(), cardMenu: null, menuConfirm: null, menuPage: 0,
            pendingMenuCard: null, menuSignature: null,
            sessionHandoff: { winner, older: candidates.slice(1).map(p => ({ process: p })),
              label: `${terminal.backendLabel ?? ''} ${terminal.pane_id}`, uuid: randomUUID(), createdAt: this.now(), done: false } });
          if (current.outputBatch) current.outputBatch.generation = generation;
          // Keep uncertain delivery's UUID/payload. Its old nonce must never
          // become actionable again when the publication is reconciled.
          if (current.pendingCard) current.pendingCard.staleNonce = true;
          return structuredClone(current);
        });
        if (!moved) return;
        // Keep transcript cursor/turn/card IDs, invalidate every old callback.
        const state = this.state(binding);
        Object.assign(state, { verified: false, dirty: true, initialized: false, lastRead: -Infinity,
          forceTurnCard: true, cardPending: true, menu: null, transcriptSource: null });
        await this.audit({ ...auditRecord({ topicId: binding.topicId, paneId: moved.paneId, action: 'session_retarget' }),
          old_pane: binding.paneId, winner_pid: winner.pid, older_pids: candidates.slice(1).map(p => p.pid) });
        await this.verify(moved); this.resubscribe();
        await this.finishHandoff(moved);
      }, `card:${snapshot.topicId}`), `output:${snapshot.topicId}`), snapshot.topicId).catch(() => this.onError('session_follow_failed'));
    }
    let recovered = false;
    const unverified = this.store.list().filter(b => !b.frozen && !this.state(b).verified);
    for (const b of unverified.filter(b => groupOf(b.chatId))) {
      await this.verify(b).catch(() => {});
      recovered ||= this.state(b).verified;
    }
    if (recovered) this.resubscribe();
  }
  async finishHandoff(binding) {
    let handoff = this.store.binding(binding.chatId, binding.topicId)?.sessionHandoff;
    if (!handoff || handoff.done) return;
    await this.verify(binding);
    for (let i = 0; i < handoff.older.length; i++) {
      if (handoff.older[i].outcome) continue;
      // A persisted handoff from an older release must not terminate Claude.
      if (!['codex', 'pi'].includes(binding.cli) || binding.claudeSessionId || handoff.winner?.cli === 'claude') { handoff.older[i].outcome = 'preserved'; continue; }
      // A crash after this claim cannot resend a signal on restart.
      handoff.older[i].outcome = 'unverified';
      if (!await this.updateGeneration(binding, { sessionHandoff: handoff })) return;
      const result = await this.sessionFollow.terminate(handoff.older[i].process, handoff.winner,
        async record => {
          await this.audit({ ...auditRecord({ topicId: binding.topicId, paneId: binding.paneId, action: record.action }), ...record });
          if (record.action === 'session_terminate_intent') await this.verify(binding);
        },
        () => this.sameGeneration(binding, this.store.binding(binding.chatId, binding.topicId)));
      handoff.older[i].outcome = result.outcome;
      if (!await this.updateGeneration(binding, { sessionHandoff: handoff })) return;
    }
    const remaining = handoff.older.filter(p => p.outcome !== 'ended').map(p => p.process.pid);
    const text = `会话已转到 ${handoff.label}，` + (remaining.length ? `旧进程仍需检查（PID ${remaining.join('、')}），未强制结束` : '旧进程已结束');
    if (this.now() - handoff.createdAt < 55 * 60 * 1000) {
      await this.feishu.reply(binding.topicId, { schema: '2.0', body: { elements: [
        { tag: 'markdown', content: `<font color="grey">${text}</font>` },
      ] } }, 'interactive', handoff.uuid);
    }
    handoff.done = true;
    await this.updateGeneration(binding, { sessionHandoff: handoff });
  }
  async refresh(binding, force = false, forceBlocked = false, deferCard = false) {
    const state = this.state(binding), now = this.now();
    const [{ read: visible }, panes] = await this.readVerified(binding, () => Promise.all([
      this.backend.read(binding.paneId, { source: 'visible' }), this.backend.backend(binding.paneId).list(),
    ]));
    const agent = panes.find(p => p.pane_id === binding.paneId);
    this.status(state, forceBlocked ? 'blocked' : agent ? this.backend.status(agent, visible.text) : 'unknown', agent?.agent ?? null);
    state.lastRead = now; state.dirty = false;
    const pane = panes.find(p => p.pane_id === binding.paneId && p.terminal_id === binding.identity.terminalId);
    if (!pane) throw Object.assign(new Error('Binding unverified'), { code: 'binding_unverified' });
    const previousMenu = state.menu;
    let urgentMenu = detectMenu(visible.text, { status: state.status, cli: agent?.agent ?? binding.cli });
    if (binding.menuSelected && selectedMenuSignature(urgentMenu) === binding.selectedMenu && now - binding.selectedMenuAt < 5000)
      urgentMenu = detectMenu('');
    if (urgentMenu.kind && (!binding.menuCardId || !sameMenuChoices(previousMenu, urgentMenu))) {
      state.menu = urgentMenu; state.visible = visible.text; state.forceTurnCard = true; state.cardPending = true;
      try { await this.refreshCard(binding); }
      catch (error) { this.reportFailure('card_refresh_failed', error); }
      finally { if (!state.dirty) state.menu = previousMenu; }
      // If a desktop choice changed during publication, do not process the
      // older screen snapshot again; the next poll will read the new screen.
      if (state.dirty) return;
    }
    await this.syncTopicTitle(binding, pane);
    await this.initializeTranscript(binding, { ...pane, agent: agent?.agent ?? pane.agent });
    const recent = state.transcriptSource ? visible : (await this.readVerified(binding, () => this.backend.read(binding.paneId))).read;
    Object.assign(state, { ioOutage: false, outageSince: null, outageNotified: false, verifyAttempts: 0, verifyRetryAt: 0 });
    if (!state.initialized) {
      if (binding.lastTranscript === undefined) state.previous = clean(recent.text);
      state.initialized = true;
    }
    const content = clean(recent.text);
    if (content !== state.current) { state.current = content; state.lastChange = now; state.pending = true; }
    let menu = detectMenu(visible.text, { status: state.status, cli: agent?.agent ?? binding.cli });
    if (!menu.kind && (binding.selectedMenu != null || binding.selectedMenuAt != null)) {
      if (!await this.updateGeneration(binding, { selectedMenu: null, selectedMenuAt: null })) return;
    }
    if (binding.menuSelected && selectedMenuSignature(menu) === binding.selectedMenu && now - binding.selectedMenuAt < 5000) menu = detectMenu('');
    const warnings = resumeWarnings(menu, panes, binding.paneId, visible.text);
    if (!menu.kind && state.menu?.kind) {
      // A vanished menu must not leave output behind its publication backoff.
      state.menuRetryAt = 0; state.menuFailures = 0; state.cardRetryAt = 0;
      await this.updateGeneration(binding, { menuAttemptAt: null });
    }
    const menuSignature = JSON.stringify({ menu, warnings, screenHash: menuScreenHash(menu, visible.text) });
    if ((binding.menuConfirm || binding.menuPage) && (!sameMenu(binding.cardMenu, menu) ||
        (binding.cardMenuScreenHash ?? null) !== menuScreenHash(menu, visible.text)))
      await this.updateGeneration(binding, { menuConfirm: null, menuPage: 0 });
    const screen = state.transcriptSource ? visible.text :
      screenBody(binding, pane, content, visible.text) || stripChrome(visible.text).split('\n').filter(line => line.trim()).slice(-10).join('\n');
    const signature = createHash('sha256').update(screen + '\0' + state.status + '\0' + this.label(pane) + '\0' + menuSignature).digest('hex');
    state.cardPending = state.cardPending || force || signature !== state.signature || state.blockedNotice;
    if (state.transcriptSource && ((state.status === 'blocked' && state.visible !== visible.text) ||
        ((menu.kind || state.menu?.kind) && menuSignature !== state.menuSignature))) state.forceTurnCard = true;
    state.menu = menu; state.menuSignature = menuSignature;
    state.visible = visible.text; state.nextSignature = signature;
    const screenStream = state.streamScreen, latest = this.store.binding(binding.chatId, binding.topicId);
    if (screenStream && this.streamTurns.available() && !menu.kind && ['working', 'blocked'].includes(state.status) &&
        latest?.streamInputId === screenStream.inputId && !(latest.turn?.inputId === screenStream.inputId && latest.turn.streamText)) {
      // Screen is a preview of the part the transcript has not committed yet.
      // When the strict extractor cannot find its anchor (long tool output
      // scrolls it away), fall back to the live tail of the screen so the card
      // keeps moving instead of freezing at the last transcript block.
      const strict = claudeScreenOutput(visible.text, screenStream.prefix, screenStream.beforeCount);
      const tail = strict ?? this.screenPreviewTail(binding, visible.text);
      if (tail && (strict ? tail.startsWith(screenStream.text) : true) && tail !== screenStream.text &&
          (strict || Array.from(tail).length > Array.from(screenStream.text).length)) {
        if (!screenStream.text) this.tracePhase(screenStream.inputId, 'first_screen_output');
        await this.enqueue(() => this.streamTurns.preview(binding, screenStream.inputId, tail, this.agentName('claude')), `card:${binding.topicId}`);
        screenStream.text = tail;
      }
    }
    if (state.transcriptSource && force) state.forceTurnCard = true;
    if (!deferCard) await this.refreshCard(binding);
  }
  // The uncommitted tail: the last lines the CLI is still writing. Tool output
  // and the prompt echo are stripped so only readable text is previewed.
  screenPreviewTail(binding, text) {
    const lines = stripChrome(String(text ?? '')).split('\n')
      .map(line => line.replace(/^\s*[●⏺]\s?/, '').trimEnd())
      .filter(line => line.trim() && !/^[❯›]/.test(line.trim()));
    if (!lines.length) return null;
    const tail = lines.slice(-24).join('\n');
    return Array.from(tail).length >= 80 ? tail : null;
  }
  refreshCard(binding) {
    return this.enqueue(() => this.publishCard(binding), `card:${binding.topicId}`);
  }
  turnMode(binding) {
    return Boolean(this.state(binding).transcriptSource || binding.pendingCard?.turnId ||
      binding.outputBatch?.chunks[binding.outputBatch.next]?.turn);
  }
  inputCard(binding) {
    return Boolean(binding.inputInteraction && binding.cardInteraction === binding.inputInteraction && binding.cardId);
  }
  screenFallback(binding) {
    const state = this.state(binding);
    return Boolean(this.turnMode(binding) && binding.inputInteraction && !binding.inputTranscriptSeen &&
      (this.now() - binding.lastInputAt >= 3000 || (state.forceCurrentCard && binding.menuSelected)) && !state.menu?.kind && typeof state.visible === 'string' &&
      (this.inputCard(binding) || stripChrome(state.visible).split('\n').filter(line => line.trim()).join('\n') !== binding.inputScreen));
  }
  interactionCard(binding, pane, nonce, resume, tip = '') {
    const state = this.state(binding);
    const streamView = this.streamTurns.current(binding)?.streamTurns ?? {};
    const liveStream = binding.streamInputId && streamView[binding.streamInputId];
    if (state.menu?.kind && liveStream?.parts?.length) {
      const part = liveStream.parts.at(-1), matched = binding.turn?.inputId === binding.streamInputId;
      const turn = { ...(matched ? binding.turn : {}), agent: this.agentName(state.agent ?? binding.cli),
        adapter: state.agent ?? binding.cli, status: 'blocked', settled: false, text: part.text ?? '', truncated: false };
      return this.sessionCard(turnCard({ turn, raw: true, topicId: binding.topicId, nonce, screen: '', suppressMenu: true, tip }), binding);
    }
    if (this.turnMode(binding) && binding.turn && !this.screenFallback(binding) && !(state.menu?.kind && !binding.inputTranscriptSeen && binding.inputInteraction)) {
      const streamed = binding.streamActiveKey && streamView[binding.streamActiveKey]?.turnId === binding.turn.id;
      const turn = streamed ? { ...binding.turn, text: binding.streamLastText ?? '', truncated: false } : binding.turn;
      return this.sessionCard(turnCard({ turn, raw: Boolean(streamed), tip, topicId: binding.topicId, nonce, screen: state.menu?.kind ? '' : state.visible,
        suppressMenu: true, ...(resume ? { note: '📍 已从终端列表恢复' } : {}) }), binding);
    }
    if (this.screenFallback(binding)) {
      const row = lookupCli(pane), lines = stripChrome(state.visible).split('\n').filter(line => line.trim() && !(row?.footerPatterns ?? []).some(pattern => pattern.test(line)));
      const counts = new Map();
      for (const line of (binding.inputScreen ?? '').split('\n')) counts.set(line, (counts.get(line) ?? 0) + 1);
      const diff = lines.filter(line => { const n = counts.get(line) ?? 0; if (!n) return true; counts.set(line, n - 1); return false; });
      const card = renderSchema(this.sessionCard(turnCard({ turn: { agent: ({ claude: 'Claude', codex: 'Codex', pi: 'Pi' }[state.agent] ?? 'Claude'), status: state.status, ...binding.turn, text: (diff.length ? diff : lines).join('\n') }, topicId: binding.topicId, nonce, screen: state.visible, suppressMenu: true, tip, ...(resume ? { note: '📍 已从终端列表恢复' } : {}) }), binding), '2.0');
      if (binding.menuSelected && !binding.inputTranscriptSeen) card.body.elements.unshift({ tag: 'markdown', content: `已选择：${binding.menuSelected.replace(/[\\`*_\[\]<>]/g, '\\$&')}` });
      return card;
    }
    const output = screenBody(binding, pane, state.current, state.menu?.kind ? state.current : state.visible, state.menu?.kind ? 3000 : 20000);
    const card = renderSchema(this.sessionCard(screenCard({ paneId: binding.paneId, label: this.label(pane), topicId: binding.topicId, nonce,
      agent: state.agent, status: state.status, text: state.menu?.kind ? '' : state.visible, output, suppressMenu: true,
      ...(resume ? { note: '📍 已从终端列表恢复' } : {}) }), binding), '2.0');
    if (binding.menuSelected && !binding.inputTranscriptSeen && !state.menu?.kind)
      card.body.elements.unshift({ tag: 'markdown', content: `已选择：${binding.menuSelected.replace(/[\\`*_\[\]<>]/g, '\\$&')}` });
    if (state.systemStatusRequested && !card.body.elements.some(element => element.behaviors?.some(behavior => behavior.value?.key === 'refresh')))
      card.body.elements.push({ tag: 'button', width: 'fill', text: { tag: 'plain_text', content: '刷新' },
        type: 'default', behaviors: [{ type: 'callback', value: { topic_id: binding.topicId, nonce, key: 'refresh' } }] });
    return card;
  }
  async prepareCard(binding, resume = false, nonce = randomUUID()) {
    const state = this.state(binding);
    await this.verify(binding);
    const panes = await this.readVerified(binding, () => this.backend.backend(binding.paneId).list());
    const pane = panes.find(p => p.pane_id === binding.paneId && p.terminal_id === binding.identity.terminalId);
    if (!pane) throw Object.assign(new Error('Binding unverified'), { code: 'binding_unverified' });
    if (this.turnMode(binding) && binding.turn && !this.screenFallback(binding) && !(state.menu?.kind && !binding.inputTranscriptSeen && binding.inputInteraction)) {
      const turn = binding.turn, newTurn = binding.cardTurnId !== turn.id && !binding.menuTurnContinuation && !this.inputCard(binding);
      const eligible = !['blocked', 'error', 'failed', 'frozen'].includes(turn.status) &&
        !turn.truncated && !turn.toolsTruncated && Array.from(stripChrome(turn.text)).length <= 1500;
      const tip = planTurnTip(binding, turn, this.now(), eligible);
      return { nonce, createdAt: this.now(), targetId: state.forceCurrentCard ?? (resume || newTurn ? null : binding.cardId ?? null),
        ...((resume || (newTurn && !binding.cardTurnId)) && binding.cardId ? {
          previousCardId: binding.cardId, previousCardKind: binding.cardTurnId ? 'turn' : 'status',
          ...(binding.cardTurnId ? { previousCardAt: binding.cardAttemptAt } : {}),
        } : {}),
        uuid: randomUUID(), turnId: turn.id, signature: turnSignature(turn), session: this.sessionIdentity(binding), screenHash: this.approvalHash(state.visible), tipPatch: tip.patch,
        card: this.interactionCard(binding, pane, nonce, resume, tip.text) };
    }
    return { nonce, createdAt: this.now(), targetId: state.forceCurrentCard ?? (resume || binding.screenCardFresh || (this.turnMode(binding) && binding.inputInteraction && !this.inputCard(binding)) ? null : binding.cardId ?? null),
      screenPublication: true, screenInteraction: binding.screenInteraction ?? null,
      ...(resume && binding.cardId ? { previousCardId: binding.cardId, previousCardKind: binding.cardTurnId ? 'turn' : 'status' } : {}),
      uuid: randomUUID(), signature: state.nextSignature, session: this.sessionIdentity(binding), screenHash: this.approvalHash(state.visible),
      card: this.interactionCard(binding, pane, nonce, resume) };
  }
  async retireCard(binding) {
    const current = this.store.binding(binding.chatId, binding.topicId);
    if (!this.sameGeneration(binding, current) || !current.retiredCardId) return;
    const state = this.state(binding);
    if (this.now() < (state.retireRetryAt ?? 0)) return;
    if (Number.isFinite(current.retiredCardAt) && this.now() - current.retiredCardAt < 2000) return;
    // Persist the attempt before I/O so rebooting cannot reset the retry budget.
    const attempts = current.retiredCardAttempts ?? 0;
    if (attempts < 3) {
      if (!await this.updateGeneration(current, { retiredCardAttempts: attempts + 1 })) return;
      try {
        await this.patchCard(current.retiredCardId, retirementCard(), current.retiredCardKind);
      } catch (error) {
        const code = String(error.code ?? error.cause?.code ?? '');
        const transient = ['network_error', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN',
          'ENETUNREACH', 'EHOSTUNREACH', 'ECONNABORTED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code);
        const retry = transient && attempts + 1 < 3;
        this.onError('card_retirement_failed ' + JSON.stringify({ topic: current.topicId,
          cardId: current.retiredCardId, code, message: error.detail ?? error.message,
          attempt: attempts + 1, disposition: retry ? 'retry' : 'abandoned' }));
        if (retry) {
          state.retireRetryAt = this.now() + 1000 * 2 ** attempts;
          return;
        }
      }
    }
    state.retireRetryAt = 0;
    await this.store.transaction(data => {
      const b = data.bindings.find(b => b.chatId === binding.chatId && b.topicId === binding.topicId);
      if (this.sameGeneration(binding, b) && b.retiredCardId === current.retiredCardId) {
        delete b.retiredCardId; delete b.retiredCardKind; delete b.retiredCardAt; delete b.retiredCardAttempts;
      }
    });
  }
  async currentMenu(binding) {
    const { pane, read } = await this.readVerified(binding, async () => ({
      pane: await this.backend.get(binding.paneId),
      read: (await this.backend.read(binding.paneId, { source: 'visible' })).read,
    }));
    return { text: read.text, menu: detectMenu(read.text, {
      status: this.backend.status(pane, read.text), cli: pane.agent ?? binding.cli,
    }) };
  }
  async publishMenuCard(binding) {
    if (!this.mayPush(binding?.topicId)) return;
    const state = this.state(binding), menu = state.menu ?? detectMenu(state.visible);
    if (binding.pendingCard) return;
    // Old separate menu cards must be retired using their original state machine.
    const legacy = binding.menuCardId && binding.menuCardId !== binding.cardId;
    if (legacy && !binding.pendingMenuCard) {
      const saved = state.menu; state.menu = detectMenu('');
      try { await this.publishMenuCardLegacy(binding); }
      finally { state.menu = saved; }
      binding = this.store.binding(binding.chatId, binding.topicId);
      if (binding.menuCardId) return;
    }
    if (!menu.kind && binding.menuCardId && binding.menuCardId === binding.cardId && !binding.pendingMenuCard) {
      await this.updateGeneration(binding, { menuCardId: null, menuNonce: null, menuPublishedNonce: null,
        menuSignature: null, cardMenu: null, cardMenuScreenHash: null, menuConfirm: null, menuPage: 0, menuAttemptAt: null });
      state.cardPending = true; state.forceTurnCard = true;
      return;
    }
    if (binding.pendingMenuCard && !binding.pendingMenuCard.inline) {
      await this.publishMenuCardLegacy(binding);
      binding = this.store.binding(binding.chatId, binding.topicId);
      if (binding.pendingMenuCard || binding.menuCardId && binding.menuCardId !== binding.cardId) return;
    }
    if (!menu.kind && !binding.pendingMenuCard) return;
    // resumeWarnings only consults panes for a resume picker.
    const needsResumeList = menu.kind === 'list' && /resume\s+session|恢复会话/i.test(menu.title);
    // The tick calls this every 250 ms while a menu is open. An unchanged menu
    // that is already published needs no card assembly, no pane list and no
    // verification: without this guard an open menu spins CPU and remote calls.
    if (menu.kind && !needsResumeList && !binding.pendingMenuCard && !binding.pendingCard && !binding.menuConfirm &&
        (binding.menuPublishedPage ?? 0) === (binding.menuPage ?? 0) &&
        binding.menuNonce && binding.menuNonce === binding.menuPublishedNonce &&
        (!binding.turn || binding.cardSignature === turnSignature(binding.turn)) &&
        sameMenu(binding.cardMenu, menu) && (binding.cardMenuScreenHash ?? null) === menuScreenHash(menu, state.visible)) return;
    const panes = needsResumeList ? await this.backend.list() : [];
    const warnings = resumeWarnings(menu, panes, binding.paneId, state.visible);
    let pending = binding.pendingMenuCard;
    if (!pending) {
      const nonce = sameMenu(binding.cardMenu, menu) && binding.menuNonce && binding.menuNonce === binding.menuPublishedNonce ? binding.menuNonce : randomUUID();
      const prepared = await this.prepareCard(binding, false, nonce);
      const card = renderSchema(prepared.card, '2.0');
      const pageSize = menuPageSize(menu, warnings, Math.max(1000, 26000 - Buffer.byteLength(JSON.stringify(card))));
      card.body.elements.push(...menuElements({ menu, topicId: binding.topicId, nonce,
        agent: this.agentName(state.agent ?? binding.cli ?? '终端'),
        menuUI: { page: binding.menuPage ?? 0, pageSize, warnings,
          confirm: sameMenu(binding.menuConfirm?.menu, menu) ? binding.menuConfirm : null } }));
      const signature = JSON.stringify({ menu, warnings, session: this.sessionIdentity(binding), page: binding.menuPage ?? 0,
        confirm: binding.menuConfirm, selected: binding.menuSelected, hash: menuScreenHash(menu, state.visible), body: prepared.card });
      if (signature === binding.menuSignature && binding.menuNonce === binding.menuPublishedNonce) return;
      if (this.now() < (state.menuRetryAt ?? 0) || binding.menuCardId && this.now() - (binding.menuAttemptAt ?? -Infinity) < 1000) return;
      const schema = this.store.data.cardSchemas?.[binding.cardId]?.schemaVersion;
      pending = { inline: true, nonce, uuid: randomUUID(), targetId: schema === '1.0' ? null : prepared.targetId,
        createdAt: this.now(), signature, menu, pageSize, screenHash: menuScreenHash(menu, state.visible), card,
        turnId: prepared.turnId, cardSignature: prepared.signature };
      if (!await this.updateGeneration(binding, { pendingMenuCard: pending })) return;
    }
    if (menu.kind && this.now() < (state.menuRetryAt ?? 0)) return;
    try {
      await this.verify(binding);
      const current = this.store.binding(binding.chatId, binding.topicId);
      if (current?.menuSelected && selectedMenuSignature(pending.menu) === current.selectedMenu && this.now() - current.selectedMenuAt < 5000) {
        await this.updateGeneration(current, { pendingMenuCard: null });
        return;
      }
      if (pending.menu?.kind) {
        const live = await this.currentMenu(binding);
        if (!sameMenuChoices(pending.menu, live.menu)) {
          // A lost reply may already be visible. Reuse its UUID to discover
          // that message, then retire it; never abandon an uncertain send.
          const uncertainCreate = !pending.targetId && (pending.attemptedAt != null || current?.menuAttemptAt != null);
          if (!uncertainCreate) {
            await this.updateGeneration(binding, { pendingMenuCard: null });
            state.menu = live.menu; state.visible = live.text; state.dirty = true;
            const currentBinding = this.store.binding(binding.chatId, binding.topicId);
            if (live.menu.kind || (currentBinding?.menuCardId && currentBinding.menuCardId === currentBinding.cardId))
              await this.publishMenuCard(currentBinding);
            return;
          }
        }
      }
      pending.attemptedAt ??= this.now();
      if (!await this.updateGeneration(binding, { menuAttemptAt: this.now(), pendingMenuCard: pending })) return;
      let id = pending.targetId;
      if (id) {
        try { await this.patchCard(id, pending.card, 'menu'); }
        catch (error) {
          if (state.forceCurrentCard) throw error;
          if (!['230011', '230031', '230110'].includes(String(error.code))) throw error;
          id = null; pending.targetId = null;
          if (!await this.updateGeneration(binding, { pendingMenuCard: pending })) return;
        }
      }
      if (!id) {
        if (this.now() - pending.createdAt >= 55 * 60 * 1000) throw new Error('Menu retry window expired');
        await this.verify(binding);
        id = await this.feishu.reply(binding.topicId, pending.card, 'interactive', pending.uuid);
        await this.rememberCard(id, pending.card, 'menu');
      }
      await this.updateGeneration(binding, { pendingMenuCard: null, cardId: id, cardNonce: pending.nonce,
        nonce: pending.nonce, cardCreatedAt: pending.createdAt, cardTurnId: pending.turnId ?? null,
        cardSignature: pending.cardSignature, screenCardFresh: false, cardInteraction: binding.inputInteraction ?? null,
        ...(!pending.turnId && this.turnMode(binding) ? { menuTurnContinuation: true } : {}),
        menuCardId: id, menuNonce: pending.nonce, menuPublishedNonce: pending.nonce,
        menuPublishedPage: binding.menuPage ?? 0, menuCreatedAt: pending.createdAt,
        menuSignature: pending.signature, menuPageSize: pending.pageSize, cardMenu: pending.menu,
        cardMenuScreenHash: pending.screenHash });
      state.menuRetryAt = 0; state.menuFailures = 0;
      if (pending.menu?.kind) {
        const live = await this.currentMenu(binding);
        if (!sameMenuChoices(pending.menu, live.menu)) {
          state.menu = live.menu; state.visible = live.text; state.dirty = true;
          await this.publishMenuCard(this.store.binding(binding.chatId, binding.topicId));
          return;
        }
      }
      if (!menu.kind) await this.publishMenuCard(this.store.binding(binding.chatId, binding.topicId));
    } catch (error) {
      state.menuRetryAt = this.now() + Math.min(30000, 1000 * 2 ** (state.menuFailures ?? 0));
      state.menuFailures = (state.menuFailures ?? 0) + 1;
      throw error;
    }
  }
  async publishMenuCardLegacy(binding) {
    const state = this.state(binding), menu = state.menu ?? detectMenu(state.visible);
    if (!menu.kind && !binding.menuCardId && !binding.pendingMenuCard) return;
    if (!menu.kind && binding.pendingMenuCard?.targetId) {
      // A patch is a replace operation: retire the obsolete menu in its known
      // message, rather than retrying old choices before the current state.
      await this.updateGeneration(binding, { pendingMenuCard: null, menuAttemptAt: null,
        menuCardId: binding.menuCardId ?? binding.pendingMenuCard.targetId });
      binding = this.store.binding(binding.chatId, binding.topicId);
    }
    const panes = await this.backend.list();
    const warnings = resumeWarnings(menu, panes, binding.paneId, state.visible);
    const pageSize = menuPageSize(menu, warnings);
    const signature = JSON.stringify({ menu, warnings, session: this.sessionIdentity(binding), page: binding.menuPage ?? 0,
      confirm: binding.menuConfirm, selected: binding.menuSelected, hash: menuScreenHash(menu, state.visible) });
    if (!binding.pendingMenuCard && signature === binding.menuSignature && binding.menuNonce === binding.menuPublishedNonce) return;
    if (this.now() < (state.menuRetryAt ?? 0) ||
        binding.menuCardId && this.now() - (binding.menuAttemptAt ?? -Infinity) < 1000) return;
    let pending = binding.pendingMenuCard;
    if (!pending) {
      const nonce = randomUUID();
      pending = { nonce, uuid: randomUUID(), targetId: binding.menuCardId ?? null, createdAt: this.now(),
        signature, menu, pageSize, screenHash: menuScreenHash(menu, state.visible),
        card: this.sessionCard(menuCard({ menu, topicId: binding.topicId, nonce, agent: this.agentName(state.agent ?? binding.cli ?? '终端'),
          menuUI: { page: binding.menuPage ?? 0, pageSize, warnings,
            confirm: sameMenu(binding.menuConfirm?.menu, menu) ? binding.menuConfirm : null },
          ...(!menu.kind ? { result: binding.menuSelected ?? '' } : {}) }), binding) };
      if (!await this.updateGeneration(binding, { pendingMenuCard: pending })) return;
    }
    try {
      await this.verify(binding);
      if (!await this.updateGeneration(binding, { menuAttemptAt: this.now() })) return;
      let id = pending.targetId;
      if (id) {
        try { await this.patchCard(id, pending.card, 'menu'); }
        catch (error) {
          if (!['230011', '230031', '230110'].includes(String(error.code))) throw error;
          id = null; pending.targetId = null;
          if (!await this.updateGeneration(binding, { pendingMenuCard: pending })) return;
        }
      }
      if (!id) {
        if (this.now() - pending.createdAt >= 55 * 60 * 1000) throw new Error('Menu retry window expired');
        await this.verify(binding);
        id = await this.feishu.reply(binding.topicId, renderSchema(pending.card, cardVersion(pending.card)), 'interactive', pending.uuid);
        await this.rememberCard(id, pending.card, 'menu');
      }
      await this.updateGeneration(binding, { pendingMenuCard: null,
        menuCardId: pending.menu.kind ? id : null, menuNonce: pending.menu.kind ? pending.nonce : null,
        menuPublishedNonce: pending.menu.kind ? pending.nonce : null, menuCreatedAt: pending.createdAt,
        menuSignature: pending.signature, menuPageSize: pending.pageSize,
        cardMenu: pending.menu.kind ? pending.menu : null, cardMenuScreenHash: pending.screenHash,
        ...(!pending.menu.kind ? { menuSelected: null, menuConfirm: null, menuPage: 0 } : {}) });
      state.menuRetryAt = 0; state.menuFailures = 0;
      if (!menu.kind && pending.menu.kind) {
        // Reconcile an uncertain create with its original UUID, then retire it
        // in this tick. The obsolete choices never become actionable locally.
        await this.updateGeneration(binding, { menuNonce: null, menuAttemptAt: null });
        await this.publishMenuCard(this.store.binding(binding.chatId, binding.topicId));
      }
    } catch (error) {
      state.menuRetryAt = this.now() + Math.min(30000, 1000 * 2 ** (state.menuFailures ?? 0));
      state.menuFailures = (state.menuFailures ?? 0) + 1;
      throw error;
    }
  }
  async publishCard(binding, immediate = false) {
    if (!this.mayPush(binding?.topicId)) return;
    const state = this.state(binding), now = this.now();
    const current = this.store.binding(binding.chatId, binding.topicId);
    if (!this.sameGeneration(binding, current)) return;
    binding = current;
    if (!binding || binding.frozen || !state.verified) return;
    if (this.streamTurns.available() && !state.menu?.kind && !binding.pendingCard) {
      if (binding.streamInputId && binding.turn?.inputId !== binding.streamInputId) return;
      const key = binding.turn?.inputId ?? (binding.turn?.id ? `turn:${binding.turn.id}` : null);
      if (key && (this.streamTurns.current(binding)?.streamTurns ?? {})[key] && binding.turn.status !== 'blocked') {
        await this.streamTurns.publish(binding, binding.turn); return;
      }
    }
    const originalForcedCard = state.forceCurrentCard;
    if (state.menu?.kind && this.streamTurns.available()) {
      const view = this.streamTurns.current(binding)?.streamTurns ?? {};
      const key = binding.streamInputId && view[binding.streamInputId] ? binding.streamInputId : binding.streamActiveKey;
      if (key) state.forceCurrentCard = await this.streamTurns.suspend(binding, key) ?? originalForcedCard;
    }
    try { await this.publishMenuCard(binding); }
    catch (error) {
      if (state.menu?.kind) throw error;
      // Retirement of a vanished menu must never gate transcript delivery.
      this.reportFailure('menu_card_refresh_failed', error);
    } finally { state.forceCurrentCard = originalForcedCard; }
    binding = this.store.binding(binding.chatId, binding.topicId);
    // The inline menu publication already includes the interaction body.
    if (state.menu?.kind && binding.menuCardId === binding.cardId && !binding.pendingCard) return;
    await this.retireCard(binding);
    if (this.turnMode(binding)) {
      const fallback = this.screenFallback(binding);
      // A previous turn must not obscure a screen-only interaction.
      if (!state.forceCurrentCard && !binding.inputTranscriptSeen && binding.inputInteraction && !binding.pendingCard && !fallback) return;
      if (!state.forceCurrentCard && !state.systemStatusRequested && !binding.turn && !binding.pendingCard && !fallback) return;
      if (fallback) {
        state.nextSignature = createHash('sha256').update(stripChrome(state.visible).split('\n').filter(line => line.trim()).join('\n')).digest('hex');
        state.cardPending = state.forceTurnCard || !this.inputCard(binding) || binding.cardSignature !== state.nextSignature;
      }
      if (binding.turn && !fallback) {
        const previousTurnSignature = turnSignature(binding.turn);
        if (!binding.turn.settled && ['blocked', 'working'].includes(state.status) &&
          (binding.turn.status !== state.status || !binding.turn.activeObserved)) {
          binding.turn.status = state.status; binding.turn.activeObserved = true;
          if (!await this.updateGeneration(binding, { turn: binding.turn })) return;
        }
        if (binding.turn.adapter === 'claude') {
          if (state.transcriptSource?.adapter.transcriptTurns && !binding.turn.settled)
            binding.turn.status = state.status === 'blocked' ? 'blocked' : 'working';
          const duplicates = (binding.outputBatch?.transcript ?? binding.transcript)?.cursor?.duplicates ?? [];
          binding.turn.duplicateWarning = duplicates.length ? `⚠️ 这个会话同时在另一个终端里运行（不在 herdr 中，PID ${duplicates.join('、')}）。两边同时写会把对话记录搞乱，建议只保留一个。` : '';
          if (duplicates.length && (binding.duplicateWarningAt == null || now - binding.duplicateWarningAt >= 3600000)) {
            // Persist the rate limit before sending, including across restarts.
            if (!await this.updateGeneration(binding, { duplicateWarningAt: now })) return;
            await this.feishu.reply(binding.topicId, binding.turn.duplicateWarning);
          }
        }
        const background = binding.transcript?.cursor?.background;
        if (background && !binding.turn.backgroundRetired) {
          binding.turn.background = backgroundView(background, state.visible, now);
          binding.turn.background.finished = binding.turn.background.finished.filter(task => !(binding.turn.backgroundFinishedBefore ?? []).includes(task.id));
          if (binding.turn.background.running.length) {
            const cache = await refreshBackgroundTails(binding.turn.background, binding.backgroundTailCache, binding.turn.id, now);
            if (cache !== binding.backgroundTailCache) {
              if (!await this.updateGeneration(binding, { backgroundTailCache: cache })) return;
              binding.backgroundTailCache = cache;
            }
          }
        }
        if (['claude', 'codex', 'pi'].includes(binding.turn.adapter)) binding.turn.liveActivity = binding.turn.settled ? '' : screenActivity(state.visible).spinner;
        if (turnSignature(binding.turn) !== previousTurnSignature && !await this.updateGeneration(binding, { turn: binding.turn })) return;
        state.nextSignature = turnSignature(binding.turn);
        state.cardPending = state.forceTurnCard || binding.cardTurnId !== binding.turn.id ||
          binding.cardSignature !== state.nextSignature || binding.cardNonce !== binding.nonce;
      }
    }
    // Turn patches, including manual refresh and retries, obey a durable 2 s
    // interval. Fallback status cards keep 1 Hz; recovery sends a new reply.
    const turnPublication = this.turnMode(binding) && binding.turn && !this.screenFallback(binding);
    const targetId = binding.pendingCard ? binding.pendingCard.targetId :
      turnPublication && binding.cardTurnId !== binding.turn?.id && !binding.menuTurnContinuation && !this.inputCard(binding) ? null : binding.cardId;
    const turnThrottled = turnPublication && targetId && binding.cardAttemptId === targetId &&
      now - binding.cardAttemptAt < 2000;
    const ready = turnPublication ? (immediate || !turnThrottled) && now >= (state.cardRetryAt ?? 0) :
      (immediate || ((state.systemStatusRequested || now - state.lastCard >= 1000) && now >= (state.cardRetryAt ?? 0))) &&
      !(!immediate && this.screenFallback(binding) && targetId && binding.cardAttemptId === targetId && now - binding.cardAttemptAt < 1000);
    if (ready && (state.cardPending || binding.pendingCard)) {
      // Startup may observe new session metadata while only retrying retirement.
      // Reconcile saved payloads, but wait for a screen read before creating a
      // new status payload; verification alone supplies no screen or status.
      if (!binding.pendingCard && !turnPublication && typeof state.visible !== 'string') return;
      await this.verify(binding);
      let pending = binding.pendingCard;
      if (!pending) {
        pending = await this.prepareCard(binding, false, state.forceCurrentCard && binding.nonce === binding.cardNonce ? binding.nonce : undefined);
        if (!await this.updateGeneration(binding, { pendingCard: pending, ...pending.tipPatch })) return;
      }
      try {
        let cardId = pending.targetId;
        if (cardId) {
          await this.verify(binding);
          if ((pending.turnId || this.screenFallback(binding)) && !await this.updateGeneration(binding, { cardAttemptId: cardId, cardAttemptAt: this.now() })) return;
          try { await this.patchCard(cardId, pending.card, binding.cardTurnId ? 'turn' : 'status'); }
          catch (error) {
            if (state.forceCurrentCard) throw error;
            if (!['230011', '230031', '230110'].includes(String(error.code))) throw error;
            pending.targetId = null; cardId = null;
            if (!await this.updateGeneration(binding, { pendingCard: pending })) return;
          }
        }
        if (!cardId) {
          if (pending.attemptAt !== undefined && this.now() - pending.attemptAt >= 55 * 60 * 1000)
            throw Object.assign(new Error('Card retry window expired'), { code: 'card_retry_expired' });
          if (pending.attemptAt === undefined) {
            pending.attemptAt = this.now();
            if (!await this.updateGeneration(binding, { pendingCard: pending })) return;
          }
          await this.verify(binding);
          cardId = await this.feishu.reply(binding.topicId, renderSchema(pending.card, cardVersion(pending.card)), 'interactive', pending.uuid);
          await this.rememberCard(cardId, pending.card, pending.turnId ? 'turn' : 'status');
        }
        // The old nonce stays valid until publication succeeds. A pending
        // version preserves an unconsumed nonce only for a stale-card refresh.
        await this.store.transaction(data => {
          const b = data.bindings.find(b => b.chatId === binding.chatId && b.topicId === binding.topicId);
          if (this.sameGeneration(binding, b) && b.pendingCard?.nonce === pending.nonce) {
            Object.assign(b, { cardId, nonce: pending.staleNonce ? randomUUID() : pending.nonce, cardCreatedAt: pending.createdAt, pendingCard: null,
              cardTurnId: pending.turnId ?? null, cardSignature: pending.signature, cardNonce: pending.nonce, cardScreenHash: pending.screenHash ?? null,
              cardInteraction: pending.turnId ? null : binding.inputInteraction ?? null });
            if (pending.screenPublication && (b.screenInteraction ?? null) === pending.screenInteraction) {
              b.screenCardFresh = false;
            }
            if (pending.turnId || this.screenFallback(binding)) Object.assign(b, { cardAttemptId: cardId, cardAttemptAt: this.now() });
            if (pending.previousCardId && pending.previousCardId !== cardId) {
              b.retiredCardKind = pending.previousCardKind; b.retiredCardId = pending.previousCardId; b.retiredCardAt = pending.previousCardAt; delete b.retiredCardAttempts;
            }
          }
        });
        await this.retireCard(binding);
      } catch (error) {
        state.cardFailures = (state.cardFailures ?? 0) + 1;
        state.cardRetryAt = this.now() + Math.min(30000, 1000 * 2 ** (state.cardFailures - 1));
        throw error;
      }
      // A settled turn card is published: the answer of a waiting delivery is
      // this turn's final assistant text.
      const publishedTurn = this.store.binding(binding.chatId, binding.topicId);
      if (pending.turnId && publishedTurn?.turn?.settled && pending.turnId === publishedTurn.turn.id &&
          pending.signature === turnSignature(publishedTurn.turn))
        this.deliveryEvents.emit('turnSettled', { chatId: binding.chatId, topicId: binding.topicId,
          text: publishedTurn.turn.text, sessionId: publishedTurn.sessionId, turnId: publishedTurn.turn.id });
      state.cardFailures = 0; state.cardRetryAt = 0;
      state.lastCard = this.now(); state.signature = pending.signature; state.blockedNotice = false;
      // A retry must keep its fixed payload/UUID, then catch up with identity
      // changes observed while that payload was pending (also pre-W6 cards).
      state.forceTurnCard = JSON.stringify(pending.session) !== JSON.stringify(this.sessionIdentity(binding));
      state.cardPending = state.forceTurnCard || state.nextSignature !== pending.signature || Boolean(pending.staleNonce) ||
        Boolean(this.store.binding(binding.chatId, binding.topicId)?.screenCardFresh);
    }
  }
  async flush(binding) {
    if (!this.mayPush(binding?.topicId)) return;
    const current = this.store.binding(binding.chatId, binding.topicId);
    if (!this.sameGeneration(binding, current)) return;
    binding = current;
    if (!binding || binding.frozen || !this.state(binding).verified) return;
    await this.verify(binding);
    const state = this.state(binding);
    let batch = this.store.binding(binding.chatId, binding.topicId).outputBatch;
    if (batch && (batch.generation ?? 0) !== (binding.generation ?? 0)) {
      await this.updateGeneration(binding, { outputBatch: null }); return;
    }
    if (!batch) {
      if (state.transcriptSource) {
        try { batch = await this.transcriptBatch(binding); }
        catch (error) {
          if (['binding_unverified', 'binding_changed'].includes(error.code)) throw error;
          state.failedTranscript = state.transcriptSource.path;
          state.transcriptRetryAt = this.now() + 5000; state.transcriptSource = null;
          this.onError('transcript_unavailable');
          return this.flush(binding);
        }
        if (!batch) {
          await this.settleTurn(binding); return;
        }
      } else {
        if (!state.pending && !state.settle) return;
        if (state.agent && !['idle', 'done'].includes(state.status)) return;
        if (!state.settle && this.now() - state.lastChange < 1500) return;
        state.pending = false; state.settle = false;
        return;
      }
      const prepared = batch;
      if (!await this.store.transaction(data => {
        const b = data.bindings.find(b => b.chatId === binding.chatId && b.topicId === binding.topicId);
        if (!this.sameGeneration(binding, b)) return false;
        b.outputBatch = prepared;
        b.sentInputs = (b.sentInputs ?? []).filter(item => !(prepared.consumedInputs ?? []).includes(item.id));
        for (const input of b.sentInputs) if (prepared.checkedInputs?.includes(input.id)) input.echoChecked = true;
        return true;
      })) return;
    }
    while (batch.next < batch.chunks.length) {
      if (!this.sameGeneration(binding, this.store.binding(binding.chatId, binding.topicId))) return;
      const chunk = batch.chunks[batch.next];
      if (chunk.turn) {
        const published = await this.enqueue(() => this.publishTurn(binding, chunk.turn), `card:${binding.topicId}`);
        if (!published) return;
        batch.next++;
        if (!await this.updateGeneration(binding, { outputBatch: batch })) return;
        continue;
      }
      // Feishu deduplicates UUIDs for one hour. Stop ambiguous retries before
      // that expires instead of risking another copy after a long outage.
      if (chunk.attemptAt !== undefined && this.now() - chunk.attemptAt >= 55 * 60 * 1000)
        throw Object.assign(new Error('Output retry window expired; inspect delivery'), { code: 'output_retry_expired' });
      if (chunk.attemptAt === undefined) {
        chunk.attemptAt = this.now();
        if (!await this.updateGeneration(binding, { outputBatch: batch })) return;
      }
      await this.verify(binding);
      await this.feishu.reply(binding.topicId, chunk.card ?? chunk.text, chunk.card ? 'interactive' : 'text', chunk.uuid);
      batch.next++;
      if (!await this.updateGeneration(binding, { outputBatch: batch })) return;
    }
    const keepScreenAnchor = !batch.transcript && !state.transcriptSource &&
      this.store.binding(binding.chatId, binding.topicId)?.screenInteraction;
    // A transcript read may carry the model record of a still-running turn; the
    // memory is written once that turn actually completes.
    if (batch.model) state.seenModel = batch.model;
    if (state.seenModel && batch.chunks.some(chunk => chunk.turn?.settled)) {
      await this.rememberModel(binding, state.seenModel); state.seenModel = null;
    }
    if (!await this.updateGeneration(binding, { ...(keepScreenAnchor ? {} : { lastTranscript: batch.checkpoint }), outputBatch: null,
      ...(batch.transcript ? { transcript: batch.transcript } : {}) })) return;
    if (!keepScreenAnchor) state.previous = batch.checkpoint;
    state.pending = state.current !== batch.checkpoint; state.settle = false;
  }
  async publishTurn(binding, turn) {
    let current = this.store.binding(binding.chatId, binding.topicId);
    if (!this.sameGeneration(binding, current) || current.frozen) return false;
    if (this.streamTurns.available() && !current.pendingCard && !this.state(binding).menu?.kind &&
        ['claude', 'codex', 'pi'].includes(turn.adapter) && turn.status === 'blocked') {
      if (!await this.updateGeneration(binding, { turn })) return false;
      if (!await this.streamTurns.publish(binding, turn)) return false;
      this.state(binding).forceTurnCard = true;
      current = this.store.binding(binding.chatId, binding.topicId);
    }
    if (this.streamTurns.available() && !current.pendingCard && !this.state(binding).menu?.kind &&
        ['claude', 'codex', 'pi'].includes(turn.adapter) && turn.status !== 'blocked') {
      if (current.turn?.id !== turn.id || turnSignature(current.turn) !== turnSignature(turn))
        if (!await this.updateGeneration(binding, { turn })) return false;
      return this.streamTurns.publish(binding, turn);
    }
    if (current.pendingCard) {
      await this.publishCard(current);
      current = this.store.binding(binding.chatId, binding.topicId);
      if (!this.sameGeneration(binding, current) || current.pendingCard) return false;
    }
    if (current.turn && current.turn.id !== turn.id) {
      // The tracker only retains five completed jobs; don't carry an entire
      // session's completed task IDs into every future turn and card payload.
      turn.backgroundFinishedBefore = [...new Set(turn.backgroundFinishedBefore ??
        [...(current.turn.backgroundFinishedBefore ?? []), ...(current.turn.background?.finished ?? []).map(task => task.id)])].slice(-10);
      if (current.turn.background?.running?.length || current.turn.background?.finished?.length || current.turn.backgroundRetired) {
        const old = { ...current.turn, background: undefined, liveActivity: '', backgroundRetired: true, backgroundFinishedBefore: turn.backgroundFinishedBefore };
        if (!await this.updateGeneration(binding, { turn: old })) return false;
        await this.publishCard(this.store.binding(binding.chatId, binding.topicId));
        current = this.store.binding(binding.chatId, binding.topicId);
        if (current.pendingCard || current.cardSignature !== turnSignature(old)) return false;
      }
    }
    if (turn.userPrompt && current.turn?.id !== turn.id && current.menuTurnContinuation) {
      await this.updateGeneration(binding, { menuTurnContinuation: false });
      current = this.store.binding(binding.chatId, binding.topicId);
    }
    const signature = turnSignature(turn);
    if (current.turn?.id !== turn.id || turnSignature(current.turn) !== signature) {
      if (!await this.updateGeneration(binding, { turn })) return false;
    }
    await this.publishCard(this.store.binding(binding.chatId, binding.topicId));
    current = this.store.binding(binding.chatId, binding.topicId);
    return this.sameGeneration(binding, current) && !current.pendingCard &&
      current.cardTurnId === turn.id && current.cardSignature === turnSignature(current.turn);
  }
  async settleTurn(binding) {
    const current = this.store.binding(binding.chatId, binding.topicId), state = this.state(binding);
    if (!this.sameGeneration(binding, current) || !current.turn || current.turn.settled) return;
    if (state.transcriptSource?.adapter.transcriptTurns &&
        (state.status === 'working' || this.now() - (current.transcript?.lastRecordAt ?? this.now()) < 30000)) return;
    if ((['idle', 'done'].includes(state.status) && (current.turn.hasOutput || current.turn.activeObserved)) ||
      current.turn.path !== state.transcriptSource?.path) {
      await this.updateGeneration(binding, { turn: { ...current.turn, settled: true, status: 'idle' } });
      if (state.seenModel) { await this.rememberModel(binding, state.seenModel); state.seenModel = null; }
    }
  }
}
