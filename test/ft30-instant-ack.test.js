// FT30: instant receipt emoji ack, in-flight headless ack, and fast headless startup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { SessionFollow } from '../src/session-follow.js';
import { Backends } from '../src/backends/index.js';
import { HcBackend } from '../src/backends/hc.js';
import { Feishu } from '../src/feishu.js';
import { FeishuAPI } from '../src/feishu-api.js';
import { createBridge } from '../src/lib.js';
import { bridgeTransport } from '../src/transport.js';
import { mockFeishu, message, eventually, harness as herdrHarness } from './helpers.js';

const BUFFETT = { key: 'buffett', name: '巴菲特', aliases: ['巴菲特'], cwd: 'C:\\fixture\\buffett', cli: 'codex' };

async function headlessHarness(t, { groupCli = 'codex', members = [], mirrorMode = true, headless, registry } = {}) {
  const home = await mkdtemp(new URL('../.test-ft30-', import.meta.url));
  const cwd = 'C:\\fixture\\project';
  let time = 1000;
  const now = () => time;
  const errors = [], audits = [], requests = [];
  const h = { home, cwd, errors, audits, requests, result: { sessionId: 'sess_1' }, onRun: null };
  const client = {
    async request(method) {
      if (method === 'terminal.list') return { terminals: [] };
      throw Object.assign(new Error('absent'), { code: 'not_found' });
    },
    subscribe() { return () => {}; }, close() {}, async raw() {},
  };
  const store = await new Store(join(home, 'state.json')).load();
  const feishu = mockFeishu(now);
  const backend = new Backends([new HcBackend(client)]);
  const follow = new SessionFollow({ home, procRoot: join(home, 'absent-proc'), now, sleep: async ms => { time += ms; } });
  const config = {
    chatIds: ['oc_test'], operatorOpenIds: ['ou_test'], mirrorMode, defaultCwd: cwd,
    groups: { oc_test: { project: 'ft30', cwd, cli: groupCli, members } },
  };
  const runner = headless === undefined ? {
    async run(req) {
      requests.push(structuredClone(req));
      if (h.onRun) return h.onRun(req);
      return h.result;
    },
  } : headless;
  const bridge = new Bridge({
    backend, feishu, store, config, now, adapters: {}, sessionFollow: follow,
    ...(registry ? { registry } : {}),
    audit: async record => { audits.push(record); },
    onError: error => errors.push(error),
    headless: runner,
    wakeOptions: { timeoutMs: 500, sleep: async ms => { time += ms; } },
  });
  await bridge.start({ timers: false });
  t.after(async () => { await bridge.stop(); await rm(home, { recursive: true, force: true }); });
  return Object.assign(h, { store, feishu, bridge, advance(ms = 2000) { time += ms; } });
}

test('instant receipt reaction fires before any other Feishu call on new root and bound reply (headless and terminal)', async t => {
  // Headless path with member card: reaction must fire BEFORE member card reply.
  const h = await headlessHarness(t, { members: [BUFFETT] });
  const order = [];
  const origReact = h.feishu.react.bind(h.feishu);
  const origReply = h.feishu.reply.bind(h.feishu);
  h.feishu.react = async (id, emoji) => { order.push(`react:${id}:${emoji}`); return origReact(id, emoji); };
  h.feishu.reply = async (...args) => { order.push(`reply:${args[0]}`); return origReply(...args); };

  await h.bridge.handle(message('巴菲特，今天怎么决策', 'root-m1'));
  assert.equal(order[0], 'react:root-m1:OnIt');
  assert.deepEqual(h.feishu.reactions, [{ messageId: 'root-m1', emojiType: 'OnIt', time: 1000 }]);

  // Follow-up reply inside the bound topic also gets an instant reaction.
  await h.bridge.handle(message('再展开一点', 'reply-m2', 'root-m1'));
  assert.deepEqual(h.feishu.reactions.map(r => [r.messageId, r.emojiType]), [
    ['root-m1', 'OnIt'],
    ['reply-m2', 'OnIt'],
  ]);

  // Terminal path (no headless runner): new root and bound reply both react.
  const term = await herdrHarness(t);
  await term.bridge.handle(message('pwd', 't-root'));
  await term.bridge.handle(message('ls', 't-reply', 't-root'));
  assert.deepEqual(term.feishu.reactions.map(r => [r.messageId, r.emojiType]), [
    ['t-root', 'OnIt'],
    ['t-reply', 'OnIt'],
  ]);
});

