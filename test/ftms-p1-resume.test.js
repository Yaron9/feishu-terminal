import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { SessionFollow } from '../src/session-follow.js';
import { Backends } from '../src/backends/index.js';
import { HcBackend } from '../src/backends/hc.js';
import { mockFeishu, message } from './helpers.js';

const usageWaitScreen = [
  '❯ 深入排查手机端的问题',
  '',
  '  ⎿  Done',
  '',
  '● Usage limit reached · continuing automatically at 2pm · esc to cancel',
  '',
].join('\n');
const plainScreen = '❯ 继续把任务弄好\n\n  ⎿  Done 2:45 PM\n';

// An hc-backed bridge where the pane wraps the CLI in a shell: while the CLI
// runs, herdr reports its agent; once it exits the pane is a live bash prompt
// with the same identity, exactly like the production terminals.
async function harness(t, { cli = 'claude', screen = plainScreen } = {}) {
  const root = await mkdtemp(new URL('../.test-ftms-p1-', import.meta.url));
  let time = 1000, sequence = 0;
  const now = () => time, calls = [], panes = new Map(), errors = [];
  const events = [];
  const create = props => {
    const address = `t${++sequence}`, pid = 1000 + sequence;
    const pane = { address, pane_id: `hc:${address}`, terminal_id: `hc:core:${address}:1:${pid}`, pid,
      cwd: root, created_ms: sequence, turn: 0, status_ms: time, state: 'live',
      foreground: { pid, name: 'bash', cwd: root }, labels: { source: 'feishu-terminal' },
      reported: true, agent: cli === 'claude' ? 'claude-code' : cli, status: { app: cli, state: 'done' },
      output: screen, ...props };
    panes.set(address, pane); return pane;
  };
  const client = {
    async request(method, params, hello) {
      calls.push({ method, params }); hello?.({ core: { id: 'fixture-core' } });
      if (method === 'terminal.list') return { terminals: [...panes.values()] };
      if (method === 'terminal.run') {
        const pane = create({ agent: params.labels?.['ft.woken'] === '1' ? 'claude-code' : 'bash',
          labels: params.labels, status: { app: 'claude', state: 'done' } });
        return pane;
      }
      const pane = panes.get((params.terminal ?? '').replace(/^hc:/, ''));
      if (!pane) throw Object.assign(new Error('gone'), { code: 'not_found' });
      if (method === 'terminal.get') return pane;
      if (method === 'terminal.read') return { text: pane.output };
      if (method === 'terminal.send') { pane.turn++; pane.status_ms = time; events.push({ sent: pane.address, text: params.text }); return { turn: pane.turn }; }
      if (method === 'terminal.keys') { events.push({ keys: pane.address, keys: params.keys }); return { turn: pane.turn }; }
      if (method === 'terminal.kill') { pane.state = 'finished'; pane.agent = 'bash'; pane.status = null; return {}; }
      if (method === 'terminal.rm') {
        if (pane.state !== 'finished') throw Object.assign(new Error('live'), { code: 'still_live' });
        panes.delete(pane.address); return { removed: pane.address };
      }
      throw new Error(`unexpected ${method}`);
    },
    subscribe() { return () => {}; }, close() {},
  };
  const backend = new Backends([new HcBackend(client)]);
  const pane = create();
  const store = await new Store(join(root, 'state.json')).load(), feishu = mockFeishu(now);
  const config = { chatIds: ['oc_test'], operatorOpenIds: ['ou_test'], defaultCwd: root,
    sessionFollow: 'warn', claudeCswapPath: '/fixture/cswap' };
  const bridge = new Bridge({ backend, feishu, store, config, now,
    sessionFollow: new SessionFollow({ home: root, procRoot: join(root, 'absent') }),
    adapters: {}, audit: async () => {}, onError: code => errors.push(code),
    reapOptions: { waitMs: 100, sleep: async ms => { time += ms; } },
    wakeOptions: { timeoutMs: 500, sleep: async ms => { time += ms; } } });
  bridge.currentClaudeAccount = async () => 2;
  const identity = backend.identity(await backend.get(pane.pane_id));
  await store.bind({ chatId: 'oc_test', topicId: 'topic', paneId: pane.pane_id, identity,
    cli, cwd: root, sessionId: 'session-1', sessionSource: 'verified', sessionVerified: true, dormant: false });
  await store.transaction(data => { data.createdTerminals = [identity.terminalId]; });
  await bridge.start({ timers: false });
  t.after(async () => { await bridge.stop(); await rm(root, { recursive: true, force: true }); });
  return { root, backend, store, bridge, feishu, pane, calls, events, errors, now,
    binding: () => store.binding('oc_test', 'topic'),
    advance(ms = 60000) { time += ms; },
    async tick() { await bridge.tick(); },
    replies: () => feishu.calls.filter(call => call.type === 'reply').map(call => call.content),
    sends: () => calls.filter(call => call.method === 'terminal.send'),
    runs: () => calls.filter(call => call.method === 'terminal.run'),
    kills: () => calls.filter(call => call.method === 'terminal.kill'),
    keys: () => calls.filter(call => call.method === 'terminal.keys') };
}

