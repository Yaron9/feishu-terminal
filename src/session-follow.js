import { readFile, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { localFiles } from './transcripts/files.js';
import { lookupCli, resumeSessionId } from './cli-table.js';
import { claudeConfigFromEnv, claudeProcessConfig, claudeConfigRoots } from './claude-config.js';
import { terminalInScope } from './terminal-scope.js';

// All OS effects are injectable. Only numeric *.json session files are opened;
// session payloads are projected immediately and never retained or audited.
// Session files and directories are read through the file port; /proc lookups
// stay local-only (a remote machine's /proc is a different namespace).
const escapeRe = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The stored prefix is whitespace-normalized, but a session file keeps a
// newline as its JSON escape (`\n`) and a paste's blanks as spaces. One
// whitespace run matches either, so a `[来自 x]\ntext` delivery still finds
// the user record it typed.
const gap = '(?:\\s|\\\\[nrt])+';
const spacedNeedle = needle => new RegExp(needle.split(/(?:\\[nrt]|\s)+/u).map(escapeRe).join(gap), 'u');
export class SessionFollow {
  constructor({ home = homedir(), files, procRoot = '/proc', read = readFile,
    kill = (pid, signal) => process.kill(pid, signal), sleep = ms => new Promise(r => setTimeout(r, ms)),
    now = Date.now, waitMs = 10000 } = {}) {
    this.files = files ?? localFiles({ home });
    Object.assign(this, { home, procRoot, read, kill, sleep, now, waitMs });
    this.textMatches = new Map();
  }
  async describe(terminal, { skipProbe = false } = {}) {
    const row = lookupCli(terminal), cwd = terminal.foreground?.cwd ?? terminal.foreground_cwd ?? terminal.cwd;
    if (!row || !cwd || /^hc:[^/]+\//.test(terminal.pane_id)) return { cli: row?.cli ?? null, cwd: cwd ?? null, sessionId: null, sessionVerified: false, probeCandidates: [] };
    const valid = id => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id) ? id : null;
    const pid = terminal.foreground?.pid ?? terminal.foreground_pid;
    const processSession = row.cli === 'claude' ? await this.sessionIdOf(pid) : null;
    // Labels are written with the resume command before the process starts.
    let sessionId = valid(terminal.labels?.session);
    if (!sessionId) sessionId = resumeSessionId(row, terminal.foreground?.argv) ?? resumeSessionId(row, terminal.argv);
    if (!sessionId) sessionId = processSession;
    const sessionVerified = Boolean(sessionId);
    // A launch label alone does not prove which session a live account owns.
    const claudeAccount = row.cli === 'claude' && processSession && processSession === sessionId
      ? (await claudeProcessConfig(pid, this)).account : null;
    const probe = (sessionId || skipProbe) ? null : await row.probe({ home: this.home, cwd, startedAfterMs: terminal.created_ms ?? 0 });
    return { cli: row.cli, cwd, sessionId: sessionId ?? probe?.sessionId ?? null, sessionVerified, claudeAccount, sessionStartedAt: probe?.startedAt ?? null, probeCandidates: probe ? (probe.candidates ?? [probe]) : [] };
  }
// Text ft typed into its own pane appears verbatim in the CLI session file.
  // Matching that exact text attributes a probe candidate to the one binding
  // that sent it, which is what lets concurrent same-CLI same-cwd topics each
  // claim their own session. Identical texts stay unattributed.
  async sentTextMatch(candidate, inputs = []) {
    if (!candidate?.source) return false;
    const needles = inputs.filter(input => typeof input.prefix === 'string' && input.prefix.length >= 4)
      .map(input => JSON.stringify(input.prefix).slice(1, -1)).filter(Boolean);
    if (!needles.length) return false;
    try {
      const file = await open(candidate.source, 'r');
      try {
        const stat = await file.stat();
        const key = JSON.stringify([candidate.source, stat.size, stat.mtimeMs, needles]);
        if (this.textMatches.has(key)) return this.textMatches.get(key);
        const bytes = Buffer.alloc(4 * 1024 * 1024), { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        const raw = bytes.subarray(0, bytesRead).toString('utf8');
        const match = needles.some(needle => raw.includes(needle)) ||
          needles.some(needle => spacedNeedle(needle).test(raw));
        this.textMatches.set(key, match);
        if (this.textMatches.size > 128) this.textMatches.delete(this.textMatches.keys().next().value);
        return match;
      } finally { await file.close(); }
    } catch { return false; }
  }
  async hcCandidates(sessionId, { cli = null } = {}) {
    if (!this.backend?.backends?.has('hc')) return [];
    // Use the owning backend directly: an outage is not an empty process list.
    const terminals = await this.backend.backends.get('hc').list();
    const scoped = terminals.filter(terminal =>
      terminalInScope(terminal.pane_id, this.terminalScope) && !/^hc:[^/]+\//.test(terminal.pane_id)
    );
    // hcCandidates only accepts verified session identities or explicit session labels.
    // Skipping disk-wide session probes avoids scanning thousands of JSONL files per turn.
    const inspected = await Promise.all(scoped.map(async terminal => {
      if (cli && terminal.labels?.session !== sessionId) {
        const row = lookupCli(terminal);
        if (row && row.cli !== cli) return null;
      }
      const facts = await this.describe(terminal, { skipProbe: true });
      if ((!facts.sessionVerified || facts.sessionId !== sessionId) && terminal.labels?.session !== sessionId) return null;
      return {
        pid: this.backend.processOf(terminal),
        start: terminal.created_ms,
        terminalId: terminal.pane_id,
        sessionId,
        cli: facts.cli,
        ...(facts.claudeAccount ? { claudeAccount: facts.claudeAccount } : {}),
        hcIdentity: this.backend.identity(terminal),
      };
    }));
    return inspected.filter(Boolean);
  }
  // Only per-process cswap profiles count. Session PID records are transient;
  // callers persist the verified session/account association for later resume.
  async liveCswapSessions() {
    const result = [], seenPids = new Set();
    const roots = await claudeConfigRoots({ home: this.home, files: this.files, strict: true });
    for (const root of roots.slice(1)) {
      let entries;
      try { entries = await this.files.list(join(root, 'sessions')); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const entry of entries.filter(e => /^\d+\.json$/.test(e.name))) {
        const pid = Number(entry.name.slice(0, -5));
        if (seenPids.has(pid)) continue;
        try {
          const { sessionId } = JSON.parse(await this.files.readFile(join(root, 'sessions', entry.name)));
          const candidate = await this.process(pid, sessionId, false, true);
          if (candidate?.claudeAccount && terminalInScope(candidate.terminalId, this.terminalScope)) { result.push(candidate); seenPids.add(pid); }
        } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
      }
    }
    return result.sort((a, b) => b.start - a.start || b.pid - a.pid);
  }
  async sessionIdOf(pid) {
    try {
      if (!Number.isSafeInteger(pid) || pid <= 0) return null;
      const { configDir } = await claudeProcessConfig(pid, this);
      const { pid: savedPid, sessionId } = JSON.parse(await this.files.readFile(join(configDir, 'sessions', `${pid}.json`)));
      return savedPid === pid && typeof sessionId === 'string' && /^[a-zA-Z0-9_-]+$/.test(sessionId) ? sessionId : null;
    } catch { return null; }
  }
  async process(pid, sessionId, portable = true, strict = false) {
    try {
      if (!Number.isSafeInteger(pid) || pid <= 0 || typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) return null;
      const base = join(this.procRoot, String(pid));
      const start = async () => {
        const stat = await this.read(join(base, 'stat'), 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
        if (fields[0] === 'Z') return null;
        const value = Number(fields[19]); return Number.isSafeInteger(value) && value > 0 ? value : null;
      };
      const first = await start(); if (!first) return null;
      const env = Object.fromEntries((await this.read(join(base, 'environ'), 'utf8')).split('\0').filter(x => x.includes('='))
        .map(x => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)]; }));
      const { configDir, account } = claudeConfigFromEnv(env, this.home);
      const { pid: savedPid, sessionId: savedId } = JSON.parse(await this.files.readFile(join(configDir, 'sessions', `${pid}.json`)));
      if (savedPid !== pid || savedId !== sessionId || (await this.read(join(base, 'comm'), 'utf8')).trim() !== 'claude') return null;
      if (await start() !== first || (await this.read(join(base, 'comm'), 'utf8')).trim() !== 'claude') return null;
      return { pid, start: first, sessionId, cli: 'claude', ...(account ? { claudeAccount: account } : {}), terminalId: env.HC_TERMINAL_ID ? `hc:${env.HC_TERMINAL_ID}` : env.HERDR_PANE_ID ?? null };
    } catch (error) {
      if (strict && !['ENOENT', 'ESRCH'].includes(error.code)) throw error;
      return portable ? (await this.hcCandidates(sessionId)).find(p => p.pid === pid) ?? null : null;
    }
  }
  async candidates(sessionId, { cli = null } = {}) {
    const result = [], seenPids = new Set();
    const shouldScanClaudeProc = (!cli || cli === 'claude') && (process.platform !== 'win32' || this.procRoot !== '/proc');
    if (shouldScanClaudeProc) {
      for (const root of await claudeConfigRoots({ home: this.home, files: this.files })) {
        let entries;
        try { entries = await this.files.list(join(root, 'sessions')); } catch { entries = []; }
        for (const entry of entries.filter(e => /^\d+\.json$/.test(e.name))) {
          const pid = Number(entry.name.slice(0, -5));
          if (seenPids.has(pid)) continue;
          const candidate = await this.process(pid, sessionId, false);
          if (candidate && terminalInScope(candidate.terminalId, this.terminalScope)) { result.push(candidate); seenPids.add(pid); }
        }
      }
    }
    for (const candidate of await this.hcCandidates(sessionId, { cli })) {
      if (!result.some(p => p.terminalId === candidate.terminalId || p.pid === candidate.pid)) result.push(candidate);
    }
    const ordered = result.sort((a, b) => b.start - a.start || b.pid - a.pid);
    if (this.onCandidates) await this.onCandidates(ordered);
    return ordered;
  }
  terminal(candidate, terminals, backend) {
    // Remote terminals have remote /proc namespaces: never match local PIDs.
    const local = terminals.filter(t => !/^hc:[^/]+\//.test(t.pane_id));
    const byEnv = local.find(t => t.pane_id === candidate.terminalId);
    if (byEnv) {
      if (candidate.hcIdentity && backend.identity(byEnv).terminalId !== candidate.hcIdentity.terminalId) return null;
      const pid = backend.processOf(byEnv);
      if (pid && pid !== candidate.pid) return null;
      return byEnv;
    }
    return candidate.terminalId ? null : local.find(t => backend.processOf(t) === candidate.pid) ?? null;
  }
  async alive(candidate) {
    if (candidate.hcIdentity) {
      const terminal = await this.backend.get(candidate.terminalId).catch(error => {
        if (['terminal_finished', 'not_found'].includes(error.code)) return null;
        throw error;
      });
      return terminal && this.backend.identity(terminal).terminalId === candidate.hcIdentity.terminalId;
    }
    try {
      const stat = await this.read(join(this.procRoot, String(candidate.pid), 'stat'), 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
      return fields[0] !== 'Z' && Number(fields[19]) === candidate.start;
    } catch (error) {
      // Disappearing session metadata is not proof the process exited.
      return !['ENOENT', 'ESRCH'].includes(error.code);
    }
  }
  async terminate(older, winner, audit, stillCurrent = () => true) {
    // Audit intent before the final reads. Nothing asynchronous intervenes
    // between re-verification and kill; compare start time against PID reuse.
    await audit({ action: 'session_terminate_intent', pid: older.pid, winner_pid: winner.pid });
    const liveWinner = await this.process(winner.pid, winner.sessionId);
    const current = await this.process(older.pid, older.sessionId);
    if (!stillCurrent() || !liveWinner || liveWinner.start !== winner.start || liveWinner.terminalId !== winner.terminalId ||
        !current || current.start !== older.start || current.start >= liveWinner.start) return { pid: older.pid, outcome: 'unverified' };
    if (older.hcIdentity) {
      if (current.hcIdentity?.terminalId !== older.hcIdentity.terminalId || liveWinner.hcIdentity?.terminalId !== winner.hcIdentity?.terminalId)
        return { pid: older.pid, outcome: 'unverified' };
      const terminal = await this.backend.get(older.terminalId);
      if (!stillCurrent() || this.backend.identity(terminal).terminalId !== older.hcIdentity.terminalId) return { pid: older.pid, outcome: 'unverified' };
      await this.backend.close(older.terminalId);
    } else try { this.kill(older.pid, 'SIGTERM'); }
    catch (error) { return { pid: older.pid, outcome: error.code === 'ESRCH' ? 'ended' : 'failed' }; }
    await audit({ action: 'session_terminate', pid: older.pid, winner_pid: winner.pid,
      ...(older.hcIdentity ? { method: 'terminal.kill', terminal: older.terminalId } : { signal: 'SIGTERM' }) });
    const deadline = this.now() + this.waitMs;
    do {
      if (!await this.alive(older)) return { pid: older.pid, outcome: 'ended' };
      if (this.now() >= deadline) break;
      await this.sleep(Math.min(200, deadline - this.now()));
    } while (true);
    return { pid: older.pid, outcome: 'still_alive' };
  }
}
