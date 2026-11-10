import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import * as realFs from 'node:fs/promises';
import { legacyHarness, message } from './helpers.js';
import { join } from 'node:path';
import { Store, auditRecord, appendAudit } from '../src/store.js';

async function fixture(t, options) {
  const dir = await mkdtemp(new URL('../.test-store-', import.meta.url));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: await new Store(join(dir, 'state.json'), options).load() };
}

const fsError = code => Object.assign(new Error('synthetic filesystem error'), { code });

test('Windows transient rename failures retry with bounded backoff and commit a transaction once', async t => {
  const delays = [], failures = [], attempts = [];
  const atomicFs = { ...realFs, async rename(from, to) {
    attempts.push(from);
    if (failures.length) {
      assert.equal(JSON.parse(await readFile(to, 'utf8')).bindings[0].title, 'before');
      throw fsError(failures.shift());
    }
    await realFs.rename(from, to);
  } };
  const { dir, store } = await fixture(t, { atomicFs, atomicPlatform: 'win32', atomicSleep: async ms => delays.push(ms) });
  await store.bind({ chatId: 'fixture-chat', topicId: 'fixture-topic', paneId: 'hc:t1', title: 'before' });
  attempts.length = 0; failures.push('EPERM', 'EBUSY', 'EACCES'); let changes = 0;
  await store.transaction(data => { changes++; data.bindings[0].title = 'after'; });
  assert.equal(changes, 1, 'the transaction callback must not be replayed');
  assert.equal(attempts.length, 4);
  assert.equal(new Set(attempts).size, 4, 'each attempt must use a fresh temporary file');
  assert.deepEqual(delays, [50, 100, 200]);
  assert.equal(store.list()[0].title, 'after');
  assert.deepEqual((await new Store(store.file).load()).list(), store.list());
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), []);
});

test('a partial temporary-file write is discarded before a Windows retry', async t => {
  const delays = [], temps = []; let fail = true;
  const atomicFs = { ...realFs, async open(file, flags, mode) {
    const handle = await realFs.open(file, flags, mode);
    if (flags !== 'wx') return handle;
    temps.push(file);
    if (!fail) return handle;
    fail = false;
    return { async writeFile(payload) { await handle.write(payload.slice(0, 12)); throw fsError('EBUSY'); },
      sync: () => handle.sync(), close: () => handle.close() };
  } };
  const { dir, store } = await fixture(t, { atomicFs, atomicPlatform: 'win32', atomicSleep: async ms => delays.push(ms) });
  await store.bind({ chatId: 'fixture-chat', topicId: 'fixture-topic', paneId: 'hc:t1' });
  assert.equal(temps.length, 2); assert.notEqual(temps[0], temps[1]);
  assert.deepEqual(delays, [50]);
  assert.deepEqual((await new Store(store.file).load()).list(), store.list());
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), []);
});

test('transient errors in mkdir, open, sync and close each retry safely on Windows', async t => {
  for (const phase of ['mkdir', 'open', 'sync', 'close']) {
    const delays = []; let fail = true;
    const atomicFs = { ...realFs,
      async mkdir(...args) {
        if (phase === 'mkdir' && fail) { fail = false; throw fsError('EPERM'); }
        return realFs.mkdir(...args);
      },
      async open(file, flags, mode) {
        if (phase === 'open' && fail && flags === 'wx') { fail = false; throw fsError('EACCES'); }
        const handle = await realFs.open(file, flags, mode);
        if (flags !== 'wx' || !['sync', 'close'].includes(phase)) return handle;
        return { writeFile: data => handle.writeFile(data),
          async sync() { if (phase === 'sync' && fail) { fail = false; throw fsError('EBUSY'); } return handle.sync(); },
          async close() { if (phase === 'close' && fail) { fail = false; throw fsError('EPERM'); } return handle.close(); } };
      },
    };
    const { dir, store } = await fixture(t, { atomicFs, atomicPlatform: 'win32', atomicSleep: async ms => delays.push(ms) });
    await store.bind({ chatId: 'fixture-chat', topicId: `topic-${phase}`, paneId: 'hc:t1' });
    assert.deepEqual(delays, [50], phase);
    assert.equal((await new Store(store.file).load()).list()[0].topicId, `topic-${phase}`);
    assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), []);
  }
});

