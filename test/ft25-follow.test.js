import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { coreHarness } from './ft25-helper.js';
import { message } from './helpers.js';

async function setup(t, options) {
  const h = await coreHarness(t, options), old = h.herdr.create();
  Object.assign(old, { agent: 'claude', agent_status: 'idle', foreground_pid: 101 });
  await h.process(101, 100, old.pane_id);
  await h.bridge.handle(message(`/t open ${old.pane_id}`, 'open'));
  await h.records([{ type: 'user', uuid: 'u1', message: { content: 'prompt' } },
    { type: 'assistant', message: { content: 'old process output' } }]);
  await h.poll();
  const binding = () => h.store.binding('oc_test', h.store.list()[0].topicId);
  const newer = async (id = 'hc:t1', pid = 202, start = 200) => {
    if (id?.startsWith('hc:')) h.hc.create({ address: id.slice(3), foreground: { pid, name: 'claude', argv: ['claude', '--resume', 'same'], cwd: '/tmp/project' } });
    await h.process(pid, start, id); return pid;
  };
  return { h, old, binding, newer, scan: async () => { h.advance(); await h.bridge.scanSessions(); } };
}

test('duplicate Claude sessions retain the original topic and never terminate either process', async t => {
  const { h, old, binding, newer, scan } = await setup(t);
  const before = binding(); await newer(); await scan();
  assert.equal(binding().paneId, old.pane_id); assert.equal(binding().generation, before.generation);
  assert.deepEqual(h.kills, []);
  const notices = () => h.feishu.calls.filter(c => typeof c.content === 'string' && c.content.includes('多个 Claude 进程'));
  assert.equal(notices().length, 1); await scan(); assert.equal(notices().length, 1);
});

test('bare SSH winner and warn mode preserve ft24 duplicate warning and never terminate', async t => {
  for (const options of [{ sessionFollow: 'newest' }, { sessionFollow: 'warn' }]) {
    const { h, old, binding, newer } = await setup(t, options);
    await newer(options.sessionFollow === 'warn' ? 'hc:t1' : null);
    await h.poll(); assert.equal(binding().paneId, old.pane_id); assert.deepEqual(h.kills, []);
    assert.match(binding().turn.duplicateWarning, /PID 202/);
    assert.ok(h.feishu.calls.some(c => typeof c.content === 'string' && c.content.includes('PID 202')));
  }
});

test('an old persisted Claude handoff never signals the earlier terminal', async t => {
  const { h, binding, scan } = await setup(t), before = binding();
  await h.store.update(before.chatId, before.topicId, { sessionHandoff: { winner: { pid: 202, start: 200 },
    older: [{ process: { pid: 101 } }], label: 'fixture', uuid: 'fixture-handoff', createdAt: h.now(), done: false } });
  await scan();
  assert.deepEqual(h.kills, []); assert.equal(binding().sessionHandoff.done, true);
  assert.equal(binding().sessionHandoff.older[0].outcome, 'preserved');
});

test('duplicate warnings do not interrupt either user terminal', async t => {
  const { h, old, binding, newer, scan } = await setup(t, { survive: true }); await newer();
  await scan(); await scan();
  assert.equal(binding().paneId, old.pane_id); assert.deepEqual(h.kills, []);
  assert.equal(h.feishu.calls.filter(c => typeof c.content === 'string' && c.content.includes('多个 Claude 进程')).length, 1);
});

test('a sole verified process can move the topic after the old process exits', async t => {
  const { h, binding, newer, scan } = await setup(t);
  await newer('hc:t1', 50, 200); await rm(join(h.proc, '101'), { recursive: true }); await scan();
  assert.equal(binding().paneId, 'hc:t1'); assert.deepEqual(h.kills, []);
  const target = h.herdr.create(); Object.assign(target, { agent: 'claude', agent_status: 'idle', foreground_pid: 30 });
  await rm(join(h.proc, '50'), { recursive: true }); h.hc.terminals.delete('t1'); await h.process(30, 300, target.pane_id); await scan();
  assert.equal(binding().paneId, target.pane_id); assert.deepEqual(h.kills, []);
});

test('a newer sole live process follows after the old process exited; occupied target remains untouched', async t => {
  const { h, old, binding, newer, scan } = await setup(t);
  await newer(); await rm(join(h.proc, '101'), { recursive: true }); await scan();
  assert.equal(binding().paneId, 'hc:t1'); assert.deepEqual(h.kills, []);
  const target = h.herdr.create(); Object.assign(target, { agent: 'claude', agent_status: 'idle', foreground_pid: 303 });
  await h.bridge.handle(message(`/t open ${target.pane_id}`, 'other'));
  await h.process(303, 300, target.pane_id); await scan();
  assert.equal(binding().paneId, 'hc:t1'); assert.deepEqual(h.kills, []);
  assert.equal(h.store.list().length, 2); assert.equal(h.store.forPane(old.pane_id), undefined);
});

