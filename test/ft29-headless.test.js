// FT29: a Feishu topic with no live terminal is answered by the host's headless
// runner. Live terminals keep injection; without a runner nothing changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { SessionFollow } from '../src/session-follow.js';
import { Backends } from '../src/backends/index.js';
import { HcBackend } from '../src/backends/hc.js';
import { createBridge } from '../src/lib.js';
import { mockFeishu, message, eventually } from './helpers.js';

async function harness(t, { headless, mirrorMode = false, groupCli = 'pi' } = {}) {
  const home = await mkdtemp(new URL('../.test-ft29-', import.meta.url)), cwd = 'C:\\fixture\\project';
  let time = Date.now(), sequence = 0;
  const now = () => time, terminals = new Map(), calls = [], errors = [], audits = [], requests = [];
  const h = { home, cwd, calls, terminals, errors, audits, requests, onRun: () => {}, result: { sessionId: 'same' }, fail: null, gate: null };
  const create = (props = {}) => {
    const address = `t${++sequence}`, pid = 1000 + sequence;
    const terminal = { address, pid, created_ms: time + sequence, state: 'live', cwd, labels: {},
      foreground: { pid, name: 'cmd.exe', argv: ['cmd.exe', '/c', 'pi.CMD'], cwd },
      reported: true, status: { app: 'pi', state: 'done' }, output: '$ ready', ...props };
    terminals.set(address, terminal); return terminal;
  };
  const client = {
    async request(method, params, hello) {
      calls.push({ method, params }); hello?.({ core: { id: 'fixture-core' } });
      const terminal = terminals.get(params.terminal);
      if (method === 'terminal.list') return { terminals: [...terminals.values()] };
      if (method === 'terminal.run') {
        const term = create({ labels: params.labels, cwd: params.cwd, argv: ['cmd.exe', '/c', params.line], status: null, reported: false });
        await h.onRun(term);
        return term;
      }
      if (!terminal) throw Object.assign(new Error('absent'), { code: 'not_found' });
      if (method === 'terminal.get') return terminal;
      if (method === 'terminal.read') return { text: terminal.output };
      if (method === 'terminal.send' || method === 'terminal.keys') return { turn: 0 };
      if (method === 'terminal.kill') { terminal.state = 'finished'; return terminal; }
      throw new Error(method);
    },
    subscribe() { return () => {}; }, close() {}, async raw() {},
  };
  const dir = join(home, '.pi', 'agent', 'sessions', 'fixture');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'fixture_same.jsonl'), JSON.stringify({ type: 'session', id: 'same', cwd }) + '\n');
  const store = await new Store(join(home, 'state.json')).load(), feishu = mockFeishu(now);
  const backend = new Backends([new HcBackend(client)]);
  const follow = new SessionFollow({ home, procRoot: join(home, 'absent-proc'), now, sleep: async ms => { time += ms; } });
  const config = { chatIds: ['oc_test'], operatorOpenIds: ['ou_test'], mirrorMode, defaultCwd: cwd,
    groups: { oc_test: { project: 'ft29', cwd, cli: groupCli, instructionsFile: 'C:\\fixture\\SOUL.md' } } };
  const runner = headless === undefined ? {
    async run(req) {
      requests.push(structuredClone(req));
      if (h.gate) await h.gate;
      if (h.fail) throw h.fail;
      return h.result;
    },
  } : headless;
  const bridge = new Bridge({ backend, feishu, store, config, now, adapters: {}, sessionFollow: follow,
    audit: async record => { audits.push(record); }, onError: error => errors.push(error), headless: runner,
    wakeOptions: { timeoutMs: 1000, sleep: async ms => { time += ms; } } });
  await bridge.start({ timers: false });
  const binding = topicId => store.binding('oc_test', topicId);
  Object.assign(h, { store, feishu, bridge, binding, create, follow,
    advance(ms = 2000) { time += ms; },
    runs: () => calls.filter(c => c.method === 'terminal.run'),
    sends: () => calls.filter(c => c.method === 'terminal.send' || c.method === 'terminal.keys'),
    texts: () => feishu.calls.filter(c => c.type === 'reply' && typeof c.content === 'string').map(c => c.content),
    // Fixture steps run in legacy mode: they only build a bound, then dormant, topic.
    async openPane(paneId) {
      const mirror = bridge.mirror; bridge.mirror = false;
      await bridge.handle(message(`/t open ${paneId}`, `event-${paneId}`));
      bridge.mirror = mirror;
      const created = store.forPane(paneId);
      assert.ok(created, `topic for ${paneId}`);
      return created.topicId;
    },
    async dormant(topicId) {
      const paneId = binding(topicId).paneId;
      for (const terminal of terminals.values()) if (`hc:${terminal.address}` === paneId) terminal.state = 'finished';
      const mirror = bridge.mirror; bridge.mirror = false;
      time += 2000; await bridge.tick();
      bridge.mirror = mirror;
      assert.equal(binding(topicId).dormant, true);
    },
  });
  t.after(async () => { await bridge.stop(); await rm(home, { recursive: true, force: true }); });
  return h;
}

