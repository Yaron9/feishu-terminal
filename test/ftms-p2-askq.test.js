import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { detectMenu } from '../src/menus.js';
import { menuElements } from '../src/render.js';
import { legacyHarness, message } from './helpers.js';

const fixture = async name => readFile(new URL(`./fixtures/ftms-p2-askq-${name}.txt`, import.meta.url), 'utf8');
const callbacks = card => JSON.stringify(card).match(/"key":"(?:menu:select:\d+|[12])"/g) ?? [];

test('real two question Claude screen gives each tab option callbacks and a working Submit', async () => {
  const [q1, q2, submit] = await Promise.all(['q1', 'q2', 'submit'].map(fixture));
  for (const [screen, expected, questionLength, descriptionLength] of [[q1, 3, 126, 122], [q2, 2, 90, 59]]) {
    const menu = detectMenu(screen, { status: 'working', cli: 'claude' });
    assert.equal(menu.kind, 'list');
    assert.equal(menu.title.length, questionLength, 'wrapped question must remain complete');
    assert.equal(menu.items[0].sublabel.replace(/\n/g, '').length, descriptionLength);
    assert.equal(menu.items.length, expected + 2, 'screen includes the Other and Chat control');
    const buttons = menuElements({ menu, topicId: 'fixture', nonce: 'fixture' });
    const keys = callbacks(buttons);
    for (let i = 0; i < expected; i += 1) assert.ok(keys.includes(`"key":"menu:select:${i}"`));
  }
  const review = detectMenu(submit, { status: 'working', cli: 'claude' });
  assert.equal(review.kind, 'numbered');
  assert.deepEqual(review.items.map(item => item.label), ['Submit answers', 'Cancel']);
});

test('second question and Submit render actionable callbacks in the same topic card', async t => {
  const h = await legacyHarness(t);
  const pane = h.fake.create(), q2 = await fixture('q2'), submit = await fixture('submit');
  Object.assign(pane, { agent: 'claude', agent_status: 'working', visible: q2, text: q2 });
  await h.bridge.handle(message('/t open w1:p1', 'p2-open'));
  await h.bridge.tick();
  let b = h.store.forPane('w1:p1');
  let card = h.feishu.calls.findLast(c => c.id === b.menuCardId && (c.type === 'patch' || c.msgType === 'interactive'));
  assert.ok(callbacks(card?.card ?? card?.content).includes('"key":"menu:select:1"'));
  Object.assign(pane, { visible: submit, text: submit });
  h.bridge.state(b).dirty = true;
  h.advance(2000); await h.bridge.tick();
  b = h.store.forPane('w1:p1');
  card = h.feishu.calls.findLast(c => c.id === b.menuCardId && (c.type === 'patch' || c.msgType === 'interactive'));
  assert.ok(callbacks(card?.card ?? card?.content).includes('"key":"1"'));
});

test('second question and final Submit clicks send the correct keys once', async t => {
  const h = await legacyHarness(t);
  const pane = h.fake.create(), screen = await fixture('q2'), submit = await fixture('submit');
  Object.assign(pane, { agent: 'claude', agent_status: 'working', visible: screen, text: screen });
  await h.bridge.handle(message('/t open w1:p1', 'p2-click-open'));
  await h.bridge.tick();
  const b = h.store.forPane('w1:p1');
  assert.equal(b.cardMenu?.items?.length, 4);
  await h.bridge.handle({ kind: 'button', eventId: randomUUID(), chatId: b.chatId, topicId: b.topicId,
    openId: 'ou_test', messageId: b.menuCardId, nonce: b.menuNonce, key: 'menu:select:1' });
  const keys = () => h.fake.calls.filter(call => call.method === 'pane.send_keys').map(call => call.params.keys);
  assert.deepEqual(keys(), [['down', 'enter']]);
  Object.assign(pane, { visible: submit, text: submit });
  h.bridge.state(b).dirty = true;
  h.advance(2000); await h.bridge.tick();
  const review = h.store.forPane('w1:p1');
  assert.equal(review.cardMenu?.kind, 'numbered');
  await h.bridge.handle({ kind: 'button', eventId: randomUUID(), chatId: review.chatId, topicId: review.topicId,
    openId: 'ou_test', messageId: review.menuCardId, nonce: review.menuNonce, key: '1' });
  assert.deepEqual(keys(), [['down', 'enter'], ['1']]);
});