test('an occupied follow target reports once instead of every scan', async t => {
  const { h, old, newer, scan } = await setup(t); await newer();
  await h.bridge.handle(message('/t open hc:t1', 'other-owner'));
  await rm(join(h.proc, '101'), { recursive: true });
  await scan(); await scan();
  assert.equal(h.errors.filter(e => e === 'session_follow_target_bound').length, 1);
  assert.equal(h.store.forPane(old.pane_id).paneId, old.pane_id);
  assert.deepEqual(h.kills, []);
});

test('persisted Claude handoff preserves the earlier process and transcript cursor', async t => {
  const { h, binding, scan } = await setup(t), before = binding();
  await h.store.update(before.chatId, before.topicId, { sessionHandoff: { winner: { pid: 202, start: 200 },
    older: [{ process: { pid: 101 } }], label: 'fixture', uuid: 'fixture-handoff', createdAt: h.now(), done: false } });
  await scan(); assert.deepEqual(h.kills, []); assert.deepEqual(binding().transcript, before.transcript);
  assert.equal(binding().sessionHandoff.done, true);
});

test('pre-ft25 cursor discovers session ID and follows even when the old terminal is gone', async t => {
  const { h, old, binding, newer, scan } = await setup(t);
  const before = binding();
  await h.store.update(before.chatId, before.topicId, { claudeSessionId: null });
  h.herdr.panes.delete(old.pane_id); await rm(join(h.proc, '101'), { recursive: true });
  await newer(); await scan();
  assert.equal(binding().paneId, 'hc:t1'); assert.equal(binding().claudeSessionId, 'same');
  assert.deepEqual(binding().transcript, before.transcript); assert.deepEqual(binding().turn, before.turn);
});

test('retarget preserves an uncertain publication UUID and batch generation without reviving its nonce', async t => {
  const { h, binding, newer, scan } = await setup(t);
  await h.records([{ type: 'user', uuid: 'next', message: { content: 'next prompt' } },
    { type: 'assistant', message: { content: 'next output' } }]);
  const reply = h.feishu.reply.bind(h.feishu); let lost;
  h.feishu.reply = async (topic, content, type, uuid) => {
    if (content?.header?.title?.content.startsWith('🤖 ')) {
      const id = await reply(topic, content, type, uuid); lost = { id, uuid, content }; throw new Error('response lost');
    }
    return reply(topic, content, type, uuid);
  };
  await h.poll(); const pending = binding().pendingCard, batch = binding().outputBatch;
  assert.ok(pending); assert.ok(batch); assert.equal(pending.uuid, lost.uuid);
  await newer(); await rm(join(h.proc, '101'), { recursive: true }); await scan();
  assert.equal(binding().pendingCard.uuid, pending.uuid); assert.deepEqual(binding().pendingCard.card, pending.card);
  assert.equal(binding().outputBatch.generation, binding().generation);
  assert.equal(binding().outputBatch.next, batch.next);
  h.feishu.reply = async (topic, content, type, uuid) => {
    if (uuid === lost.uuid) { assert.deepEqual(content, lost.content); return lost.id; }
    return reply(topic, content, type, uuid);
  };
  await h.poll(); assert.equal(binding().cardId, lost.id); assert.notEqual(binding().nonce, pending.nonce);
  assert.equal(h.feishu.calls.filter(c => c.uuid === lost.uuid).length, 1);
});

test('duplicate Claude sessions never signal an old process even if the newer core changes', async t => {
  const { h, old, binding, newer, scan } = await setup(t); await newer(); h.hc.coreId('replaced');
  await scan(); assert.deepEqual(h.kills, []); assert.equal(binding().paneId, old.pane_id);
});

test('Feishu resume points to the already running Claude topic without a new terminal', async t => {
  const { h, binding } = await setup(t), before = binding();
  h.bridge.config.claudeCswapPath = '/fixture/cswap';
  const request = message('claude --resume same', 'phone-resume');
  await h.bridge.handle(request); await h.bridge.handle(request);
  assert.equal(h.store.list().length, 1); assert.equal(binding().topicId, before.topicId);
  assert.equal(h.hc.calls.filter(c => c.method === 'terminal.run').length, 0);
  assert.deepEqual(h.kills, []);
  assert.ok(h.store.data.topicPointers.some(p => p.oldTopicId === request.messageId && p.topicId === before.topicId));
});
