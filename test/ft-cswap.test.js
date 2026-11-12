import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionFollow } from '../src/session-follow.js';
import { ClaudeTranscript, projectDirectory } from '../src/transcripts/claude.js';
import { probeClaude } from '../src/cli-table.js';
import { currentClaudeAccount, inheritedClaudeAccount } from '../src/claude-account.js';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { Wake } from '../src/wake.js';
import { Reap } from '../src/reap.js';
import { harness, message } from './helpers.js';

async function processFixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'ft-cswap-')), procRoot = join(home, 'proc');
  t.after(() => rm(home, { recursive: true, force: true }));
  const configDir = join(home, '.local', 'share', 'claude-swap', 'sessions', '1-fixture');
  const pid = 124, cwd = join(home, 'project'), sid = 'fixture-session';
  await mkdir(join(configDir, 'sessions'), { recursive: true });
  await mkdir(join(configDir, 'projects', projectDirectory(cwd)), { recursive: true });
  await mkdir(join(procRoot, String(pid)), { recursive: true });
  await writeFile(join(configDir, 'sessions', `${pid}.json`), JSON.stringify({ pid, cwd, sessionId: sid }));
  await writeFile(join(configDir, 'projects', projectDirectory(cwd), `${sid}.jsonl`), '{}\n');
  await writeFile(join(procRoot, String(pid), 'comm'), 'claude\n');
  await writeFile(join(procRoot, String(pid), 'environ'), `CLAUDE_CONFIG_DIR=${configDir}\0HC_TERMINAL_ID=tfixture\0`);
  await writeFile(join(procRoot, String(pid), 'stat'), `${pid} (claude) S ${Array(18).fill('0').join(' ')} 123\n`);
  const pane = { pane_id: 'hc:tfixture', agent: 'claude', created_ms: 1, foreground: { pid, cwd, argv: ['claude'] } };
  const follow = new SessionFollow({ home, procRoot });
  follow.backend = { backends: new Map([['hc', { list: async () => [pane] }]]),
    processOf: term => term.foreground.pid, identity: term => ({ terminalId: term.pane_id }) };
  return { home, procRoot, configDir, pid, cwd, sid, pane, follow };
}

test('a live Claude with pid metadata only in cswap is verified and scanned', async t => {
  const f = await processFixture(t);
  const facts = await f.follow.describe(f.pane);
  assert.equal(facts.sessionId, f.sid); assert.equal(facts.sessionVerified, true); assert.equal(facts.claudeAccount, 1);
  const candidates = await f.follow.candidates(f.sid);
  assert.equal(candidates.length, 1); assert.equal(candidates[0].terminalId, f.pane.pane_id);
  assert.equal(candidates[0].claudeAccount, 1);
  assert.equal((await probeClaude({ home: f.home, cwd: f.cwd })).sessionId, f.sid);
  const adapter = new ClaudeTranscript({ home: f.home, procRoot: f.procRoot });
  assert.equal(await adapter.locate(f.pane), join(f.configDir, 'projects', projectDirectory(f.cwd), `${f.sid}.jsonl`));
});

test('account inheritance prefers the session record, then the newest live cswap process, then status', async () => {
  let statusCalls = 0, scans = 0;
  const status = async () => { statusCalls++; return 9; };
  const follow = { liveCswapSessions: async () => { scans++; return [{ claudeAccount: 2, start: 200 }, { claudeAccount: 1, start: 100 }]; } };
  assert.equal(await inheritedClaudeAccount({ sessionId: 'saved', savedAccounts: { saved: 1 }, follow, status }), 1);
  assert.equal(scans, 0); assert.equal(statusCalls, 0);
  assert.equal(await inheritedClaudeAccount({ sessionId: 'unknown', savedAccounts: {}, follow, status }), 2);
  assert.equal(statusCalls, 0);
  assert.equal(await inheritedClaudeAccount({ savedAccounts: {}, follow: { liveCswapSessions: async () => [] }, status }), 9);
  assert.equal(statusCalls, 1);
  await assert.rejects(inheritedClaudeAccount({ follow: { liveCswapSessions: async () => [] }, status: async () => { throw new Error('unavailable'); } }));
});