async function dormantTopic(t, options) {
  const h = await harness(t, options);
  h.create({ created_ms: 0 });
  const topicId = await h.openPane('hc:t1');
  await h.dormant(topicId);
  return { h, topicId, runsBefore: h.runs().length };
}

test('a headless-only engine (agy) topic is created dormant and answered headless; nothing is launched', async t => {
  for (const mirrorMode of [false, true]) {
    const h = await harness(t, { groupCli: 'agy', mirrorMode });
    await h.bridge.handle(message('你好 agy', `m-agy-${mirrorMode}`));
    await eventually(() => h.requests.length === 1, 'the agy turn reaches the host runner');
    const req = h.requests[0];
    assert.equal(req.cli, 'agy');
    assert.equal(req.cwd, h.cwd);
    assert.equal(req.sessionId, null);
    assert.equal(req.text, '你好 agy');
    assert.equal(h.runs().length, 0, 'no terminal is launched for agy');
    const topic = h.store.list().find(b => b.cli === 'agy');
    assert.ok(topic && topic.dormant, 'the agy topic stays dormant');
    await eventually(() => h.binding(topic.topicId).sessionId === 'same', 'the runner session is remembered');
    // A follow-up resumes that session, still without a terminal.
    await h.bridge.handle(message('继续', `m-agy-2-${mirrorMode}`, topic.topicId));
    await eventually(() => h.requests.length === 2, 'the follow-up reaches the host runner');
    assert.equal(h.requests[1].sessionId, 'same');
    assert.equal(h.requests[1].cli, 'agy');
    assert.equal(h.runs().length, 0);
    // A desktop open is refused instead of starting a terminal.
    await assert.rejects(h.bridge.wake.ensure(h.binding(topic.topicId), { desktop: true }), { code: 'headless_only' });
    assert.equal(h.runs().length, 0);
  }
});

test('an engine-less old topic in a headless-only group starts a fresh session instead of being refused', async t => {
  const h = await harness(t, { groupCli: 'agy', mirrorMode: true });
  await h.bridge.handle(message('first', 'm-old-root'));
  await eventually(() => h.requests.length === 1, 'root answered');
  const topic = h.store.list().find(b => b.cli === 'agy');
  // Shape of a legacy shell topic: no engine, no session, not a fresh launch.
  await h.store.update('oc_test', topic.topicId, { cli: null, sessionId: null, sessionSource: null, freshLaunch: false });
  await h.bridge.handle(message('old topic again', 'm-old-2', topic.topicId));
  await eventually(() => h.requests.length === 2, 'the old topic reaches the host runner');
  assert.equal(h.requests[1].cli, 'agy');
  assert.equal(h.requests[1].sessionId, null);
  assert.ok(!h.texts().some(text => text.includes('没有可靠的会话编号')));
  await eventually(() => h.binding(topic.topicId).sessionId === 'same' && h.binding(topic.topicId).cli === 'agy', 'session and engine remembered');
  assert.equal(h.runs().length, 0);
});

