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
  assert.ok(calls.some(c => c.type === 'reply' && c.topicId === binding.topicId && c.content === 'Claude 额度：五小时余量 0%'));
  assert.ok(!calls.some(c => c.type === 'send' && c.text === 'Claude 额度：五小时余量 0%'));
  const updated = h.bridge.store.forPane('w1:p1');
  assert.ok(updated.cardId, 'topic card remains the interaction entry point');
  const card = h.feishu.calls.findLast(c => c.id === updated.cardId && (c.type === 'patch' || c.msgType === 'interactive'));
  assert.match(JSON.stringify(card?.card ?? card?.content), /Esc 取消/);
});