test('a cleanup that stays locked fails closed without retrying the transaction', async t => {
  const delays = []; let attempts = 0, cleanupAttempts = 0, fail = false;
  const atomicFs = { ...realFs,
    async rename(from, to) { if (fail) { attempts++; throw fsError('EPERM'); } return realFs.rename(from, to); },
    async unlink(file) { if (fail) { cleanupAttempts++; throw fsError('EBUSY'); } return realFs.unlink(file); },
  };
  const { dir, store } = await fixture(t, { atomicFs, atomicPlatform: 'win32', atomicSleep: async ms => delays.push(ms) });
  await store.bind({ chatId: 'fixture-chat', topicId: 'fixture-topic', paneId: 'hc:t1', title: 'before' });
  fail = true;
  await assert.rejects(store.update('fixture-chat', 'fixture-topic', { title: 'after' }), { code: 'EPERM' });
  assert.equal(attempts, 1); assert.equal(cleanupAttempts, 6);
  assert.deepEqual(delays, [50, 100, 200, 400, 800]);
  assert.equal(store.list()[0].title, 'before');
  assert.equal((await new Store(store.file).load()).list()[0].title, 'before');
  fail = false;
  for (const name of (await readdir(dir)).filter(name => name.endsWith('.tmp'))) await realFs.unlink(join(dir, name));
});

test('persistent Windows sharing errors stop after five retries and leave memory and disk unchanged', async t => {
  const delays = []; let failing = false, attempts = 0;
  const atomicFs = { ...realFs, async rename(from, to) {
    if (failing) { attempts++; throw fsError('EACCES'); }
    await realFs.rename(from, to);
  } };
  const { dir, store } = await fixture(t, { atomicFs, atomicPlatform: 'win32', atomicSleep: async ms => delays.push(ms) });
  await store.bind({ chatId: 'fixture-chat', topicId: 'fixture-topic', paneId: 'hc:t1', title: 'before' });
  failing = true;
  await assert.rejects(store.update('fixture-chat', 'fixture-topic', { title: 'after' }), { code: 'EACCES' });
  assert.equal(attempts, 6);
  assert.deepEqual(delays, [50, 100, 200, 400, 800]);
  assert.equal(store.list()[0].title, 'before');
  assert.equal((await new Store(store.file).load()).list()[0].title, 'before');
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), []);
  failing = false;
  await store.update('fixture-chat', 'fixture-topic', { title: 'recovered' });
  assert.equal((await new Store(store.file).load()).list()[0].title, 'recovered');
});

test('other errors and non-Windows errors fail without retry', async t => {
  for (const [platform, code] of [['win32', 'ENOSPC'], ['linux', 'EPERM']]) {
    const delays = []; let attempts = 0;
    const atomicFs = { ...realFs, async mkdir() { attempts++; throw fsError(code); } };
    const { store } = await fixture(t, { atomicFs, atomicPlatform: platform, atomicSleep: async ms => delays.push(ms) });
    await assert.rejects(store.bind({ chatId: 'fixture-chat', topicId: 'fixture-topic', paneId: 'hc:t1' }), { code });
    assert.equal(attempts, 1); assert.deepEqual(delays, []); assert.deepEqual(store.list(), []);
  }
});