test('a dormant topic is answered headless with its own session, cli and cwd; nothing is launched', async t => {
  const { h, topicId, runsBefore } = await dormantTopic(t);
  await h.bridge.handle(message('继续上次的工作', 'm-dormant', topicId));
  assert.equal(h.requests.length, 1);
  const req = h.requests[0];
  assert.deepEqual({ ...req, instructionsFile: undefined }, { chatId: 'oc_test', topicId, cli: 'pi', cwd: h.cwd, sessionId: 'same',
    member: null, instructionsFile: undefined, model: null, text: '继续上次的工作', openId: 'ou_test' });
  assert.equal(h.runs().length, runsBefore, 'no hc terminal is created');
  assert.equal(h.sends().length, 0);
  const after = h.binding(topicId);
  assert.equal(after.dormant, true);
  assert.equal((after.queuedInputs ?? []).length, 0, 'the queue entry was claimed');
  assert.equal(after.wakePending, false);
  assert.ok(!h.texts().includes('正在唤醒…'));
  const record = h.audits.find(r => r.action === 'headless_turn');
  assert.ok(record && typeof record.hash === 'string');
  assert.ok(!JSON.stringify(h.audits).includes('继续上次'), 'audit carries a hash, never the text');
  // The periodic wake has nothing left to replay.
  h.advance(); await h.bridge.tick();
  assert.equal(h.requests.length, 1);
  assert.equal(h.runs().length, runsBefore);
});

test('ordinary replies adopt an unbound Feishu topic once and resume its session', async t => {
  const h = await harness(t, { groupCli: 'agy' });
  const root = 'report-root';
  const first = message('换一个配图', 'reply-1', root);
  await Promise.all([
    h.bridge.handle(first),
    h.bridge.handle(message('保留标题', 'reply-2', root)),
  ]);
  await h.bridge.handle(first);
  assert.deepEqual(h.requests.map(({ topicId, cli, cwd, text, sessionId }) => [topicId, cli, cwd, text, sessionId]), [
    [root, 'agy', h.cwd, first.text, null],
    [root, 'agy', h.cwd, '保留标题', h.result.sessionId],
  ]);
  assert.equal(h.binding(root).sessionId, h.result.sessionId);
  assert.equal(h.store.list().length, 1);
  assert.equal(h.runs().length, 0);
});

test('unbound replies keep standalone behavior and never adopt a slash command as input', async t => {
  for (const [opts, text] of [[{ headless: null }, 'hello'], [{}, '/resume']]) {
    const h = await harness(t, opts);
    await h.bridge.handle(message(text, 'reply-1', 'existing-root'));
    assert.equal(h.store.list().length, 0);
    assert.equal(h.requests.length, 0);
    assert.equal(h.runs().length, 0);
  }
});

test('a new root message in a default-CLI group runs a fresh headless session and saves its id', async t => {
  const h = await harness(t);
  h.result = { sessionId: 'fresh_42' };
  await h.bridge.handle(message('写一个脚本', 'root-new'));
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].sessionId, null);
  assert.equal(h.requests[0].cli, 'pi');
  assert.equal(h.requests[0].instructionsFile, 'C:\\fixture\\SOUL.md');
  assert.equal(h.requests[0].text, '写一个脚本');
  assert.equal(h.runs().length, 0);
  const binding = h.binding('root-new');
  assert.equal(binding.sessionId, 'fresh_42');
  assert.equal(binding.sessionSource, 'headless');
  assert.equal(binding.freshLaunch, false);
  // The next message continues that session.
  await h.bridge.handle(message('再改一下', 'root-new-2', 'root-new'));
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].sessionId, 'fresh_42');
  assert.equal(h.runs().length, 0);
});

test('an unsafe returned session id is ignored', async t => {
  const h = await harness(t);
  h.result = { sessionId: '../etc' };
  await h.bridge.handle(message('hello', 'root-unsafe'));
  assert.equal(h.requests.length, 1);
  assert.equal(h.binding('root-unsafe').sessionId, null);
});