test('reaction skips bot/self messages, withdrawn topics, slash commands, unauthorized users, and unbound slash commands', async t => {
  const h = await headlessHarness(t);
  // Seed one active topic and one withdrawn topic.
  await h.bridge.handle(message('hello', 'active-root'));
  await h.store.bind({
    chatId: 'oc_test', topicId: 'withdrawn-root', paneId: 'pending:withdrawn-root',
    cli: 'codex', cwd: h.cwd, dormant: true, closed: true, closedReason: 'deleted', topicWithdrawn: true,
  });
  h.feishu.reactions.length = 0;

  await h.bridge.handle(message('bot echo', 'm-bot', 'active-root', { senderType: 'app' }));
  await h.bridge.handle(message('after delete', 'm-withdrawn', 'withdrawn-root'));
  await h.bridge.handle(message('/t ls', 'm-ls'));
  await h.bridge.handle(message('/t info', 'm-info', 'active-root'));
  await h.bridge.handle(message('/t screen', 'm-screen', 'active-root'));
  await h.bridge.handle(message('/engine', 'm-engine', 'active-root'));
  await h.bridge.handle(message('/usage', 'm-usage', 'active-root'));
  await h.bridge.handle(message('/health', 'm-health'));
  await h.bridge.handle(message('/状态', 'm-status'));
  await h.bridge.handle(message('unauthorized', 'm-unauth', 'm-unauth', { openId: 'ou_stranger' }));
  await h.bridge.handle(message('wrong group', 'm-unmapped', 'm-unmapped', { chatId: 'oc_other' }));
  await h.bridge.handle(message('/resume', 'm-unbound-reply', 'missing-root', { isReply: true }));
  // Duplicate redelivery of an already-claimed message must not re-react.
  await h.bridge.handle(message('hello', 'active-root', 'active-root', { eventId: 'e-dup' }));

  assert.deepEqual(h.feishu.reactions, []);
  await h.bridge.handle(message('ordinary reply', 'accepted-reply', 'missing-root'));
  assert.deepEqual(h.feishu.reactions.map(r => r.messageId), ['accepted-reply']);
});

