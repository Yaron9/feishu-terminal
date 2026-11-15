import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { Backends } from '../src/backends/index.js';
import { HcBackend } from '../src/backends/hc.js';
import { bridgeTransport } from '../src/transport.js';
import { mockFeishu, message } from './helpers.js';

// S1 (mirror) acceptance: no wake, no launch, no write into a deleted topic,
// and exactly one "会话已关闭" line per closed topic per ten minutes.

async function harness(t, bindingPatch = {}) {
  const root = await mkdtemp(new URL('../.test-s1m-', import.meta.url));
  let time = 1000;
  const now = () => time;
  const calls = [], panes = new Map();
  let sequence = 0;
  const client = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'terminal.list') return { terminals: [...panes.values()] };
      if (method === 'terminal.run') {
        const address = `t${++sequence}`, pid = 2000 + sequence;
        const pane = { address, pane_id: `hc:${address}`, terminal_id: `hc:core:${address}:1:${pid}`, pid,
          cwd: root, created_ms: sequence, turn: 0, status_ms: time, state: 'live',
          foreground: { pid, name: 'bash', cwd: root }, labels: { source: 'feishu-terminal' },
          reported: true, agent: 'claude', status: { app: 'claude', state: 'idle' }, output: '❯ ' };
        panes.set(address, pane); return pane;
      }
      const pane = panes.get(String(params.terminal ?? '').replace(/^hc:/, ''));
      if (!pane) throw Object.assign(new Error('gone'), { code: 'not_found' });
      if (method === 'terminal.get') return pane;
      if (method === 'terminal.read') return { text: pane.output };
      if (method === 'terminal.send') { pane.turn++; return { turn: pane.turn }; }
      if (method === 'terminal.keys') return { turn: pane.turn };
      if (method === 'terminal.kill') { pane.state = 'finished'; return {}; }
      throw new Error('unexpected ' + method);
    },
    subscribe() { return () => {}; }, close() {},
  };
  const address = 't1', pid = 3001;
  const pane = { address, pane_id: 'hc:t1', terminal_id: 'hc:core:t1:1:3001', pid, cwd: root, created_ms: 1, turn: 0,
    status_ms: time, state: 'live', foreground: { pid, name: 'bash', cwd: root }, labels: { source: 'feishu-terminal' },
    reported: true, agent: 'claude', status: { app: 'claude', state: 'idle' }, output: '❯ ' };
  panes.set(address, pane);
  const backend = new Backends([new HcBackend(client)]);
  const store = await new Store(join(root, 'state.json')).load();
  const feishu = mockFeishu(now);
  const config = { chatIds: ['oc_test'], operatorOpenIds: ['ou_test'], defaultCwd: root, mirrorMode: true };
  const bridge = new Bridge({ backend, feishu, store, config, now, adapters: {}, sessionFollow: null,
    audit: async () => {}, onError: () => {} });
  const identity = backend.identity(pane);
  await store.bind({ chatId: 'oc_test', topicId: 'topic', paneId: pane.pane_id, identity, cli: 'claude', cwd: root,
    dormant: false, ...bindingPatch });
  await bridge.start({ timers: false });
  t.after(async () => { await bridge.stop(); await rm(root, { recursive: true, force: true }); });
  return { root, calls, panes, store, feishu, bridge, now, advance(ms) { time += ms; },
    runs: () => calls.filter(c => c.method === 'terminal.run'),
    replies: () => feishu.calls.filter(c => c.type === 'reply'),
    textReplies: () => feishu.calls.filter(c => c.type === 'reply' && typeof c.content === 'string') };
}

test('a deleted topic gets zero replies, zero patches and never a chat-level send', async t => {
  const h = await harness(t, { closed: true, topicWithdrawn: true, closedReason: 'deleted' });
  const before = h.feishu.calls.length;
  await h.bridge.handle(message('还在吗', 'd1', 'topic'));
  await h.bridge.tick();
  const after = h.feishu.calls.slice(before);
  assert.equal(after.filter(c => c.type === 'reply').length, 0, 'no reply into a deleted topic');
  assert.equal(after.filter(c => c.type === 'patch').length, 0, 'no patch into a deleted topic');
  assert.equal(after.filter(c => c.type === 'send').length, 0, 'never send to the chat: that would open a topic');
  assert.equal(h.runs().length, 0);
  assert.equal(h.calls.filter(c => c.method === 'terminal.kill').length, 0);
});

