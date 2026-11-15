import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyHarness as harness, message } from './helpers.js';

const waitScreen = '● Usage limit reached · continuing automatically at 2pm · esc to cancel\n';

test('/usage from a bound topic replies inside that topic and refreshes its actionable wait card', async t => {
  const h = await harness(t, { usageReader: async () => 'Claude 额度：五小时余量 0%' });
  const pane = h.fake.create();
  Object.assign(pane, { agent: 'claude', agent_status: 'blocked', visible: waitScreen, text: waitScreen });
  await h.bridge.handle(message('/t open w1:p1', 'open'));
  const binding = h.bridge.store.forPane('w1:p1');
  const before = h.feishu.calls.length;
  await h.bridge.handle(message('/usage', 'usage-message', binding.topicId));
  const calls = h.feishu.calls.slice(before);
  assert.ok(!calls.some(c => c.type === 'reply' && c.content === 'Claude 额度：五小时余量 0%'),
    'usage content belongs on the topic card, not a standalone text reply');
  assert.ok(!calls.some(c => c.type === 'send' && c.text === 'Claude 额度：五小时余量 0%'));
  const updated = h.bridge.store.forPane('w1:p1');
  assert.ok(updated.cardId, 'topic card remains the interaction entry point');
  const card = h.feishu.calls.findLast(c => c.id === updated.cardId && (c.type === 'patch' || c.msgType === 'interactive'));
  assert.match(JSON.stringify(card?.card ?? card?.content), /Esc 取消/);
  assert.match(JSON.stringify(card?.card ?? card?.content), /五小时余量 0%/);
});

test('/usage creates a status card in an idle transcript topic with no previous turn', async t => {
  const h = await harness(t, { usageReader: async () => 'Claude 额度：测试' });
  const pane = h.fake.create();
  Object.assign(pane, { agent: 'claude', agent_status: 'idle', visible: '❯ 等待新输入', text: '❯ 等待新输入' });
  await h.bridge.handle(message('/t open w1:p1', 'idle-open'));
  let binding = h.bridge.store.forPane('w1:p1');
  await h.store.update(binding.chatId, binding.topicId, { cardId: null, turn: null, inputInteraction: null });
  binding = h.bridge.store.forPane('w1:p1');
  const state = h.bridge.state(binding);
  state.transcriptSource = { adapter: {} };
  h.bridge.initializeTranscript = async () => {};
  await h.bridge.handle(message('/usage', 'idle-usage', binding.topicId));
  const current = h.bridge.store.forPane('w1:p1');
  assert.ok(current.cardId, '/usage must leave a card with buttons in the same topic');
  const call = h.feishu.calls.findLast(c => c.id === current.cardId && (c.type === 'patch' || c.msgType === 'interactive'));
  assert.match(JSON.stringify(call?.card ?? call?.content), /"key":"refresh"/);
  assert.match(JSON.stringify(call?.card ?? call?.content), /Claude 额度：测试/);
  assert.ok(!h.feishu.calls.some(c => c.type === 'reply' && c.content === 'Claude 额度：测试'));
});
