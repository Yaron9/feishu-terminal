import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridge } from '../src/bridge.js';

const footer = '  gpt-5.6-luna medium · ~\\AGI\\Munger';
function fake(screens) {
  const keys = [], errors = [];
  let i = 0;
  return {
    keys, errors,
    config: { submitCheckMs: 0 },
    backend: {
      async read() { const text = screens[Math.min(i, screens.length - 1)]; i++; return { read: { text } }; },
      async sendKeys(_pane, k) { keys.push(k); },
    },
    onError: code => errors.push(code),
  };
}
const run = (b, text) => Bridge.prototype.confirmSubmit.call(b, { paneId: 'hc:t1' }, text);

test('a message left in the codex composer gets one more Enter', async () => {
  const stuck = ['• BLUE-42', '', '› 验收4：暗号是什么？只回复暗号加 -LIVE', '', footer].join('\n');
  const done = ['› 验收4：暗号是什么？只回复暗号加 -LIVE', '• BLUE-42-LIVE', '', '› Ask Codex to do anything', footer, '  ? for shortcuts'].join('\n');
  const b = fake([stuck, done]);
  assert.equal(await run(b, '验收4：暗号是什么？只回复暗号加 -LIVE'), true);
  assert.deepEqual(b.keys, [['enter']]);
  assert.deepEqual(b.errors, ['codex_submit_retry']);
});

test('a submitted message is never re-entered even though history shows it', async () => {
  const working = ['› 你好', '• Working (3s)', '', '› Ask Codex to do anything', footer].join('\n');
  const b = fake([working]);
  assert.equal(await run(b, '你好'), false);
  assert.deepEqual(b.keys, []);
});

test('history line followed by output is not treated as the composer', async () => {
  const screen = ['› 你好', '• 你好！', footer].join('\n');
  const b = fake([screen]);
  assert.equal(await run(b, '你好'), false);
  assert.deepEqual(b.keys, []);
});

test('at most two extra Enters, and a read failure is silent', async () => {
  const stuck = ['› 你好', footer].join('\n');
  const b = fake([stuck, stuck, stuck]);
  await run(b, '你好');
  assert.equal(b.keys.length, 2);
  const broken = { ...fake([]), backend: { read: async () => { throw new Error('x'); }, sendKeys: async () => {} } };
  assert.equal(await run(broken, '你好'), false);
});
