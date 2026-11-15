import test from 'node:test';
import assert from 'node:assert/strict';
import { message } from './helpers.js';
import { coreHarness } from './ft25-helper.js';
import { rootTitle } from '../src/topics.js';

const withdrawn = () => Object.assign(new Error('withdrawn'), { code: '230011' });

test('a deleted topic root is withdrawn, never rewritten, and reopens under the session title', async t => {
  const h = await coreHarness(t);
  const term = h.hc.create({ title: 'Phone latency', foreground: { pid: 202, name: 'claude', cwd: '/tmp/project', argv: ['claude'] }, output: '❯ ' });
  await h.process(202, 200, 'hc:t1');
  await h.bridge.handle(message('/t open hc:t1', 'p4-open'));
  await h.poll();
  const opened = h.store.forPane('hc:t1');
  assert.equal(opened.topicRoot.publishedTitle, 'Phone latency · t1', 'a root card shows the session name and hc address');

  // The user deletes the topic in Feishu: every write to that root now fails
  // the way Feishu answers a withdrawn message.
  const originalPatch = h.feishu.patch.bind(h.feishu);
  h.feishu.patch = async (id, card) => { if (id === opened.topicId) throw withdrawn(); return originalPatch(id, card); };
  h.feishu.getMessage = async id => id === opened.topicId ? { deleted: true } : { deleted: false };
  // The session renames itself afterwards; the title sync hits the dead root.
  await h.bridge.tick();
  term.title = 'Renamed after delete';
  h.advance(1000); await h.bridge.tick();
  h.advance(15000); await h.bridge.tick();

  const marked = h.store.forPane('hc:t1');
  assert.equal(marked.topicWithdrawn, true);
  assert.ok(h.audits.some(record => record.action === 'topic_withdrawn'));
  const before = h.feishu.calls.filter(c => c.type === 'reply' && c.topicId === opened.topicId).length;
  for (let i = 0; i < 5; i += 1) { h.advance(5000); await h.bridge.tick(); }
  assert.equal(h.feishu.calls.filter(c => c.type === 'reply' && c.topicId === opened.topicId).length, before,
    'nothing may be written into the deleted topic');

  // New activity has to reach the phone: a fresh topic opens, same session.
  const state = h.bridge.state(h.store.forPane('hc:t1'));
  state.status = 'blocked';
  state.menu = { kind: 'list', title: 'Pick one', items: [{ label: 'A', key: 'A' }], cursorIndex: 0 };
  await h.bridge.tick();
  const fresh = h.store.list().find(b => b.paneId === 'hc:t1');
  assert.ok(fresh, 'the session keeps a binding');
  assert.notEqual(fresh.topicId, opened.topicId, 'the reopened topic is a new one');
  assert.equal(h.store.binding(opened.chatId, opened.topicId), undefined, 'the deleted topic is unbound');
  const roots = h.feishu.calls.filter(c => c.type === 'send' && c.text?.header);
  assert.match(roots.at(-1).text.header.title.content, / · t1$/);
});

test('rootTitle appends the hc address once and leaves other panes alone', () => {
  assert.equal(rootTitle({ pane_id: 'hc:t9r', title: '延迟问题' }), '延迟问题 · t9r');
  assert.equal(rootTitle({ pane_id: 'hc:t9r', title: '延迟问题 · t9r' }), '延迟问题 · t9r');
  assert.equal(rootTitle({ pane_id: 'w1:p1', title: 'fixture' }), 'fixture');
});