test('live cswap scan ignores other profiles and orders verified processes by start time', async t => {
  const f = await processFixture(t), other = join(f.home, 'other-profile'), second = join(f.home, '.local', 'share', 'claude-swap', 'sessions', '2-fixture');
  for (const [pid, root, start] of [[125, second, 456], [126, other, 789]]) {
    await mkdir(join(root, 'sessions'), { recursive: true }); await mkdir(join(f.procRoot, String(pid)), { recursive: true });
    await writeFile(join(root, 'sessions', `${pid}.json`), JSON.stringify({ pid, cwd: f.cwd, sessionId: `session-${pid}` }));
    await writeFile(join(f.procRoot, String(pid), 'comm'), 'claude\n');
    await writeFile(join(f.procRoot, String(pid), 'environ'), `CLAUDE_CONFIG_DIR=${root}\0HC_TERMINAL_ID=t${pid}\0`);
    await writeFile(join(f.procRoot, String(pid), 'stat'), `${pid} (claude) S ${Array(18).fill('0').join(' ')} ${start}\n`);
  }
  const live = await f.follow.liveCswapSessions();
  assert.deepEqual(live.map(x => x.claudeAccount), [2, 1]);
  assert.deepEqual(live.map(x => x.pid), [125, 124]);
});

test('a stale launch label cannot attribute the running account to a different session', async t => {
  const f = await processFixture(t); f.pane.labels = { session: 'stale-session' };
  const facts = await f.follow.describe(f.pane);
  assert.equal(facts.sessionId, 'stale-session'); assert.equal(facts.claudeAccount, null);
});

