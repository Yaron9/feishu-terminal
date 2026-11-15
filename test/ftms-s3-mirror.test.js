import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { Backends } from '../src/backends/index.js';
import { HcBackend } from '../src/backends/hc.js';
import { mockFeishu, message } from './helpers.js';

// S3 (mirror): one topic per hc Claude session; retitle "（已关闭）" when the
// session ends; never mirror a non-Claude pane; no wake, no close.

async function harness(t) {
  const root = await mkdtemp(new URL('../.test-s3-', import.meta.url));
  let time = 1_000_000;
  const now = () => time;
  const calls = [], panes = new Map();
  let sequence = 0;
  const makePane = (props = {}) => {
    const address = `t${++sequence}`, pid = 5000 + sequence;
    const pane = { address, pane_id: `hc:${address}`, terminal_id: `hc:core:${address}:1:${pid}`, pid, cwd: root,
      created_ms: sequence, turn: 0, status_ms: time, state: 'live', reported: true,
      agent: 'claude-code', status: { app: 'claude', state: 'idle' }, title: '', output: '❯ ',
      foreground: { pid, name: 'claude', cwd: root }, labels: { source: 'feishu-terminal' }, ...props };
    panes.set(address, pane);
    return pane;
  };
  const client = {
    async request(method, params, hello) {
      calls.push({ method, params }); hello?.({ core: { id: 'fixture-core' } });
      if (method === 'terminal.list') return { terminals: [...panes.values()] };
      const pane = panes.get(String(params?.terminal ?? '').replace(/^hc:/, ''));
      if (!pane) throw Object.assign(new Error('gone'), { code: 'not_found' });
      if (method === 'terminal.get') return pane;
      if (method === 'terminal.read') return { text: pane.output };
      if (method === 'terminal.kill') { pane.state = 'finished'; return {}; }
      if (method === 'terminal.send' || method === 'terminal.keys') return { turn: ++pane.turn };
      throw new Error('unexpected ' + method);
    },
    subscribe() { return () => {}; }, close() {},
  };
  const backend = new Backends([new HcBackend(client)]);
  const store = await new Store(join(root, 'state.json')).load();
  const feishu = mockFeishu(now);
  const config = { chatIds: ['oc_test'], operatorOpenIds: ['ou_test'], defaultCwd: root, mirrorMode: true };
  const bridge = new Bridge({ backend, feishu, store, config, now, adapters: {}, audit: async () => {}, onError: () => {} });
  await bridge.start({ timers: false });
  t.after(async () => { await bridge.stop(); await rm(root, { recursive: true, force: true }); });
  return { root, calls, panes, store, feishu, bridge, now, makePane, advance(ms) { time += ms; },
    roots: () => feishu.calls.filter(c => c.type === 'send'),
    patches: () => feishu.calls.filter(c => c.type === 'patch'),
    notices: () => feishu.calls.filter(c => c.type === 'reply' && typeof c.content === 'string') };
}

test('a new Claude session opens exactly one topic titled with its session name', async t => {
  const h = await harness(t);
  h.makePane({ title: '手机端延迟与截断' });
  await h.bridge.tick();
  const roots = h.roots();
  assert.equal(roots.length, 1, 'one topic for the new Claude session');
  assert.equal(roots[0].content?.header?.title?.content ?? roots[0].text?.header?.title?.content, '手机端延迟与截断');
  await h.bridge.tick();
  assert.equal(h.roots().length, 1, 'the same session is never mirrored twice');
});

test('a session without a name falls back to its hc address; shell panes are ignored', async t => {
  const h = await harness(t);
  h.makePane({ title: '', agent: 'bash', status: { app: 'bash', state: 'idle' },
    foreground: { pid: 6001, name: 'bash', cwd: h.root } });
  await h.bridge.tick();
  assert.equal(h.roots().length, 0, 'bash panes never get a topic');
  h.makePane({ title: '' });
  h.advance(6000);
  await h.bridge.tick();
  const roots = h.roots();
  assert.equal(roots.length, 1);
  assert.equal(roots[0].text?.header?.title?.content ?? roots[0].content?.header?.title?.content, 't2',
    'an unnamed session is titled with its hc address');
});