test('the usage-limit wait screen vetoes the idle reap', async t => {
  const h = await harness(t, { screen: usageWaitScreen });
  await h.tick(); h.advance(11 * 60000); await h.tick(); await h.tick();
  assert.equal(h.keys().length, 0, 'no exit keys may be sent to a wait screen');
  assert.equal(h.kills().length, 0);
  assert.equal(h.pane.state, 'live');
  assert.ok(!h.binding().dormant);
  assert.equal(h.store.data.reaps?.length ?? 0, 0);
});

test('an exited CLI (pane back to a shell) resumes the session instead of typing into bash', async t => {
  const h = await harness(t);
  // The CLI process exits; herdr keeps the pane alive as a bash prompt.
  h.pane.agent = 'bash'; h.pane.status = null; h.pane.output = 'ubuntu@vps:~$ ';
  // Two observations at least 5s apart, both without the CLI, retire the pane.
  h.advance(1000); await h.tick();
  assert.equal(h.kills().length, 0, 'the first sighting alone must not close the pane');
  assert.ok(!h.binding().dormant);
  h.advance(5000); await h.tick();
  assert.equal(h.kills().length, 1);
  await h.bridge.handle(message('继续把任务弄好', 'topic', 'topic'));
  const binding = h.binding();
  // The message reached a fresh cswap resume terminal, never the old shell.
  assert.equal(h.sends().filter(call => call.params.terminal === 'hc:t1').length, 0,
    'nothing may be typed into the retired shell pane');
  assert.equal(h.kills().length, 1, 'the empty shell pane is closed once');
  assert.equal(h.runs().length, 1);
  assert.match(h.runs()[0].params.line, /cswap["']? run 2 -- --resume session-1/);
  assert.equal(h.runs()[0].params.cwd, h.root);
  assert.ok(h.sends().some(call => call.params.terminal !== 'hc:t1' && call.params.text === '继续把任务弄好'),
    'the queued message is delivered to the resumed terminal');
  assert.ok(h.replies().some(text => String(text).includes('正在唤醒')));
  assert.equal(binding.dormant, false);
  assert.equal(binding.sessionId, 'session-1');
  assert.notEqual(binding.paneId, 'hc:t1');
  assert.equal(binding.queuedInputs?.length ?? 0, 0);
});

test('a single agent-detection flicker never retires a live CLI pane', async t => {
  const h = await harness(t);
  // One observation without the CLI, then the CLI is seen again: reset.
  h.pane.agent = 'bash'; h.pane.status = null; h.pane.output = 'ubuntu@vps:~$ ';
  h.advance(1000); await h.tick();
  h.pane.agent = 'claude-code'; h.pane.status = { app: 'claude', state: 'done' }; h.pane.output = '❯ working';
  h.advance(3000); await h.tick();
  assert.equal(h.kills().length, 0, 'a CLI sighting resets the miss timer');
  // Gone again: the window restarts, so <5s of misses must not close it.
  h.pane.agent = 'bash'; h.pane.status = null; h.pane.output = 'ubuntu@vps:~$ ';
  h.advance(1000); await h.tick();
  h.advance(4999); await h.tick();
  assert.equal(h.kills().length, 0, 'misses under 5s apart must not close the pane');
  assert.ok(!h.binding().dormant);
  assert.equal(h.pane.state, 'live');
  // Sustained absence for >=5s does retire it (observe itself is throttled to
  // one pass per 250ms, so the follow-up observation is a second later).
  h.advance(1000); await h.tick();
  assert.equal(h.kills().length, 1);
  assert.equal(h.binding().dormant, true);
});

test('a message arriving while Claude waits on the usage limit is kept, not typed', async t => {
  const h = await harness(t, { screen: usageWaitScreen });
  await h.bridge.handle(message('继续把任务弄好', 'topic', 'topic'));
  const binding = h.binding();
  assert.equal(h.sends().length, 0, 'nothing may be typed onto the wait screen');
  assert.equal(binding.queuedInputs?.length, 1);
  assert.equal(binding.queuedInputs[0].text, '继续把任务弄好');
  assert.ok(binding.usageWaitHold?.until > h.now());
  assert.ok(h.replies().some(text => String(text).includes('额度用尽') && String(text).includes('2pm')));
  // The hold keeps drain from spinning; the wait still holding renews it quietly.
  h.advance(61000); await h.tick();
  assert.equal(h.sends().length, 0);
  assert.equal(binding.queuedInputs.length, 1);
  assert.equal(h.replies().filter(text => String(text).includes('额度用尽')).length, 1, 'notice is rate limited');
  // The limit resets: the screen is a normal prompt again, so the message goes in.
  h.pane.output = plainScreen;
  h.advance(61000); await h.tick();
  assert.equal(h.sends().length, 1);
  assert.equal(h.sends()[0].params.text, '继续把任务弄好');
  assert.equal(h.binding().queuedInputs.length, 0);
  assert.equal(h.binding().usageWaitHold, null);
});

test('the wait notice also covers the second observed screen rendering', async () => {
  const screen = '  ⚠ Usage limit reached · limit resets 7pm\n  Continuing automatically at 7pm · Esc to cancel ·\n  /usage-credits to continue now\n';
  const { claudeUsageWait, claudeUsageWaitTime } = await import('../src/cli-table.js');
  assert.ok(claudeUsageWait.test(usageWaitScreen));
  assert.ok(claudeUsageWait.test(screen));
  assert.equal(claudeUsageWaitTime(usageWaitScreen), '2pm');
  assert.equal(claudeUsageWaitTime(screen), '7pm');
  assert.equal(claudeUsageWait.test('❯ plain idle prompt'), false);
});