test('fire-and-forget reaction never blocks or fails delivery and logs errors only once', async t => {
  const h = await headlessHarness(t);
  let reactCalls = 0;
  let releasePending;
  const neverFinished = new Promise(resolve => { releasePending = resolve; });
  h.feishu.react = () => {
    reactCalls += 1;
    if (reactCalls === 1) return neverFinished; // hanging call must not block turn 1
    return Promise.reject(Object.assign(new Error('forbidden'), { code: 99991672 }));
  };

  // Turn 1 completes even though react() never settles.
  await h.bridge.handle(message('first', 'm-hang'));
  assert.equal(h.requests.length, 1);
  assert.equal(reactCalls, 1);

  // Turn 2 and Turn 3 both fail react(), yet both deliver and error is logged only ONCE.
  await h.bridge.handle(message('second', 'm-err-1', 'm-hang'));
  await h.bridge.handle(message('third', 'm-err-2', 'm-hang'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.requests.length, 3);
  assert.equal(reactCalls, 3);
  const reactErrors = h.errors.filter(e => e.startsWith('receipt_react_failed'));
  assert.equal(reactErrors.length, 1);
  assert.match(reactErrors[0], /99991672/);
  releasePending();
});

test('absent feishu.react on old transports is a clean no-op', async t => {
  const transport = { async send() { return 's1'; }, async reply() { return 'r1'; }, async patch() {}, async getMessage() { return {}; } };
  const guarded = bridgeTransport(transport);
  assert.equal(guarded.react, undefined);

  const home = await mkdtemp(new URL('../.test-ft30-old-', import.meta.url));
  t.after(() => rm(home, { recursive: true, force: true }));
  const requests = [];
  const bridge = createBridge({
    config: { chatIds: ['oc_test'], operatorOpenIds: ['ou_test'], defaultCwd: 'C:\\fixture', mirrorMode: true,
      groups: { oc_test: { cli: 'agy', cwd: 'C:\\fixture' } } },
    transport,
    registry: {
      list: () => [{ chatId: 'oc_test', cli: 'agy', cwd: 'C:\\fixture', operatorOpenIds: ['ou_test'] }],
      get: id => id === 'oc_test' ? { chatId: 'oc_test', cli: 'agy', cwd: 'C:\\fixture', operatorOpenIds: ['ou_test'] } : null,
    },
    backends: { backends: new Map(), list: async () => [], dispose() {} },
    storeFile: join(home, 'state.json'),
    auditFile: join(home, 'audit.jsonl'),
    headless: { async run(req) { requests.push(req); return { sessionId: 's_old' }; } },
  });
  await bridge.start({ timers: false });
  t.after(() => bridge.stop());
  const handled = await bridge.handle({
    header: { event_id: 'ev-old-1', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_test' } },
      message: { message_id: 'om-old-1', chat_id: 'oc_test', chat_type: 'topic_group', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
    },
  });
  assert.equal(handled, true);
  assert.equal(requests.length, 1);
});

test('message arriving while a headless run is in flight gets an instant reaction and keeps FIFO order', async t => {
  const h = await headlessHarness(t);
  let releaseFirst;
  const started = [];
  const finished = [];
  h.onRun = async req => {
    started.push(req.text);
    if (req.text === 'first turn') {
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    finished.push(req.text);
    return { sessionId: 'sess_inflight' };
  };

  // Start Turn 1; wait until it is in flight in bridge.headlessRuns.
  const turn1 = h.bridge.handle(message('first turn', 'm-turn-1'));
  await eventually(() => h.bridge.headlessRuns.has('m-turn-1'), 'turn 1 in flight in headlessRuns');
  assert.deepEqual(h.feishu.reactions.map(r => r.messageId), ['m-turn-1']);

  // Turn 2 arrives while Turn 1 is STILL running.
  const turn2 = h.bridge.handle(message('second turn', 'm-turn-2', 'm-turn-1'));
  // Reaction on Turn 2 must appear IMMEDIATELY without waiting for Turn 1!
  await eventually(() => h.feishu.reactions.length === 2, 'instant reaction while headlessRuns is in flight');
  assert.deepEqual(h.feishu.reactions.map(r => [r.messageId, r.emojiType]), [
    ['m-turn-1', 'OnIt'],
    ['m-turn-2', 'OnIt'],
  ]);
  assert.deepEqual(started, ['first turn'], 'turn 2 must not overlap turn 1');

  // Release Turn 1 and confirm Turn 2 runs right after in order.
  releaseFirst();
  await Promise.all([turn1, turn2]);
  assert.deepEqual(started, ['first turn', 'second turn']);
  assert.deepEqual(finished, ['first turn', 'second turn']);
});

test('new headless root starts runner immediately without waiting on member card round trip and avoids O(N) registry scans', async t => {
  let registryCalls = 0;
  const group = { chatId: 'oc_test', project: 'munger', cwd: 'C:\\fixture\\project', cli: 'codex',
    members: [BUFFETT], operatorOpenIds: ['ou_test'] };
  const countingRegistry = {
    list() { registryCalls += 1; return [group]; },
    get(chatId) { registryCalls += 1; return chatId === 'oc_test' ? group : null; },
  };
  const h = await headlessHarness(t, { members: [BUFFETT], registry: countingRegistry });

  // Seed 30 dormant bindings (like production state.json) to prove resubscribe/tick are O(1), not O(N).
  await h.store.transaction(data => {
    for (let i = 0; i < 30; i++) {
      data.bindings.push({
        chatId: 'oc_test', topicId: `old-${i}`, paneId: `pending:old-${i}`,
        cli: 'codex', cwd: h.cwd, dormant: true, freshLaunch: false, sessionId: `old-sess-${i}`,
        generation: `gen-${i}`, nonce: `nonce-${i}`,
      });
    }
  });

  // Hold the member identity card reply open until AFTER headless.run has started.
  let releaseCard, runnerSawTopicId = null;
  const cardBlocked = new Promise(resolve => { releaseCard = resolve; });
  const origReply = h.feishu.reply.bind(h.feishu);
  h.feishu.reply = async (...args) => {
    await cardBlocked;
    return origReply(...args);
  };
  h.onRun = async req => {
    runnerSawTopicId = req.topicId;
    // Runner must already be executing while the member card reply is STILL blocked!
    assert.equal(h.feishu.calls.filter(c => c.type === 'reply').length, 0,
      'headless runner must start before member card Feishu round trip completes');
    return { sessionId: 'buffett_sess_1' };
  };

  registryCalls = 0;
  const handlePromise = h.bridge.handle(message('巴菲特，分析一下护城河', 'member-root-1'));
  await eventually(() => runnerSawTopicId === 'member-root-1', 'runner started immediately despite blocked member card');
  assert.ok(registryCalls <= 3, `expected O(1) registry calls on new headless root, got ${registryCalls}`);

  // Release the member card and verify both card persistence and session persistence succeed.
  releaseCard();
  await handlePromise;
  const binding = h.store.binding('oc_test', 'member-root-1');
  assert.equal(binding.sessionId, 'buffett_sess_1');
  assert.equal(binding.member, 'buffett');
  assert.ok(binding.memberCardId, 'memberCardId is still persisted');
  assert.equal(h.feishu.calls.filter(c => c.type === 'reply' && c.topicId === 'member-root-1').length, 1);

  // Also verify tick() with 31 dormant bindings does not perform O(N) registry calls.
  registryCalls = 0;
  h.advance(2000);
  await h.bridge.tick();
  assert.ok(registryCalls <= 2, `expected O(1) registry calls in tick() with 31 dormant bindings, got ${registryCalls}`);
});

test('Feishu and FeishuAPI wire react() to POST /open-apis/im/v1/messages/:id/reactions', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, method: init.method, body: JSON.parse(init.body) });
    if (url.includes('tenant_access_token')) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ code: 0, tenant_access_token: 'tok', expire: 7200 }) };
    }
    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ code: 0, data: { reaction_id: 'rx-api-1' } }) };
  };
  const api = new FeishuAPI({ appId: 'app', appSecret: 'sec', fetchImpl });
  const feishu = new Feishu({ client: api, ws: { close() {} } });
  const data = await feishu.react('om_msg_99', 'OnIt');
  assert.deepEqual(data, { reaction_id: 'rx-api-1' });
  const reactReq = requests.find(r => r.url.endsWith('/open-apis/im/v1/messages/om_msg_99/reactions'));
  assert.ok(reactReq);
  assert.equal(reactReq.method, 'POST');
  assert.deepEqual(reactReq.body, { reaction_type: { emoji_type: 'OnIt' } });
});