test('an unchanged open menu does no card work on later ticks', async t => {
  const h = await legacyHarness(t);
  const pane = h.fake.create(), screen = await fixture('q2');
  Object.assign(pane, { agent: 'claude', agent_status: 'working', visible: screen, text: screen });
  await h.bridge.handle(message('/t open w1:p1', 'spin-open'));
  await h.bridge.tick();
  const first = h.store.forPane('w1:p1');
  assert.ok(first.menuCardId, 'the menu card is published once');
  const interactive = h.feishu.calls.filter(c => c.type === 'reply' && c.msgType === 'interactive').length;
  const patches = h.feishu.calls.filter(c => c.type === 'patch').length;
  const lists = () => h.fake.calls.filter(c => ['pane.list', 'agent.list'].includes(String(c.method))).length;
  const listsBefore = lists();
  // 40 ticks ≈ 10 s of an idle, unchanged open menu.
  for (let i = 0; i < 40; i += 1) { h.advance(250); await h.bridge.tick(); }
  assert.equal(h.feishu.calls.filter(c => c.type === 'reply' && c.msgType === 'interactive').length, interactive,
    'no extra menu card is sent while the menu is unchanged');
  assert.ok(h.feishu.calls.filter(c => c.type === 'patch').length - patches <= 2,
    'and no repeated card rebuild reaches Feishu');
  // The menu-air-spin guard must also stop the per-tick pane list and card render.
  // Before the guard each tick listed panes and agents for the menu itself.
  // Measured: 20 for 40 ticks after the guard vs 88 before it (≈2.2/tick).
  assert.ok(lists() - listsBefore <= 30, 'the open menu adds no pane list of its own: ' + (lists() - listsBefore));
});

test('Claude control rows are never answer options on the phone card', async t => {
  const q2 = await fixture('q2');
  const menu = detectMenu(q2, { status: 'working', cli: 'claude' });
  assert.equal(menu.items.length, 4);
  assert.equal(menu.items[2].control, 'other', '"Type something." is a control');
  assert.equal(menu.items[3].control, 'discuss', '"Chat about this" is a control');
  const keys = menuElements({ menu, topicId: 'fixture', nonce: 'n' })
    .flatMap(element => (element.behaviors ?? []).map(behavior => behavior.value.key));
  assert.deepEqual(keys.filter(key => key.startsWith('menu:select:')), ['menu:select:0', 'menu:select:1']);
  assert.ok(keys.includes('menu:other:2'));
  assert.ok(keys.includes('menu:discuss:3'));
  assert.ok(!keys.includes('menu:select:2'), 'selecting "Type something" aborted the whole form in production');
});

test('tapping "自己填写" moves the cursor there without recording an answer', async t => {
  const h = await legacyHarness(t);
  const pane = h.fake.create(), screen = await fixture('q2');
  Object.assign(pane, { agent: 'claude', agent_status: 'working', visible: screen, text: screen });
  await h.bridge.handle(message('/t open w1:p1', 'control-open'));
  await h.bridge.tick();
  const b = h.store.forPane('w1:p1');
  await h.bridge.handle({ kind: 'button', eventId: randomUUID(), chatId: b.chatId, topicId: b.topicId,
    openId: 'ou_test', messageId: b.menuCardId, nonce: b.menuNonce, key: 'menu:other:2' });
  const sent = h.fake.calls.filter(call => call.method === 'pane.send_keys').map(call => call.params.keys);
  assert.deepEqual(sent, [['down', 'down', 'enter']]);
  assert.equal(h.store.forPane('w1:p1').menuSelected ?? null, null, 'no choice is recorded for a control row');
});