test('Windows temporary cleanup retries sharing violations without leaving partial files', async t => {
  const delays = []; let failWrite = true, failUnlink = true;
  const atomicFs = { ...realFs,
    async open(file, flags, mode) {
      const handle = await realFs.open(file, flags, mode);
      if (flags !== 'wx' || !failWrite) return handle;
      failWrite = false;
      return { async writeFile(payload) { await handle.write(payload.slice(0, 8)); throw fsError('EPERM'); },
        sync: () => handle.sync(), close: () => handle.close() };
    },
    async unlink(file) { if (failUnlink) { failUnlink = false; throw fsError('EBUSY'); } await realFs.unlink(file); },
  };
  const { dir, store } = await fixture(t, { atomicFs, atomicPlatform: 'win32', atomicSleep: async ms => delays.push(ms) });
  await store.bind({ chatId: 'fixture-chat', topicId: 'fixture-topic', paneId: 'hc:t1' });
  assert.deepEqual(delays, [50, 50]);
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), []);
  assert.deepEqual((await new Store(store.file).load()).list(), store.list());
});

test('a transient state-write error does not duplicate a user follow-up', async t => {
  const h = await legacyHarness(t);
  await h.bridge.handle(message('first synthetic input', 'first'));
  const topic = h.store.list()[0].topicId, delays = []; let failures = 2;
  h.store.atomicPlatform = 'win32'; h.store.atomicSleep = async ms => delays.push(ms);
  h.store.atomicFs = { ...realFs, async rename(from, to) {
    if (failures > 0) { failures--; throw fsError('EPERM'); }
    await realFs.rename(from, to);
  } };
  const before = h.fake.calls.filter(call => call.method === 'pane.send_text').length;
  const event = message('follow-up synthetic input', 'followup', topic);
  await h.bridge.handle(event); await h.bridge.handle(event);
  assert.equal(h.fake.calls.filter(call => call.method === 'pane.send_text').length, before + 1);
  assert.deepEqual(delays, [50, 100]);
});

test('unbound picker nonces survive restart, consume atomically once and cannot consume a replacement version', async t => {
  const { store } = await fixture(t);
  const card = { messageId: 'picker', chatId: 'chat', topicId: 'topic', nonce: 'first', createdAt: 0, entries: [] };
  await store.saveActionCard(card, 0);
  const restored = await new Store(store.file).load();
  assert.deepEqual(restored.actionCard('picker'), card);
  const claims = await Promise.all([restored.consumeActionCard(card), restored.consumeActionCard(card)]);
  assert.deepEqual(claims, [true, false]);
  await restored.saveActionCard({ ...card, nonce: 'second' }, 1);
  assert.equal(await restored.consumeActionCard(card), false);
  assert.equal((await new Store(store.file).load()).actionCard('picker').nonce, 'second');
  await restored.saveActionCard({ ...card, messageId: 'new' }, 600000);
  assert.equal(restored.actionCard('picker').nonce, 'second');
});
test('bindings, nonce, card and transcript survive atomic restart; uniqueness is enforced', async t => {
  const { dir, store } = await fixture(t);
  await store.bind({ chatId: 'oc_a', topicId: 'm1', paneId: 'w1:p1' });
  await store.update('oc_a', 'm1', { cardId: 'c1', lastTranscript: 'hello' });
  const b = store.binding('oc_a', 'm1'); assert.ok(b.nonce);
  const restored = await new Store(store.file).load(); assert.deepEqual(restored.list(), store.list());
  b.paneId = 'bad'; assert.equal(store.binding('oc_a', 'm1').paneId, 'w1:p1');
  await assert.rejects(store.bind({ chatId: 'oc_a', topicId: 'm2', paneId: 'w1:p1' }));
  await assert.rejects(store.bind({ chatId: 'oc_a', topicId: 'm1', paneId: 'w1:p2' }));
  assert.deepEqual((await readdir(dir)).filter(f => f.endsWith('.tmp')), []);
  await store.unbind('oc_a', 'm1'); assert.deepEqual(store.list(), []);
});