test('/engine on a dormant topic switches the CLI and the next message runs it headless', async t => {
  const { h, topicId, runsBefore } = await dormantTopic(t);
  await h.bridge.handle(message('/engine codex', 'm-engine', topicId));
  assert.equal(h.runs().length, runsBefore);
  assert.equal(h.binding(topicId).cli, 'codex');
  h.result = { sessionId: 'codex_1' };
  await h.bridge.handle(message('hi codex', 'm-engine-2', topicId));
  assert.equal(h.requests.at(-1).cli, 'codex');
  assert.equal(h.requests.at(-1).sessionId, null);
  assert.equal(h.binding(topicId).sessionId, 'codex_1');
  assert.equal(h.runs().length, runsBefore);
});

test('a closed topic in mirror mode is answered headless and becomes an ordinary dormant topic', async t => {
  const { h, topicId, runsBefore } = await dormantTopic(t, { mirrorMode: true });
  await h.store.update('oc_test', topicId, { closed: true, closedReason: 'session_ended', closedAt: 1 });
  await h.bridge.handle(message('还在吗', 'm-closed', topicId));
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].sessionId, 'same');
  assert.ok(!h.texts().includes('会话已关闭。'));
  const after = h.binding(topicId);
  assert.equal(after.closed, false);
  assert.equal(after.closedReason, null);
  assert.equal(after.closedAt, null);
  assert.equal(h.runs().length, runsBefore);
  // Afterwards it behaves as a dormant topic: the next message is headless too.
  await h.bridge.handle(message('再来', 'm-closed-2', topicId));
  assert.equal(h.requests.length, 2);
  assert.ok(!h.texts().includes('会话已关闭。'));
});

test('a withdrawn topic stays completely silent', async t => {
  const { h, topicId } = await dormantTopic(t, { mirrorMode: true });
  await h.store.update('oc_test', topicId, { closed: true, closedReason: 'deleted', topicWithdrawn: true });
  const posted = h.feishu.calls.length;
  await h.bridge.handle(message('anyone?', 'm-withdrawn', topicId));
  h.advance(); await h.bridge.tick();
  assert.equal(h.requests.length, 0);
  assert.equal(h.feishu.calls.length, posted);
});

test('a failed headless run is reported in the topic, never silent, and not replayed', async t => {
  const { h, topicId } = await dormantTopic(t);
  h.fail = Object.assign(new Error('secret detail'), { code: 'agent_crashed' });
  await h.bridge.handle(message('do it', 'm-fail', topicId));
  assert.ok(h.texts().includes('后台回复失败（agent_crashed），这条消息没有被处理，请稍后重试。'));
  assert.ok(!h.texts().some(text => text.includes('secret detail')));
  assert.ok(h.audits.some(r => r.action === 'headless_failed'));
  assert.equal((h.binding(topicId).queuedInputs ?? []).length, 0);
  h.fail = null; h.advance(); await h.bridge.tick();
  assert.equal(h.requests.length, 1);
});

test('a session running in another terminal is refused and the runner is not called', async t => {
  const { h, topicId } = await dormantTopic(t);
  h.follow.candidates = async id => id === 'same' ? [{ pid: 4242, sessionId: 'same' }] : [];
  await h.bridge.handle(message('hello', 'm-live', topicId));
  assert.equal(h.requests.length, 0);
  assert.ok(h.texts().includes('该会话正在电脑上的另一个终端运行；请在电脑上继续，或关闭它后再从飞书发送。'));
});

test('a non-fresh topic without a session id is refused', async t => {
  const { h, topicId, runsBefore } = await dormantTopic(t);
  await h.store.update('oc_test', topicId, { sessionId: null, freshLaunch: false });
  await h.bridge.handle(message('hello', 'm-nosession', topicId));
  assert.equal(h.requests.length, 0);
  assert.ok(h.texts().includes('该话题没有可靠的会话编号，无法在后台续写；请在电脑上打开该会话。'));
  assert.equal(h.runs().length, runsBefore);
});

test('raw text and keys to a dormant topic get a notice instead of a launch', async t => {
  const { h, topicId, runsBefore } = await dormantTopic(t);
  await h.bridge.handle(message('/t raw abc', 'm-raw', topicId));
  await h.bridge.handle(message('/t k enter', 'm-keys', topicId));
  assert.equal(h.requests.length, 0);
  assert.equal(h.runs().length, runsBefore);
  assert.equal(h.texts().filter(text => text === '终端未打开，按键无法发送；请在电脑上打开该话题。').length, 2);
  assert.equal((h.binding(topicId).queuedInputs ?? []).length, 0);
});