test('an ended session gets （已关闭） in its root title and pushes stop', async t => {
  const h = await harness(t);
  const pane = h.makePane({ title: 'B03 lead' });
  await h.bridge.tick();
  const binding = h.store.forPane(pane.pane_id);
  pane.state = 'finished';
  h.advance(10000);
  await h.bridge.tick();
  const closed = h.store.forPane(pane.pane_id);
  assert.equal(closed.closed, true, 'the binding is closed when the session ends');
  assert.ok(closed.sessionTitle.endsWith('（已关闭）'));
  const patched = h.patches().at(-1);
  assert.ok(JSON.stringify(patched.card).includes('B03 lead（已关闭）'), 'root card is retitled in place');
  const before = h.feishu.calls.length;
  await h.bridge.tick();
  assert.equal(h.feishu.calls.length, before, 'a closed topic receives no further pushes');
  await h.bridge.handle(message('还在吗', 'm1', binding.topicId));
  const notices = h.notices().filter(c => c.content.includes('会话已关闭'));
  assert.equal(notices.length, 1, 'and answers its user exactly once');
  assert.equal(h.calls.filter(c => c.method === 'terminal.kill').length, 0);
});

test('a transient non-Claude read does not close a live session, two scans 10 s apart do', async t => {
  const h = await harness(t);
  const pane = h.makePane({ title: 'Flaky' });
  await h.bridge.tick();
  const binding = h.store.forPane(pane.pane_id);
  assert.ok(binding, 'the topic was opened');
  // One moment where the CLI is not recognised: nothing may close.
  const realAgent = pane.agent;
  pane.agent = 'bash'; pane.status = { app: 'bash', state: 'idle' };
  h.advance(6000); await h.bridge.tick();
  assert.equal(h.store.forPane(pane.pane_id).closed ?? false, false, 'one flash is not an exit');
  pane.agent = realAgent; pane.status = { app: 'claude', state: 'idle' };
  h.advance(6000); await h.bridge.tick();
  assert.equal(h.store.forPane(pane.pane_id).closed ?? false, false, 'recovery clears the miss');
  // Sustained non-Claude for more than the debounce window: closed.
  pane.agent = 'bash'; pane.status = { app: 'bash', state: 'idle' };
  h.advance(6000); await h.bridge.tick();
  h.advance(12000); await h.bridge.tick();
  assert.equal(h.store.forPane(pane.pane_id).closed, true, 'a sustained non-Claude pane is closed');
});

test('an ended pane closes at once and a user-root topic is closed without a new message', async t => {
  const h = await harness(t);
  const pane = h.makePane({ title: 'User topic' });
  await h.bridge.tick();
  const binding = h.store.forPane(pane.pane_id);
  // Pretend this topic began from the user's own message: no card to retitle.
  await h.store.update(binding.chatId, binding.topicId, { topicRoot: { type: 'user', text: 'hi' } });
  const patchesBefore = h.patches().length;
  const sendsBefore = h.feishu.calls.length;
  pane.state = 'finished';
  h.advance(6000); await h.bridge.tick();
  const closed = h.store.forPane(pane.pane_id);
  assert.equal(closed.closed, true, 'an ended pane closes on the first scan');
  assert.equal(h.patches().length, patchesBefore, 'no title patch for a user-root topic');
  assert.equal(h.feishu.calls.length, sendsBefore, 'and nothing is posted into it');
});

test('resuming an old session in a new pane opens a new topic', async t => {
  const h = await harness(t);
  const first = h.makePane({ title: 'Original' });
  await h.bridge.tick();
  const old = h.store.forPane(first.pane_id);
  // The old pane ends, then the user resumes the same session in a new pane.
  first.state = 'finished';
  const second = h.makePane({ title: 'Resumed' });
  h.bridge.sessionFollow = { describe: async () => ({ sessionId: 'sess-1', sessionVerified: true }) };
  await h.store.update(old.chatId, old.topicId, { sessionId: 'sess-1' });
  h.advance(6000); await h.bridge.tick();
  const titles = h.roots().map(c => (c.text ?? c.content)?.header?.title?.content);
  assert.ok(titles.includes('Resumed'), 'the new pane gets its own topic');
  assert.equal(h.store.forPane(first.pane_id).closed, true, 'the old topic stays closed');
  // Same session in two *live* panes stays one topic: only a live duplicate is skipped.
  h.makePane({ title: 'Duplicate of live' });
  h.advance(6000); await h.bridge.tick();
  assert.equal(h.roots().filter(c => (c.text ?? c.content)?.header?.title?.content === 'Duplicate of live').length, 0,
    'a live duplicate of the same session is not mirrored again');
});