test('a closed topic answers the user exactly once and never pushes a card', async t => {
  const h = await harness(t, { closed: true, closedReason: 'session_ended' });
  const before = h.feishu.calls.length;
  for (const [id, text] of [['c1', '第一句'], ['c2', '第二句'], ['c3', '第三句']]) await h.bridge.handle(message(text, id, 'topic'));
  await h.bridge.tick();
  const after = h.feishu.calls.slice(before);
  const notices = after.filter(c => c.type === 'reply' && typeof c.content === 'string' && c.content.includes('会话已关闭'));
  assert.equal(notices.length, 1, 'three messages, one 会话已关闭');
  assert.ok(notices.every(c => c.topicId === 'topic'), 'the answer stays in its own topic');
  assert.equal(after.filter(c => c.type === 'send').length, 0, 'never send to the chat');
  assert.equal(after.filter(c => c.type === 'patch').length, 0, 'no automatic card push into a closed topic');
  assert.equal(h.runs().length, 0);
  assert.equal(h.calls.filter(c => c.method === 'terminal.kill').length, 0);
});

test('a message into a closed topic answers 会话已关闭 once and never launches anything', async t => {
  const h = await harness(t, { closed: true, closedReason: 'deleted' });
  await h.bridge.handle(message('还在吗', 'm1', 'topic'));
  const first = h.textReplies().filter(c => c.content.includes('会话已关闭'));
  assert.equal(first.length, 1, 'exactly one closed notice for the message');
  h.advance(60000);
  await h.bridge.handle(message('再问一次', 'm2', 'topic'));
  assert.equal(h.textReplies().filter(c => c.content.includes('会话已关闭')).length, 1,
    'no repeat inside the ten minute window');
  assert.equal(h.runs().length, 0, 'mirror mode never launches or resumes a CLI');
  assert.equal(h.calls.filter(c => c.method === 'terminal.kill').length, 0, 'and never kills a pane');
});

test('a deleted topic root closes the binding and drops the reply', async t => {
  const h = await harness(t);
  const original = h.feishu.reply.bind(h.feishu);
  h.feishu.reply = async (topicId, ...rest) => {
    if (topicId === 'topic') throw Object.assign(new Error('withdrawn'), { code: '230011' });
    return original(topicId, ...rest);
  };
  // The guarded transport sees 230011 and closes the binding instead of retrying.
  const guard = { dropped: [] };
  const edge = bridgeTransport({ send: async () => 'x', reply: h.feishu.reply, patch: async () => {}, getMessage: async () => ({}) },
    { isClosed: () => false, onDrop: topicId => guard.dropped.push(topicId) });
  await edge.reply('topic', { schema: '2.0', body: { elements: [] } }, 'interactive');
  assert.deepEqual(guard.dropped, ['topic'], 'a withdrawn root is reported to the guard');
  await h.bridge.markClosed('topic', 'deleted');
  const binding = h.store.binding('oc_test', 'topic');
  assert.equal(binding.closed, true);
  assert.equal(binding.dormant, true);
  assert.equal(h.runs().length, 0);
});

test('a pane waiting on the usage limit is never reaped', async t => {
  const h = await harness(t);
  const pane = h.panes.get('t1');
  pane.output = '❯ 继续\n\n● Usage limit reached · continuing automatically at 2pm · esc to cancel\n';
  pane.status = { app: 'claude', state: 'blocked' };
  h.advance(11 * 60000);
  await h.bridge.tick();
  await h.bridge.tick();
  assert.equal(h.calls.filter(c => c.method === 'terminal.kill').length, 0,
    'the usage-limit wait screen vetoes the idle reap');
  assert.equal(h.store.binding('oc_test', 'topic').closed ?? false, false);
});