test('openTopic waits for an in-flight headless run, then resumes the session in a terminal', async t => {
  const { h, topicId } = await dormantTopic(t, { mirrorMode: true });
  const order = [];
  let release;
  h.gate = new Promise(resolve => { release = resolve; });
  h.onRun = terminal => { order.push('launch'); terminal.reported = true; terminal.status = { app: 'pi', state: 'done' }; };
  await h.store.update('oc_test', topicId, { closed: true, closedReason: 'session_ended', closedAt: 1 });
  const turn = h.bridge.headlessTurn(h.binding(topicId), 'long task', { openId: 'ou_test' }).then(() => order.push('turn'));
  await eventually(() => h.requests.length === 1 && h.bridge.headlessRuns.has(topicId), 'headless run in flight');
  const opened = h.bridge.openTopic(topicId);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(order, [], 'nothing launches while the headless run is in flight');
  release();
  const result = await opened; await turn;
  assert.deepEqual(order, ['turn', 'launch']);
  assert.match(h.runs().at(-1).params.line, /^pi --session same$/);
  const after = h.binding(topicId);
  assert.equal(result.paneId, after.paneId);
  assert.equal(after.dormant, false);
  assert.equal(after.closed, false);
  // A live terminal keeps the injection path.
  const sends = h.sends().length;
  await h.bridge.handle(message('typed into the pane', 'm-live-pane', topicId));
  assert.equal(h.requests.length, 1);
  assert.ok(h.sends().length > sends);
});

test('a wake target left by a timed-out desktop open is adopted once ready, and the queue drains into it', async t => {
  const { h, topicId } = await dormantTopic(t, { mirrorMode: true });
  const live = h.create();
  const pane = await h.bridge.backend.get(`hc:${live.address}`);
  await h.store.update('oc_test', topicId, { wakePending: true,
    wakeTarget: { paneId: pane.pane_id, identity: h.bridge.backend.identity(pane) },
    wakeAttempt: { phase: 'started', at: 1 },
    queuedInputs: [{ id: 'q-1', type: 'input', text: 'queued while waking' }] });
  const sends = h.sends().length;
  await h.bridge.wake.tick(h.binding(topicId));
  await eventually(() => h.sends().length > sends, 'queued input reaches the adopted terminal');
  const after = h.binding(topicId);
  assert.equal(after.paneId, pane.pane_id);
  assert.equal(after.dormant, false);
  assert.equal(after.wakePending, false);
  assert.equal((after.queuedInputs ?? []).length, 0);
  assert.equal(h.requests.length, 0, 'a live terminal is never bypassed by a headless run');
});

test('a wake target that is not ready yet is left waiting, not closed', async t => {
  const { h, topicId } = await dormantTopic(t, { mirrorMode: true });
  const starting = h.create({ status: { app: 'pi', state: 'working' } });
  const pane = await h.bridge.backend.get(`hc:${starting.address}`);
  await h.store.update('oc_test', topicId, { wakePending: true,
    wakeTarget: { paneId: pane.pane_id, identity: h.bridge.backend.identity(pane) },
    queuedInputs: [{ id: 'q-2', type: 'input', text: 'wait for me' }] });
  await h.bridge.wake.tick(h.binding(topicId));
  const after = h.binding(topicId);
  assert.equal(after.wakePending, true);
  assert.equal(after.closed ?? false, false);
  assert.equal((after.queuedInputs ?? []).length, 1);
  assert.equal(h.requests.length, 0);
});

test('without a headless runner a dormant topic still wakes by launching a terminal', async t => {
  const { h, topicId, runsBefore } = await dormantTopic(t, { headless: null });
  assert.equal(h.bridge.headless, null);
  h.onRun = terminal => { terminal.reported = true; terminal.status = { app: 'pi', state: 'done' }; };
  await h.bridge.handle(message('wake up', 'm-legacy', topicId));
  assert.equal(h.requests.length, 0);
  assert.equal(h.runs().length, runsBefore + 1);
  assert.ok(h.texts().includes('正在唤醒…'));
});