test('the startup sweep closes stale Claude bindings without a single PATCH', async t => {
  const h = await harness(t);
  // 30 pre-existing dormant Claude bindings whose panes are long gone.
  for (let i = 0; i < 30; i += 1) {
    await h.store.bind({ chatId: 'oc_test', topicId: 'old' + i, paneId: 'hc:gone' + i, identity: { terminalId: 'hc:gone:' + i },
      cli: 'claude', cwd: h.root, dormant: true, sessionTitle: 'old ' + i,
      topicRoot: { type: 'interactive', text: 'old ' + i, publishedTitle: 'old ' + i } });
  }
  await h.bridge.tick();
  const bindings = h.store.list().filter(b => b.topicId.startsWith('old'));
  assert.equal(bindings.every(b => b.closed === true), true, 'every stale binding is closed');
  assert.equal(bindings.every(b => b.closedReason === 'pre_existing'), true);
  assert.equal(h.patches().length, 0, 'the startup sweep never patches a card');
  assert.equal(h.roots().length, 0, 'and never opens a topic for a dead pane');
  // A session that was live at startup and ends afterwards *is* retitled.
  const pane = h.makePane({ title: 'Live now' });
  h.advance(6000); await h.bridge.tick();
  pane.state = 'finished';
  h.advance(6000); await h.bridge.tick();
  assert.equal(h.patches().length, 1, 'a real exit after startup is retitled once');
});

test('startup never retitles existing topics; a real rename afterwards does', async t => {
  const h = await harness(t);
  const pane = h.makePane({ title: 'Current name' });
  await h.store.bind({ chatId: 'oc_test', topicId: 'existing', paneId: pane.pane_id, identity: { terminalId: 'hc:t1' },
    cli: 'claude', cwd: h.root, dormant: false, sessionTitle: 'Old name',
    topicRoot: { type: 'interactive', text: 'Old name', publishedTitle: 'Old name' } });
  h.advance(6000); await h.bridge.tick();
  assert.equal(h.patches().length, 0, 'the first scan only records the name');
  pane.title = 'Renamed later';
  h.advance(6000); await h.bridge.tick();
  assert.equal(h.patches().length, 1, 'a genuine rename is patched once');
  h.advance(6000); await h.bridge.tick();
  assert.equal(h.patches().length, 1, 'and not repeated while the name is unchanged');
});

test('an unchanged title is never patched, even across many scans', async t => {
  const h = await harness(t);
  const pane = h.makePane({ title: 'Stable name' });
  await h.store.bind({ chatId: 'oc_test', topicId: 'existing', paneId: pane.pane_id, identity: { terminalId: 'hc:t1' },
    cli: 'claude', cwd: h.root, dormant: false, sessionTitle: 'Stable name',
    topicRoot: { type: 'interactive', text: 'Stable name', publishedTitle: 'Stable name' } });
  for (let i = 0; i < 20; i += 1) { h.advance(6000); await h.bridge.tick(); }
  assert.equal(h.patches().length, 0, '20 scans of an unchanged title produce zero PATCH');
  // A genuine change is patched once and then rate limited for ten minutes.
  pane.title = 'Renamed once';
  h.advance(6000); await h.bridge.tick();
  assert.equal(h.patches().length, 1);
  pane.title = 'Renamed twice';
  h.advance(6000); await h.bridge.tick();
  assert.equal(h.patches().length, 1, 'a second rename waits for the ten minute window');
});

test('a pane labelled ft.mirror=off is never mirrored', async t => {
  const h = await harness(t);
  const pane = h.makePane({ title: 'Test pane', labels: { source: 'feishu-terminal', 'ft.mirror': 'off' } });
  for (let i = 0; i < 10; i += 1) { h.advance(6000); await h.bridge.tick(); }
  assert.equal(h.roots().length, 0, 'no topic is created for an excluded pane');
  assert.equal(h.patches().length, 0, 'and nothing is renamed or closed');
  // An excluded pane that ends still produces no topic change.
  pane.state = 'finished';
  h.advance(6000); await h.bridge.tick();
  assert.equal(h.patches().length, 0);
  assert.equal(h.roots().length, 0);
});
