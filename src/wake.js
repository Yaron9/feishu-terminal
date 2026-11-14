import { randomUUID } from 'node:crypto';
import { CLI_TABLE, lookupCli, sameCwd, instructionsArg, modelArgs, shellQuote } from './cli-table.js';
import { currentClaudeAccount, inheritedClaudeAccount } from './claude-account.js';
import { screenCard } from './render.js';
import { topicTitle } from './topics.js';
import { terminalLabels } from './terminal-labels.js';

const ended = error => ['pane_not_found', 'terminal_finished', 'not_found'].includes(error.code);

// Topic input is serialized by Bridge; session locks also cover different topics.
// Queue entries and launch intent survive restarts. An ambiguous write is never replayed.
export class Wake {
  constructor(bridge, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), timeoutMs = 90000 } = {}) {
    Object.assign(this, { bridge, sleep, timeoutMs }); this.sessions = new Map();
  }
  async observe(binding, terminal) {
    const b = this.bridge, state = b.state(binding);
    const sessionTitle = topicTitle(terminal, b.sessionIdentity(binding).title);
    if (sessionTitle && sessionTitle !== b.store.binding(binding.chatId, binding.topicId)?.sessionTitle) {
      if (await b.updateGeneration(binding, { sessionTitle })) state.cardPending = state.forceTurnCard = true;
    }
    await b.tree.observe(binding, terminal);
    // The CLI process is gone — the pane fell back to a bare shell — so the
    // binding must not stay live: the next message would be typed into that
    // shell. Require at least two observations >=5s apart before retiring the
    // pane, so a transient herdr agent-detection flicker cannot kill a live CLI.
    if (await this.cliExited(binding, terminal)) return;
    if (b.now() - (state.lastSessionProbe ?? -Infinity) < 1000) return;
    state.lastSessionProbe = b.now();
    const facts = await b.sessionFollow.describe(terminal);
    let soleTerminal = false;
    if (facts.sessionId && !facts.sessionVerified) {
      const terminals = await b.backend.backends.get(terminal.pane_id.startsWith('hc:') ? 'hc' : 'herdr').list();
      const matching = terminals.filter(term => lookupCli(term)?.cli === facts.cli &&
        sameCwd(term.foreground?.cwd ?? term.foreground_cwd ?? term.cwd, facts.cwd));
      soleTerminal = matching.length === 1 && matching[0].pane_id === terminal.pane_id;
    }
    const current = b.store.binding(binding.chatId, binding.topicId);
    if (!b.sameGeneration(binding, current)) return;
    // Concurrent same-CLI panes in one cwd make the cwd probe ambiguous, and
    // soleTerminal stays false even when only one session exists. Attribute a
    // candidate by the exact text ft sent into this binding's own pane: only
    // that binding can match it, so concurrent topics each claim their own
    // session instead of blocking each other. Identical texts stay unclaimed.
    const ownInputs = (current.sentInputs ?? []).filter(input => current.identity?.terminalId && input.terminalId === current.identity.terminalId &&
      !b.store.list().some(other => other !== current && (other.chatId !== current.chatId || other.topicId !== current.topicId) &&
        (other.sentInputs ?? []).some(sent => sent.prefix === input.prefix && sent.length === input.length)));
    let sentMatch = null;
    if (!facts.sessionVerified && (!soleTerminal || current.topicRoot?.type === 'user') && !current.sessionId && !current.dormant && !current.wakePending && !current.wakeAttempt && ownInputs.length) {
      const cache = state.sentTextCandidates ??= new Map();
      for (const candidate of (facts.probeCandidates ?? []).slice(-128)) {
        if (!candidate.source) continue;
        if (!cache.has(candidate.source)) {
          const match = await b.sessionFollow.sentTextMatch(candidate, ownInputs);
          if (match) cache.set(candidate.source, true);
        }
        if (cache.get(candidate.source)) { sentMatch = candidate.sessionId; break; }
      }
    }
    await b.store.transaction(data => {
      const item = data.bindings.find(x => x.chatId === binding.chatId && x.topicId === binding.topicId);
      if (!b.sameGeneration(binding, item)) return;
      if (data.reaps?.some(record => record.paneId === item.paneId)) return;
      // A wake in flight (fresh launch after /engine, dormant rebind) is the
      // binding's own intent about cli, cwd and session. Every fact here comes
      // from the old pane still tearing down; assigning any of them mid-switch
      // would undo the switch. Session attribution resumes on the next probe.
      if (item.wakeAttempt || item.wakePending || item.dormant) return;
      // A transient unknown process must not erase an established session engine.
      const observedCli = facts.cli ?? item.cli, observedCwd = facts.cwd ?? item.cwd;
      const changed = observedCli !== item.cli || observedCwd !== item.cwd;
      let id = changed ? null : item.sessionId, source = changed ? null : item.sessionSource;
      if (facts.cli === 'claude') {
        id = (facts.sessionVerified ? facts.sessionId : null) ?? (changed ? null : item.sessionId) ?? item.claudeSessionId ?? null;
        source = facts.sessionVerified ? 'verified' : source;
      } else if (facts.sessionVerified) { id = facts.sessionId; source = 'verified'; }
      else {
        const claim = facts.sessionId ?? sentMatch;
        if (claim && (sentMatch === claim || (soleTerminal && item.topicRoot?.type !== 'user') || (Number.isFinite(facts.sessionStartedAt) &&
          (item.sentInputs ?? []).some(input => input.terminalId === item.identity?.terminalId && input.sentAt <= facts.sessionStartedAt &&
            /^(codex|pi)(?:\s|$)/i.test(input.prefix ?? '')))) &&
          !data.bindings.some(other => other !== item && other.sessionId === claim)) {
          id = claim; source = 'probe';
        }
      }
      const claudeAccount = facts.cli === 'claude' && facts.sessionVerified && facts.sessionId === id && Number.isSafeInteger(facts.claudeAccount)
        ? facts.claudeAccount : item.claudeAccount;
      if (facts.cli === 'claude' && facts.sessionVerified && typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id) &&
          !['__proto__', 'constructor', 'prototype'].includes(id) && Number.isSafeInteger(facts.claudeAccount) && facts.claudeAccount > 0)
        (data.claudeAccounts ??= {})[id] = facts.claudeAccount;
      if (changed || id !== item.sessionId || source !== item.sessionSource || claudeAccount !== item.claudeAccount) {
        // Preserve the engine association of a legacy model before a real CLI change.
        if (facts.cli && item.cli && facts.cli !== item.cli && item.model && item.modelCli == null) item.modelCli = item.cli;
        Object.assign(item, { cli: observedCli, cwd: observedCwd, sessionId: id, sessionSource: source, sessionVerified: source === 'verified',
          ...(claudeAccount ? { claudeAccount } : {}) });
        state.cardPending = state.forceTurnCard = true;
      }
    });
  }
  async dormant(binding) {
    const b = this.bridge;
    await b.updateGeneration(binding, { dormant: true, frozen: false, pendingCard: null, pendingMenuCard: null,
      outputBatch: null, recoveryPending: null, usageWaitHold: null });
    await b.tree.finished(binding);
    b.state(binding).verified = false; b.resubscribe();
  }
  // A pane whose CLI exited leaves an idle shell behind (herdr keeps the pane
  // alive). That shell is not the topic's engine: keeping the binding live
  // there sends phone messages into bash. Require two consecutive observations
  // at least 5 seconds apart with no CLI (any CLI sighting resets the timer),
  // then close the empty pane and go dormant in one generation bump.
  async cliExited(binding, terminal) {
    const b = this.bridge, state = b.state?.(binding);
    const clear = () => { if (state) state.cliExitedMiss = null; };
    if (binding.dormant || binding.frozen || binding.wakePending || binding.wakeAttempt ||
        (binding.sessionHandoff && !binding.sessionHandoff.done) || !b.registry?.get(binding.chatId)) { clear(); return false; }
    const row = CLI_TABLE.find(row => row.cli === binding.cli);
    if (!row || !/^hc:t[a-zA-Z0-9]+$/.test(binding.paneId ?? '') ||
        !/^[a-zA-Z0-9_-]+$/.test(binding.sessionId ?? '') || !binding.cwd) { clear(); return false; }
    if (terminal.state !== 'live' || lookupCli(terminal) || !b.identitiesMatch(binding, terminal) ||
        binding.turn?.background?.running?.length) { clear(); return false; }
    if (!(terminal.labels?.['source'] === 'feishu-terminal' || terminal.labels?.['ft.woken'] === '1' ||
        b.store.data?.createdTerminals?.includes(terminal.terminal_id))) { clear(); return false; }
    if (b.store.data?.reaps?.some(record => record.paneId === binding.paneId)) { clear(); return false; }
    if (!b.backend?.close) { clear(); return false; }
    const now = b.now(), miss = state?.cliExitedMiss;
    if (!miss || miss.terminalId !== terminal.terminal_id) {
      if (state) state.cliExitedMiss = { terminalId: terminal.terminal_id, firstAt: now, count: 1 };
      return false;
    }
    miss.count += 1;
    if (miss.count < 2 || now - miss.firstAt < 5000) return false;
    try { await b.backend.close(binding.paneId); }
    catch (error) {
      if (!['not_found', 'pane_not_found'].includes(error?.code)) {
        b.backend.reportError?.(b.backend.backend?.(binding.paneId), error);
        return true; // retry on a later observe; meanwhile nothing new is sent
      }
    }
    clear();
    await this.dormant(binding);
    return true;
  }
  async route(binding, action) {
    const b = this.bridge;
    if (b.inScope?.(binding.paneId) === false) return;
    if (binding.wakeTarget && action.type === 'keys') {
      await this.control(binding, action.keys);
      await this.ensure(binding, { wait: false }); return;
    }
    if (action.type === 'ok' && await this.target(binding)) await b.updateGeneration(binding, { needs_check: false });
    if (['input', 'raw', 'keys'].includes(action.type)) {
      await b.store.transaction(data => {
        const current = data.bindings.find(item => item.chatId === binding.chatId && item.topicId === binding.topicId);
        if (!b.sameGeneration(binding, current)) throw Object.assign(new Error('Binding changed'), { code: 'binding_changed' });
        (current.queuedInputs ??= []).push({ id: randomUUID(), ...action });
      });
    }
    const current = b.store.binding(binding.chatId, binding.topicId);
    if (current?.needs_check && current.queuedInputs?.length) {
      await this.notifyPaused(current);
      if (['input', 'raw', 'keys'].includes(action.type))
        await b.feishu.reply(binding.topicId, '新消息已排队，等待处理此前未确认的队首消息。');
      return;
    }
    await this.ensure(binding);
  }
  async ensure(binding, { wait = true, card = true } = {}) {
    const b = this.bridge;
    binding = b.store.binding(binding.chatId, binding.topicId);
    if (!binding || binding.frozen || b.inScope?.(binding.paneId) === false) return;
    if (binding.wakeTarget && b.inScope?.(binding.wakeTarget.paneId) === false)
      throw Object.assign(new Error('Remote wake target is outside the terminal scope'), { code: 'terminal_out_of_scope' });
    // Only a missing engine may inherit the group default; never replace one
    // saved on the session just because the group later changed.
    if (!binding.cli) {
      const fallback = b.registry?.get?.(binding.chatId)?.cli;
      if (CLI_TABLE.some(row => row.cli === fallback)) {
        if (await b.updateGeneration(binding, { cli: fallback }) === false) return;
        binding = b.store.binding(binding.chatId, binding.topicId);
        if (!binding) return;
      }
    }
    const row = CLI_TABLE.find(row => row.cli === binding.cli);
    const replay = ['codex', 'pi'].includes(binding.cli) && !binding.sessionId && binding.sessionReplay;
    // freshLaunch: the group default CLI is launched by run(); no session id exists yet.
    if (!row || !binding.cwd || (!replay && !binding.freshLaunch && !/^[a-zA-Z0-9_-]+$/.test(binding.sessionId ?? ''))) {
      if (!binding.unknownSessionNotified) {
        await b.updateGeneration(binding, { unknownSessionNotified: true });
        await b.feishu.reply(binding.topicId, '无法唤醒：没有可靠的会话编号，请从 /t ls 重新打开终端。消息已保留。');
      }
      return;
    }
    const key = binding.sessionId ?? `topic:${binding.topicId}`;
    const previous = this.sessions.get(key) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.run(binding, row, wait, card));
    this.sessions.set(key, task);
    try { await task; }
    finally { if (this.sessions.get(key) === task) this.sessions.delete(key); }
  }
  async target(binding) {
    const b = this.bridge, target = binding.wakeTarget;
    if (!target) return null;
    let terminal;
    try { terminal = await b.backend.get(target.paneId); }
    catch (error) { if (ended(error)) return null; throw error; }
    if (b.backend.identity(terminal).terminalId !== target.identity.terminalId) {
      await b.updateGeneration(binding, { frozen: true, dormant: false, wakePending: false });
      b.state(binding).verified = false;
      throw Object.assign(new Error('Wake target replaced'), { code: 'binding_unverified' });
    }
    return terminal;
  }
  async warnDuplicate(binding, candidates) {
    const b = this.bridge, state = b.state(binding);
    const signature = candidates.map(p => `${p.pid}:${p.start}`).sort().join(',');
    if (state.claudeDuplicateSignature === signature) return;
    await b.feishu.reply(binding.topicId, '检测到多个 Claude 进程正在使用同一会话；为保护原终端，未自动结束或新建进程。请先检查并处理重复会话。');
    state.claudeDuplicateSignature = signature;
  }
  async run(snapshot, row, wait, card = true) {
    const b = this.bridge;
    let binding = b.store.binding(snapshot.chatId, snapshot.topicId);
    if (!binding || binding.frozen) return;
    if (!binding.dormant && !binding.wakePending) { await this.drain(binding); return; }
    if (!binding.wakePending) {
      await b.updateGeneration(binding, { wakePending: true });
      b.traceQueuedPhase?.(binding.topicId, 'wake_started');
      if (!(binding.freshLaunch && binding.topicRoot?.type === 'user'))
        await b.feishu.reply(binding.topicId, '正在唤醒…');
      binding = b.store.binding(binding.chatId, binding.topicId);
    }
    let terminal = await this.target(binding);
    if (!terminal) {
      // Include unbound terminals and optional Linux SSH processes. A backend
      // list failure aborts this attempt rather than authorizing another run.
      const candidates = binding.sessionId ? await b.sessionFollow.candidates(binding.sessionId) : [];
      const terminals = await b.backend.backends.get('hc')?.list();
      if (!terminals) throw Object.assign(new Error('hc unavailable'), { code: 'backend_unavailable' });
      if (candidates.length) {
        if (candidates.length !== 1) {
          if (row.cli === 'claude') await this.warnDuplicate(binding, candidates);
          return; // never stop a user's session or launch another duplicate
        }
        terminal = b.sessionFollow.terminal(candidates[0], terminals, b.backend);
        if (!terminal) return; // a session running outside hc must not be duplicated
        const owner = b.store.forPane(terminal.pane_id);
        if (owner && (owner.topicId !== binding.topicId || owner.chatId !== binding.chatId)) {
          if (row.cli === 'claude') {
            const state = b.state(binding);
            if (!state.existingSessionNotice) {
              await b.feishu.reply(binding.topicId, '该会话已有终端并绑定到其他话题；未新建终端，请在原话题继续。');
              state.existingSessionNotice = true;
            }
          }
          return;
        }
      } else {
        // A freshLaunch starts a brand-new session and cannot duplicate one.
        // A live pane owned by another binding is already known to ft; only an
        // unowned unverified same-CLI pane may be that session running outside ft.
        if (!binding.freshLaunch) {
          for (const live of terminals) {
            const owner = b.store.forPane(live.pane_id);
            if (owner && owner.topicId !== binding.topicId) continue;
            const facts = await b.sessionFollow.describe(live);
            if (facts.cli === row.cli && sameCwd(facts.cwd, binding.cwd) && !facts.sessionVerified) return;
          }
        }
        // A lost run response may still create a process. Keep its intent and
        // discover it by labels on future ticks; never retry that mutation.
        if (binding.wakeAttempt?.phase === 'launching') return;
        // Restore native ancestry only when the saved parent is already live.
        // Waking either topic never recursively launches the other sessions.
        const parent = b.tree.parent(binding);
        let parentId;
        if (parent && !parent.dormant && !parent.frozen && /^hc:t[a-zA-Z0-9]+$/.test(parent.paneId)) {
          try {
            const live = await b.backend.get(parent.paneId);
            if (b.identitiesMatch(parent, live)) parentId = parent.paneId;
          } catch (error) { if (!ended(error)) throw error; }
        }
        let account = null;
        if (row.cli === 'claude' && b.config.claudeCswapPath) {
          if ((binding.cswapRetryAt ?? 0) > b.now()) return;
          try { account = await inheritedClaudeAccount({ sessionId: binding.sessionId, savedAccounts: b.store.data.claudeAccounts,
            follow: b.sessionFollow, command: b.config.claudeCswapPath, status: b.currentClaudeAccount ?? currentClaudeAccount }); }
          catch {
            const notify = !binding.cswapNotice;
            await b.updateGeneration(binding, { cswapRetryAt: b.now() + 60000 });
            if (notify) {
              await b.feishu.reply(binding.topicId, '无法读取当前 Claude 账号或账号未登录；消息已保留，暂不启动。');
              await b.updateGeneration(binding, { cswapNotice: true });
            }
            return;
          }
        }
        // Another terminal may have appeared while cswap status was read.
        // Re-scan immediately before recording a launch intent; the next tick
        // will bind it, or warn if multiple processes exist.
        if (row.cli === 'claude' && binding.sessionId) {
          const rechecked = await b.sessionFollow.candidates(binding.sessionId);
          if (rechecked.length) {
            if (rechecked.length > 1) await this.warnDuplicate(binding, rechecked);
            return;
          }
        }
        if (await b.updateGeneration(binding, { wakeAttempt: { phase: 'launching', at: b.now() },
          ...(account ? { claudeAccount: account, cswapRetryAt: null, cswapNotice: false } : {}) }) === false) return;
        binding = b.store.binding(binding.chatId, binding.topicId);
        if (!binding) return;
        // The persona file is re-passed on every launch, including resumes:
        // pi applies --append-system-prompt only for the lifetime of the process.
        // The binding copy wins so a restart keeps the file the topic was created with.
        const instructions = await instructionsArg(row, binding.instructionsFile ?? b.registry?.get(binding.chatId)?.instructionsFile);
        // A remembered model decorates only commands built from the CLI table
        // (launch of this row or its resume); a command line the user typed
        // keeps exactly what it already contains.
        const resume = binding.sessionId ? row.resume.replace('{id}', binding.sessionId) : null;
        const launch = binding.cliCommand && !/\b(?:resume|--session)\b/i.test(binding.cliCommand) ? binding.cliCommand : row.cli;
        let base = resume ?? launch;
        if (account) {
          if (!/^claude(?:\s|$)/.test(base)) throw Object.assign(new Error('unsupported Claude launch'), { code: 'claude_launch_unsupported' });
          const args = base.slice('claude'.length).trim();
          base = `${shellQuote(b.config.claudeCswapPath)} run ${account} --${args ? ` ${args}` : ''}`;
        }
        const typedLaunch = !resume && binding.cliCommandSentAt != null && binding.cliCommand === launch;
        const remembered = !typedLaunch && (resume || launch === row.launch || launch === row.cli) ? b.modelFor?.(binding) ?? null : null;
        const freshTopic = binding.freshLaunch && !binding.sessionId && (binding.modelFreshTopic === true ||
          (binding.modelFreshTopic === undefined && !binding.identity && !binding.sessionReplay));
        // Pin the actual automatic launch choice before starting it, so even a
        // session that goes idle before its first transcript keeps that model.
        if (remembered && freshTopic) {
          if (await b.updateGeneration(binding, { model: remembered, modelCli: row.cli }) === false) return;
          binding = b.store.binding(binding.chatId, binding.topicId);
          if (!binding) return;
        }
        const rememberedArgs = modelArgs(row, remembered);
        const command = rememberedArgs ? `${base} ${rememberedArgs}` : base;
        terminal = await b.backend.backends.get('hc').create(instructions ? `${command} ${instructions}` : command, binding.cwd,
          { labels: terminalLabels(b.registry, binding.chatId, { 'ft.woken': '1', ...(binding.sessionId ? { session: binding.sessionId } : {}) }),
            ...(parentId ? { parent: parentId } : {}) });
        b.traceQueuedPhase?.(binding.topicId, 'wake_terminal_created');
        b.notifyTerminal?.(binding, terminal);
        await b.store.transaction(data => { (data.createdTerminals ??= []).push(terminal.terminal_id); });
      }
      await b.updateGeneration(binding, { wakeTarget: { paneId: terminal.pane_id, identity: b.backend.identity(terminal) },
        wakeAttempt: { phase: 'started', at: b.now() } });
      binding = b.store.binding(binding.chatId, binding.topicId);
    }
    const deadline = b.now() + (wait ? this.timeoutMs : 0);
    for (;;) {
      if (b.stopped) return;
      terminal = await this.target(binding);
      if (!terminal) { await this.dormant(binding); return; }
      if (this.ready(binding, terminal)) {
        b.traceQueuedPhase?.(binding.topicId, 'wake_ready');
        await this.rebind(binding, terminal); return;
      }
      if (b.now() >= deadline) break;
      await this.sleep(Math.min(250, deadline - b.now()));
    }
    // A desktop pick waits for the CLI without a confirmation card: the person
    // is already attached to the pane and handles anything the screen asks.
    if (card && (wait || !binding.wakeCardId)) await this.screen(binding);
  }
  ready(binding, terminal) {
    return CLI_TABLE.find(row => row.cli === binding.cli)?.readyStates.includes(terminal.status?.state ?? terminal.agent_status);
  }
  async rebind(binding, terminal) {
    const b = this.bridge;
    // Identity is checked again before replacing the durable binding.
    const fresh = await this.target(binding);
    if (!fresh || !this.ready(binding, fresh)) return;
    const moved = await b.store.transaction(data => {
      const current = data.bindings.find(item => item.chatId === binding.chatId && item.topicId === binding.topicId);
      if (!b.sameGeneration(binding, current) || data.bindings.some(item => item !== current && item.paneId === terminal.pane_id)) return null;
      const generation = randomUUID();
      Object.assign(current, { paneId: terminal.pane_id, identity: b.backend.identity(fresh), generation,
        dormant: false, frozen: false, freshLaunch: null, modelFreshTopic: false, wakePending: false, wakeTarget: null, wakeAttempt: null, wakeCardId: null,
        firstWakeCardId: current.freshLaunch && current.topicRoot?.type === 'user' ? current.wakeCardId : null,
        unknownSessionNotified: false, allowDesktop: true, nonce: randomUUID(), menuNonce: randomUUID(),
        pendingCard: null, pendingMenuCard: null, cardMenu: null, menuConfirm: null, menuPage: 0,
        menuCardId: null, cardSignature: null, menuSignature: null, sessionHandoff: null, outputBatch: null, usageWaitHold: null });
      if (current.tree) data.treeSeen = [...new Set([...(data.treeSeen ?? []), current.identity.terminalId])];
      for (const child of data.bindings) if (child.chatId === current.chatId && child.tree?.parentTopicId === current.topicId)
        child.tree.parentTerminalId = current.identity.terminalId;
      return structuredClone(current);
    });
    if (!moved) return;
    b.runtime.delete(binding.topicId);
    await b.verify(moved); b.resubscribe();
    await this.drain(moved);
  }
  // Restore a durable claim left by a process crash, but never replay it
  // automatically: the terminal may have received the input before the crash.
  async recoverClaims() {
    const b = this.bridge;
    for (const binding of b.store.list()) if (binding.queuedClaim && b.registry.get(binding.chatId)) await this.recoverClaim(binding);
  }
  async recoverClaim(binding) {
    const b = this.bridge, item = binding.queuedClaim;
    if (!item || !b.registry.get(binding.chatId)) return;
    await b.store.transaction(data => {
      const current = data.bindings.find(x => x.chatId === binding.chatId && x.topicId === binding.topicId);
      if (!b.sameGeneration(binding, current) || current.queuedClaim?.id !== item.id) return;
      if (!current.queuedInputs?.some(queued => queued.id === item.id))
        current.queuedInputs = [item, ...(current.queuedInputs ?? [])];
      current.queuedClaim = null; current.needs_check = true; current.queueNotice = null;
    });
  }
  // Durable, idempotent notice also repairs older paused queues after restart.
  // Never infer delivery from a timeout or retry an ambiguous input silently.
  async notifyPaused(binding) {
    const b = this.bridge;
    let current = b.store.binding(binding.chatId, binding.topicId);
    const item = current?.queuedInputs?.[0];
    if (!item || !current.needs_check) return;
    let notice = current.queueNotice;
    if (!notice || notice.itemId !== item.id) {
      notice = { itemId: item.id, uuid: randomUUID(), sent: false, retryAt: 0, kind: 'legacy' };
      const saved = await b.updateGeneration(binding, { queueNotice: notice });
      if (!saved) return;
    }
    if (notice.sent || b.now() < (notice.retryAt ?? 0)) return;
    try {
      const reason = notice.kind === 'exhausted' ? '消息发送失败，已保留。重试次数已用完。' :
        notice.kind === 'ambiguous' ? '消息是否送达无法确认，已保留并暂停重试。' :
          '先前消息是否送达无法确认，队列已暂停；队首不一定是那条消息。';
      const inspect = current.dormant ? '原终端已结束，请先核实消息是否已经送达。' : '请先发送 /t screen 检查终端。';
      await b.feishu.reply(binding.topicId, reason + inspect +
        '确认队首未送达后发送 /t retry 重试，确认已送达或要放弃队首时发送 /t skip。原终端已结束且会话编号未知时，确认新建会话可用 /t retry-new。',
        'text', notice.uuid);
    } catch (error) {
      b.reportFailure?.('queue_notice_failed', error);
      await b.store.transaction(data => {
        const target = data.bindings.find(x => x.chatId === binding.chatId && x.topicId === binding.topicId);
        if (b.sameGeneration(binding, target) && target.queueNotice?.uuid === notice.uuid)
          target.queueNotice.retryAt = b.now() + 5000;
      });
      return;
    }
    await b.store.transaction(data => {
      const target = data.bindings.find(x => x.chatId === binding.chatId && x.topicId === binding.topicId);
      if (b.sameGeneration(binding, target) && target.queueNotice?.uuid === notice.uuid) target.queueNotice.sent = true;
    });
  }
  async drain(binding) {
    const b = this.bridge;
    for (;;) {
      binding = b.store.binding(binding.chatId, binding.topicId);
      const item = binding?.queuedInputs?.[0];
      if (!item || binding.queuedClaim || binding.dormant || binding.frozen || binding.wakePending || binding.needs_check) return;
      if (binding.usageWaitHold && b.now() < binding.usageWaitHold.until) return;
      if (item.retryAt && b.now() < item.retryAt) return;
      await b.verify(binding);
      // Claim immediately before the input send. An uncertain delivery uses
      // needs_check and is never replayed after a crash or a second event.
      let claimedHere = false, blockedRestored = false;
      const claim = async () => {
        const claimed = await b.store.transaction(data => {
          const current = data.bindings.find(x => x.chatId === binding.chatId && x.topicId === binding.topicId);
          if (!b.sameGeneration(binding, current) || current.needs_check || current.queuedInputs?.[0]?.id !== item.id) return false;
          current.queuedInputs = current.queuedInputs.slice(1); current.queuedClaim = item; current.needs_check = true; return true;
        });
        if (!claimed) throw Object.assign(new Error('Queued input changed'), { code: 'binding_changed' });
        claimedHere = true;
      };
      // A blocked response proves no input was sent. Restore the item and
      // clear its claim in the same durable transaction, before rendering.
      const restoreBlocked = async inputId => {
        if (blockedRestored || !claimedHere) return;
        blockedRestored = await b.store.transaction(data => {
          const current = data.bindings.find(x => x.chatId === binding.chatId && x.topicId === binding.topicId);
          if (!b.sameGeneration(binding, current)) return false;
          if (!current.queuedInputs?.some(queued => queued.id === item.id))
            current.queuedInputs = [item, ...(current.queuedInputs ?? [])];
          current.needs_check = false; current.queuedClaim = null;
          if (inputId) current.sentInputs = (current.sentInputs ?? []).filter(input => input.id !== inputId);
          return true;
        });
      };
      try { if (item.type === 'input') {
        if (await b.input(binding, item.text, true, false, claim, restoreBlocked) === false) {
          await restoreBlocked(); return;
        }
      } else { await claim(); await b.writeInput(binding, item.type === 'raw' ? 'text' : 'keys', item.type === 'raw' ? { text: item.text } : { keys: item.keys }, false, true); }
      } catch (error) {
        if (!['connection_error', 'connection_closed', 'timeout'].includes(error.code)) {
          // Once claimed, any unexpected failure may follow a successful write.
          // Preserve it for explicit inspection instead of losing it silently.
          if (claimedHere) {
            const saved = await b.store.transaction(data => {
              const current = data.bindings.find(x => x.chatId === binding.chatId && x.topicId === binding.topicId);
              if (!b.sameGeneration(binding, current) || current.queuedClaim?.id !== item.id) return false;
              if (!current.queuedInputs?.some(queued => queued.id === item.id))
                current.queuedInputs = [item, ...(current.queuedInputs ?? [])];
              current.queuedClaim = null; current.needs_check = true;
              current.queueNotice = { itemId: item.id, uuid: randomUUID(), sent: false, retryAt: 0, kind: 'ambiguous' };
              return true;
            });
            if (saved) await this.notifyPaused(binding);
          }
          throw error;
        }
        const current = b.store.binding(binding.chatId, binding.topicId);
        if (!b.sameGeneration(binding, current) || current.queuedInputs?.some(queued => queued.id === item.id)) throw error;
        const retries = (item.retries ?? 0) + 1, retry = error.notDispatched === true && retries < 3;
        await b.store.transaction(data => {
          const target = data.bindings.find(x => x.chatId === binding.chatId && x.topicId === binding.topicId);
          if (!b.sameGeneration(binding, target)) return;
          target.queuedInputs = [{ ...item, retries, retryAt: b.now() + retries * 1000 }, ...(target.queuedInputs ?? [])];
          target.queuedClaim = null; target.needs_check = !retry;
          if (!retry) target.queueNotice = { itemId: item.id, uuid: randomUUID(), sent: false, retryAt: 0,
            kind: error.notDispatched ? 'exhausted' : 'ambiguous' };
          if (error.notDispatched) target.sentInputs = (target.sentInputs ?? []).filter(input => input.id !== error.inputId);
        });
        if (!retry) await this.notifyPaused(binding);
        return;
      }
      // A crash before this durable acknowledgement leaves the claim for
      // conservative recovery, even if the input might already have arrived.
      await b.store.transaction(data => {
        const current = data.bindings.find(x => x.chatId === binding.chatId && x.topicId === binding.topicId);
        if (b.sameGeneration(binding, current) && current.queuedClaim?.id === item.id) current.queuedClaim = null;
      });
    }
  }
  async screen(binding) {
    const b = this.bridge, terminal = await this.target(binding);
    if (!terminal) return;
    const { read } = await b.backend.read(terminal.pane_id, { source: 'visible' });
    if (!await this.target(binding)) return;
    const nonce = randomUUID();
    const card = b.sessionCard(screenCard({ paneId: terminal.pane_id, topicId: binding.topicId, nonce, text: read.text,
      label: binding.cli, agent: binding.cli, status: 'blocked', suppressMenu: true,
      note: '唤醒仍在等待确认，消息已排队。请使用按键处理屏幕后刷新。' }), binding);
    const cardId = binding.wakeCardId ?? await b.feishu.reply(binding.topicId, card, 'interactive');
    if (binding.wakeCardId) await b.patchCard(cardId, card, 'status');
    await b.rememberCard(cardId, card, 'status');
    await b.updateGeneration(binding, { cardId, nonce, cardCreatedAt: b.now(), wakeCardId: cardId,
      menuCardId: null, cardMenu: null });
  }
  async button(binding, event) {
    const b = this.bridge;
    if (binding.wakeCardId === event.messageId && event.key !== 'refresh') {
      const terminal = await this.target(binding);
      if (!terminal || binding.needs_check) return;
      if (!this.ready(binding, terminal)) await this.control(binding, [event.key]);
    }
    await this.ensure(binding, { wait: !binding.wakeTarget });
    const current = b.store.binding(binding.chatId, binding.topicId);
    if (current?.wakePending) await this.screen(current);
  }
  async control(binding, keys) {
    const b = this.bridge, terminal = await this.target(binding);
    if (!terminal || binding.needs_check) return;
    b.reap.input(binding.topicId);
    await b.updateGeneration(binding, { needs_check: true });
    await b.backend.sendKeys(terminal.pane_id, keys);
    await b.updateGeneration(binding, { needs_check: false });
  }
  async tick(binding) {
    const b = this.bridge;
    if (!binding) return;
    if (binding.queuedClaim) {
      const key = binding.sessionId ?? `topic:${binding.topicId}`;
      if (this.sessions.has(key)) return;
      await this.recoverClaim(binding);
      binding = b.store.binding(binding.chatId, binding.topicId);
      if (!binding) return;
    }
    if (binding.needs_check && binding.queuedInputs?.length) { await this.notifyPaused(binding); return; }
    if (binding.wakePending || (binding.dormant && binding.queuedInputs?.length)) await this.ensure(binding, { wait: false });
    else if (!binding.dormant && binding.queuedInputs?.length) await this.drain(binding);
  }
}