test('version-1 snapshots migrate with a preserved backup and existing recovery fields', async t => {
  const { store } = await fixture(t);
  const binding = { chatId: 'oc_a', topicId: 'topic', paneId: 'w1:p1',
    identity: { terminalId: 'terminal', workspaceId: 'w1', tabId: 'w1:t1' },
    nonce: 'screen-nonce', cardId: 'screen', lastTranscript: 'checkpoint',
    pendingCard: { nonce: 'pending', targetId: 'screen', uuid: 'retry-id', createdAt: 1, card: { elements: [] } } };
  const legacy = { version: 1, bindings: [binding], seen: ['event:old'] };
  const ft7 = { ...legacy, bindings: [{ ...binding, generation: 'ft7-generation', allowDesktop: true }],
    createdTerminals: ['terminal'], actionCards: [{ messageId: 'picker', chatId: 'oc_a', topicId: 'list',
      kind: 'list', createdAt: 1, nonce: 'picker-nonce', entries: [{ paneId: 'w1:p1', bindingTopic: 'topic', generation: 'ft7-generation' }] }] };
  for (const snapshot of [legacy, ft7]) {
    await writeFile(store.file, JSON.stringify(snapshot));
    await rm(store.file + '.v1.bak', { force: true });
    const restored = await new Store(store.file).load();
    assert.deepEqual(JSON.parse(await readFile(store.file + '.v1.bak', 'utf8')), snapshot);
    const migrated = { ...snapshot, version: 2, bindings: snapshot.bindings.map(b => ({ ...b, dormant: false, cli: null, cwd: null, sessionId: null })) };
    assert.deepEqual(restored.data, migrated);
    assert.equal(restored.binding('oc_a', 'topic').retiredCardId, undefined);
    assert.equal(restored.binding('oc_a', 'topic').pendingCard.previousCardId, undefined);
    await restored.claim(['event:new']);
    assert.deepEqual((await new Store(store.file).load()).list(), migrated.bindings);
    if (snapshot.actionCards) assert.deepEqual(restored.actionCard('picker'), snapshot.actionCards[0]);
  }
});
test('concurrent claims are durable, bounded, and dedupe both event and message IDs', async t => {
  const { store } = await fixture(t, { dedupeLimit: 4 });
  const claims = await Promise.all(Array.from({ length: 8 }, () => store.claim(['m1', 'e1'])));
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(await new Store(store.file).load().then(s => s.claim(['m1', 'e2'])), false);
  await store.claim(['m2', 'e2']); await store.claim(['m3', 'e3']);
  assert.equal(store.data.seen.length, 4); assert.equal(await store.claim(['m1']), true);
  assert.equal(await store.claim([]), false);
});

test('a known duplicate claim from a loaded observer cannot overwrite newer bindings or tree metadata', async t => {
  const { store } = await fixture(t);
  await store.claim(['message:already-claimed']);
  const observer = await new Store(store.file).load();
  await store.bind({ chatId: 'fixture-chat', topicId: 'fixture-child', paneId: 'hc:t1',
    identity: { terminalId: 'fixture-terminal' }, tree: { parentTopicId: 'fixture-parent' } });
  assert.equal(await observer.claim(['message:already-claimed']), false);
  assert.deepEqual((await new Store(store.file).load()).list(), store.list());
});
test('corrupt state fails closed and audit never contains typed input', async t => {
  const { dir, store } = await fixture(t);
  await writeFile(store.file, '{broken'); await assert.rejects(new Store(store.file).load());
  await writeFile(store.file, JSON.stringify({ version: 3, bindings: [], seen: [] }));
  await assert.rejects(new Store(store.file).load());
  const file = join(dir, 'audit.jsonl');
  const record = auditRecord({ openId: 'ou_a', topicId: 'm1', paneId: 'w1:p1', action: 'input', text: 'password-secret-中文' });
  await appendAudit(file, record);
  const log = await readFile(file, 'utf8');
  assert.ok(!log.includes('password-secret')); assert.equal(JSON.parse(log).hash.length, 64);
  assert.equal(record.length, Buffer.byteLength('password-secret-中文'));
});