test('a runner without run() is ignored', async t => {
  const h = await harness(t, { headless: {} });
  assert.equal(h.bridge.headless, null);
});

test('createBridge accepts the headless option', () => {
  const transport = { async send() {}, async reply() {}, async patch() {}, async getMessage() { return {}; } };
  for (const headless of [undefined, {}, { run: async () => ({}) }]) {
    const bridge = createBridge({ config: {}, transport, registry: { get: () => null, list: () => [] },
      backends: {}, storeFile: 'unused-state.json', auditFile: 'unused-audit.jsonl', headless });
    assert.equal(typeof bridge.open, 'function');
  }
});

test('/engine includes agy when headless is enabled, works in unbound topics, and /model follows the selected engine', async t => {
  const modelCalls = [];
  const h = await harness(t, { groupCli: 'codex' });
  h.bridge.onModelCommand = async req => {
    modelCalls.push(req);
    return `card-${modelCalls.length}`;
  };
  // 1. /engine in an unbound topic still renders an interactive card with agy included.
  await h.bridge.handle(message('/engine', 'm-eng-unbound', 'unbound-root'));
  const card = h.store.data.actionCards.find(c => c.kind === 'engine');
  assert.ok(card, 'engine action card created for unbound topic');
  const sentCard = h.feishu.calls.find(c => c.type === 'reply' && c.id === card.messageId);
  const cardJson = JSON.stringify(sentCard.content);
  for (const cli of ['claude', 'codex', 'pi', 'agy']) {
    assert.ok(cardJson.includes(`"key":"engine:${cli}"`), `expected button engine:${cli}`);
  }
  // 2. Clicking engine:agy switches the group default to agy without launching a terminal.
  await h.bridge.handle({
    kind: 'button', eventId: 'ev-btn-agy', chatId: 'oc_test', openId: 'ou_test',
    topicId: card.topicId, messageId: card.messageId, nonce: card.nonce, key: 'engine:agy',
  });
  assert.equal(h.store.data.groupEngines.oc_test, 'agy');
  assert.equal(h.runs().length, 0);
  // 3. /model follows the active engine (agy).
  await h.bridge.handle(message('/model', 'm-model-agy', 'unbound-root'));
  assert.equal(modelCalls.at(-1).engine, 'agy');
  const agyModelCardId = 'card-1';
  // 4. Switching engine to codex updates groupEngines, invalidates old agy model card, and /model now follows codex.
  await h.bridge.handle(message('/engine codex', 'm-eng-codex', 'unbound-root'));
  assert.equal(h.store.data.groupEngines.oc_test, 'codex');
  await h.bridge.handle({
    kind: 'button', eventId: 'ev-stale-model', chatId: 'oc_test', openId: 'ou_test',
    topicId: 'unbound-root', messageId: agyModelCardId, settingsCommand: '/provider native',
  });
  assert.ok(h.texts().some(txt => txt.includes('话题引擎已更改')));
  await h.bridge.handle(message('/model', 'm-model-codex', 'unbound-root'));
  assert.equal(modelCalls.at(-1).engine, 'codex');
  assert.equal(h.runs().length, 0);
});

test('/engine agy on a dormant topic switches to agy headless without launching a terminal', async t => {
  const { h, topicId, runsBefore } = await dormantTopic(t);
  await h.bridge.handle(message('/engine agy', 'm-eng-agy-dormant', topicId));
  assert.equal(h.binding(topicId).cli, 'agy');
  assert.equal(h.store.data.groupEngines.oc_test, 'agy');
  assert.equal(h.runs().length, runsBefore);
  h.result = { sessionId: 'agy_1' };
  await h.bridge.handle(message('hi agy', 'm-agy-turn', topicId));
  assert.equal(h.requests.at(-1).cli, 'agy');
  assert.equal(h.requests.at(-1).sessionId, null);
  assert.equal(h.binding(topicId).sessionId, 'agy_1');
  assert.equal(h.runs().length, runsBefore);
});