test('an unreadable live-process scan fails closed instead of falling back to status', async t => {
  const f = await processFixture(t), read = f.follow.read; let statusCalls = 0;
  f.follow.read = async (path, ...rest) => {
    if (path === join(f.procRoot, String(f.pid), 'environ')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return read(path, ...rest);
  };
  await assert.rejects(inheritedClaudeAccount({ follow: f.follow, status: async () => { statusCalls++; return 2; } }), { code: 'EACCES' });
  assert.equal(statusCalls, 0);
});

test('verified live session accounts persist per session without rewriting unchanged state', async t => {
  const f = await processFixture(t), store = await new Store(join(f.home, 'state.json')).load();
  const b = Object.create(Bridge.prototype); Object.assign(b, { store, sessionFollow: f.follow });
  f.follow.onCandidates = candidates => b.recordCswapSessions(candidates);
  await f.follow.candidates(f.sid); assert.equal(store.data.claudeAccounts[f.sid], 1);
  const reloaded = await new Store(store.file).load(); assert.equal(reloaded.data.claudeAccounts[f.sid], 1);
  store.transaction = async () => { throw new Error('unchanged state must not be written'); };
  await b.recordCswapSessions();
});

test('current account comes only from cswap status and an unavailable account is rejected', async () => {
  const calls = [];
  const run = async (cmd, args) => { calls.push({ cmd, args }); return { stdout: JSON.stringify({ schemaVersion: 1, active: { number: 2, managed: true, usageStatus: 'ok' } }) }; };
  assert.equal(await currentClaudeAccount('/fixture/cswap', { run }), 2);
  assert.deepEqual(calls, [{ cmd: '/fixture/cswap', args: ['status', '--json'] }]);
  await assert.rejects(currentClaudeAccount('/fixture/cswap', { run: async () => ({ stdout: JSON.stringify({ schemaVersion: 1, active: { number: 2, managed: true, usageStatus: 'no_credentials' } }) }) }));
  await assert.rejects(currentClaudeAccount('/fixture/cswap', { run: async () => { throw new Error('private detail'); } }));
});

async function wakeFixture(t, candidates = []) {
  const dir = await mkdtemp(join(tmpdir(), 'ft-cswap-wake-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await new Store(join(dir, 'state.json')).load();
  await store.bind({ chatId: 'c', topicId: 't', paneId: 'hc:old', generation: 'g', identity: { terminalId: 'old' },
    cli: 'claude', cwd: dir, sessionId: 'fixture-session', dormant: true, queuedInputs: [] });
  const calls = [], replies = [], runtime = new Map();
  const term = { pane_id: 'hc:existing', terminal_id: 'existing', status: { state: 'blocked' } };
  const backend = { list: async () => candidates.length ? [term] : [], create: async (command, cwd) => { calls.push({ command, cwd }); return term; } };
  const bridge = { store, config: { claudeCswapPath: '/fixture/cswap' }, now: Date.now, stopped: false, runtime,
    currentClaudeAccount: async () => 2, sessionFollow: { candidates: async () => candidates, terminal: () => term },
    backend: { backends: new Map([['hc', backend]]), identity: () => ({ terminalId: 'existing' }), get: async () => term },
    updateGeneration: async (binding, patch) => store.update(binding.chatId, binding.topicId, patch),
    sameGeneration: (a, b) => a?.generation === b?.generation,
    registry: { get: () => ({}) }, feishu: { reply: async (_topic, text) => replies.push(text) },
    tree: { parent: () => null }, state: () => ({}), notifyTerminal: () => {} };
  return { store, bridge, calls, replies, term, wake: new Wake(bridge) };
}

test('wake emits content-free timing for queued terminal startup', async t => {
  const h=await wakeFixture(t),phases=[];h.bridge.traceQueuedPhase=(_topic,phase)=>phases.push(phase);
  await h.wake.ensure(h.store.list()[0],{wait:false,card:false});
  assert.deepEqual(phases,['wake_started','wake_terminal_created']);
});

test('resume uses the current cswap account and never launches bare Claude', async t => {
  const h = await wakeFixture(t);
  await h.wake.ensure(h.store.list()[0], { wait: false, card: false });
  assert.equal(h.calls.length, 1);
  assert.match(h.calls[0].command, /cswap["']? run 2 -- --resume fixture-session/);
});

test('resume launches with its recorded account rather than the global default', async t => {
  const h = await wakeFixture(t);
  await h.store.transaction(data => { data.claudeAccounts = { 'fixture-session': 1 }; });
  h.bridge.currentClaudeAccount = async () => { throw new Error('global status must not be used'); };
  await h.wake.ensure(h.store.list()[0], { wait: false, card: false });
  assert.equal(h.calls.length, 1); assert.match(h.calls[0].command, /cswap["']? run 1 -- --resume fixture-session/);
});

test('a new session inherits the account of the most recently started live cswap process', async t => {
  const h = await wakeFixture(t);
  await h.store.update('c', 't', { sessionId: null, freshLaunch: true });
  h.bridge.sessionFollow.liveCswapSessions = async () => [{ claudeAccount: 1, start: 20 }, { claudeAccount: 2, start: 10 }];
  h.bridge.currentClaudeAccount = async () => { throw new Error('global status must not be used'); };
  await h.wake.ensure(h.store.list()[0], { wait: false, card: false });
  assert.equal(h.calls.length, 1); assert.match(h.calls[0].command, /cswap["']? run 1 --$/);
});

test('a new session also launches through the current cswap account', async t => {
  const h = await wakeFixture(t);
  await h.store.update('c', 't', { sessionId: null, freshLaunch: true });
  await h.wake.ensure(h.store.list()[0], { wait: false, card: false });
  assert.equal(h.calls.length, 1); assert.match(h.calls[0].command, /cswap["']? run 2 --$/);
});

test('a direct Claude start preserves its command when account selection fails', async t => {
  const h = await harness(t);
  h.bridge.config.claudeCswapPath = '/fixture/cswap';
  h.bridge.currentClaudeAccount = async () => { throw new Error('no credentials'); };
  h.bridge.sessionFollow.liveCswapSessions = async () => [];
  await h.bridge.handle(message('claude --verbose', 'launch-unavailable'));
  const saved = h.store.data.pendingClaudeLaunches;
  assert.equal(saved?.length, 1); assert.equal(saved[0].text, 'claude --verbose');
  assert.ok(h.feishu.calls.some(call => call.type === 'reply' && String(call.content).includes('已保留')));
});

test('a verified process in a cswap-only pid directory is reused without a terminal launch', async t => {
  const f = await processFixture(t), h = await wakeFixture(t);
  await h.store.update('c', 't', { sessionId: f.sid });
  f.pane.status = { state: 'blocked' };
  h.bridge.sessionFollow = f.follow;
  h.bridge.backend.backends.get('hc').list = async () => [f.pane];
  h.bridge.backend.identity = () => ({ terminalId: f.pane.pane_id });
  h.bridge.backend.processOf = term => term.foreground.pid;
  h.bridge.backend.get = async () => f.pane;
  await h.wake.ensure(h.store.list()[0], { wait: false, card: false });
  assert.equal(h.calls.length, 0); assert.equal(h.store.list()[0].wakeTarget.paneId, f.pane.pane_id);
});

test('a process appearing while cswap status is read prevents a competing resume', async t => {
  const h = await wakeFixture(t); let scans = 0;
  h.bridge.sessionFollow.candidates = async () => ++scans === 1 ? [] : [{ pid: 124, start: 123, terminalId: 'hc:existing' }];
  await h.wake.ensure(h.store.list()[0], { wait: false, card: false });
  assert.equal(scans, 2); assert.equal(h.calls.length, 0);
});

test('a status failure keeps the input and never starts a terminal', async t => {
  const h = await wakeFixture(t); h.bridge.currentClaudeAccount = async () => { throw new Error('private detail'); };
  const queued = [{ id: 'pending-input', type: 'input', text: 'keep this input' }];
  await h.store.update('c', 't', { queuedInputs: queued });
  await h.wake.ensure(h.store.list()[0], { wait: false, card: false });
  assert.equal(h.calls.length, 0); assert.deepEqual(h.store.binding('c', 't').queuedInputs, queued);
  assert.ok(h.replies.some(x => x.includes('无法读取当前 Claude 账号')));
});

test('an existing session candidate prevents another launch', async t => {
  const h = await wakeFixture(t, [{ pid: 124, start: 123, terminalId: 'hc:existing' }]);
  await h.wake.ensure(h.store.list()[0], { wait: false, card: false });
  assert.equal(h.calls.length, 0); assert.equal(h.store.list()[0].wakeTarget.paneId, 'hc:existing');
});

test('idle reap refuses to touch a Claude session with multiple live processes', async t => {
  const h = await wakeFixture(t); let inspected = 0, warned = 0;
  const record = { paneId: 'hc:old', terminalId: 'old', cli: 'claude', sessionId: 'fixture-session' };
  await h.store.transaction(data => { data.reaps = [record]; });
  h.bridge.sessionFollow.candidates = async () => [{ pid: 1, start: 1 }, { pid: 2, start: 2 }];
  h.bridge.wake = { warnDuplicate: async () => { warned++; } };
  await new Reap(h.bridge).finish(record, { inspect: async () => { inspected++; } });
  assert.equal(warned, 1); assert.equal(inspected, 0); assert.deepEqual(h.store.data.reaps, []);
});

test('duplicate live sessions warn and never launch or kill', async t => {
  const h = await wakeFixture(t, [{ pid: 1, start: 1 }, { pid: 2, start: 2 }]);
  await h.wake.ensure(h.store.list()[0], { wait: false, card: false });
  assert.equal(h.calls.length, 0); assert.ok(h.replies.some(x => x.includes('多个 Claude 进程')));
});
