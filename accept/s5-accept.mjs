// Isolated S5 acceptance. This file lives on the VPS alongside a copy of the
// candidate runtime. It records successful Feishu API writes and transcript
// batches, never inferred output from the periodically persisted streamCards.
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
const RT = process.env.FTMS_RT || '/home/ubuntu/work/ftms-accept/rt-s5-after';
const DIR = '/home/ubuntu/work/ftms-accept/s5-iso';
const STATE = `${DIR}/state/bridge.json`, AUDIT = `${DIR}/audit.jsonl`;
const { loadConfig } = await import(`${RT}/src/config.js`);
const { prepareEnvironment } = await import(`${RT}/src/runtime.js`);
const { Feishu } = await import(`${RT}/src/feishu.js`);
const { FeishuWSClient } = await import(`${RT}/src/feishu-ws.js`);
const { createBridge, createConfigRegistry, createBackends } = await import(`${RT}/src/lib.js`);
const { Bridge } = await import(`${RT}/src/bridge.js`);
const { StreamTurns } = await import(`${RT}/src/stream-turn.js`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const origin = Date.now();
const say = (...xs) => console.log(`[${((Date.now() - origin) / 1000).toFixed(1)}s]`, ...xs);
const normalize = text => String(text ?? '').replace(/\s+/gu, '').replace(/\u200b/gu, '');
const charLen = text => Array.from(text ?? '').length;
prepareEnvironment();
const config = await loadConfig();
Object.assign(config, { stateFile: STATE, auditFile: AUDIT, idleMinutes: 600, mirrorMode: false, sessionFollow: 'warn' });
const chatId = config.chatIds[0];
const backend = createBackends(config, { onError: code => say('backend_error', code) });
const paneId = String(process.env.FTMS_PANE || '');
if (!/^hc:[\w-]+$/.test(paneId)) throw Error('Create an external pane with --label ft.mirror=off and set FTMS_PANE=hc:<id>');
const pane = await backend.get(paneId);
if (!pane) throw Error(`Missing pane ${paneId}`);
const credentials = { appId: process.env.FEISHU_APP_ID, appSecret: process.env.FEISHU_APP_SECRET };
const transport = new Feishu({ ...credentials, ws: new FeishuWSClient(credentials) });
const api = (method, url, data) => transport.client.request({ method, url, data });
const root = await api('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
  receive_id: chatId, msg_type: 'interactive', content: JSON.stringify({ schema: '2.0', config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: 'S5 长回复隔离验收' } },
    body: { elements: [{ tag: 'markdown', content: '仅测试话题' }] } }) });
const topicId = root?.data?.message_id;
if (!topicId) throw Error('Topic root not created');
say('OWN_TOPIC', topicId);
await fs.mkdir(`${DIR}/state`, { recursive: true });
await fs.writeFile(STATE, JSON.stringify({ version: 2, bindings: [{ chatId, topicId, paneId, identity: backend.identity(pane),
  cli: 'claude', cwd: '/home/ubuntu/work', dormant: false, generation: randomUUID(), queuedInputs: [], cardId: null }],
  seen: [], groupEngines: { [chatId]: 'claude' }, cardSchemas: {} }));
const state = async () => JSON.parse(await fs.readFile(STATE, 'utf8')).bindings[0];
const emitted = [], cardOrder = [], cardIds = new Set(), cardContents = new Map(), observed = [];
for (const name of ['streamSend', 'streamContent', 'streamClose', 'reply', 'patch']) {
  const original = transport[name].bind(transport);
  transport[name] = async (...args) => {
    const value = await original(...args), at = Date.now();
    emitted.push({ at, name, cardId: args[0], text: name === 'streamContent' ? args[2] : '' });
    if (name === 'streamSend') {
      // one card entity for each successive 1200-codepoint segment
      cardOrder.push(args[1]); cardIds.add(args[1]);
    }
    if (name === 'streamContent') cardContents.set(args[0], String(args[2]));
    return value;
  };
}
let streamCore;
const originalBatch = Bridge.prototype.transcriptBatch;
Bridge.prototype.transcriptBatch = async function (binding) {
  const batch = await originalBatch.call(this, binding);
  for (const chunk of batch?.chunks ?? []) if (chunk.turn?.streamText) {
    observed.push({ at: Date.now(), source: 'transcript', turnId: chunk.turn.id, text: chunk.turn.streamText,
      settled: chunk.turn.settled, inputId: chunk.turn.inputId });
  }
  return batch;
};
const originalPreview = StreamTurns.prototype.preview;
StreamTurns.prototype.preview = async function (binding, key, text, agent) {
  streamCore = this;
  observed.push({ at: Date.now(), source: 'screen', key, text });
  return originalPreview.call(this, binding, key, text, agent);
};
const originalPublish = StreamTurns.prototype.publish;
StreamTurns.prototype.publish = async function (binding, turn) {
  streamCore = this;
  return originalPublish.call(this, binding, turn);
};
const bridge = createBridge({ config, transport, registry: createConfigRegistry(config), backends: backend,
  storeFile: STATE, auditFile: AUDIT, log: () => {}, timing: e => {
    if (['first_screen_output', 'first_transcript_output', 'turn_final'].includes(e.phase)) say('timing', e.phase, e.elapsedMs);
  } });
const message = (id, text) => ({ schema: '2.0', header: { event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
  event: { sender: { sender_id: { open_id: config.operatorOpenIds[0] }, sender_type: 'user' },
    message: { message_id: id, chat_id: chatId, chat_type: 'group', message_type: 'text', content: JSON.stringify({ text }),
      root_id: topicId, thread_id: 'omt_s5iso', create_time: String(Date.now()) } } });
const cards = () => cardOrder.map(id => cardContents.get(id) ?? '').join('');
const frames = () => emitted.filter(e => e.name === 'streamContent' && cardIds.has(e.cardId));
try {
  await bridge.start({ timers: true });
  // First input discovers the CLI transcript. It can be missed while the
  // bridge initializes its cursor; the measured input is sent only afterward.
  await bridge.handle(message(`om_xs5probe${Date.now()}`, '只回复：准备好了。'));
  let checkpointReady = false;
  for (let i = 0; i < 240; i++) {
    const b = await state();
    if (b.transcript?.path && b.transcript?.cursor) { checkpointReady = true; break; }
    await sleep(500);
  }
  if (!checkpointReady) throw Error('Transcript cursor did not initialize before warm-up');
  say('CHECKPOINT_READY');
  const warmId = `om_xs5warm${Date.now()}`;
  await bridge.handle(message(warmId, '只回复：就绪。'));
  let warm = false;
  for (let i = 0; i < 360; i++) {
    await sleep(500);
    const b = await state();
    if (b.turn?.settled && b.transcript?.path && /就绪/.test(b.turn?.text ?? '')) { warm = true; break; }
  }
  if (!warm) throw Error('Warm-up did not settle and establish transcript in 180 seconds');
  say('WARMUP', 'turn', (await state()).turn?.id, 'transcript', Boolean((await state()).transcript?.path));
  emitted.length = 0; cardOrder.length = 0; cardIds.clear(); cardContents.clear(); observed.length = 0;
  const prompt = '以“城市雨水管网的设计、建设和运维”为主题，用中文写不少于 8000 汉字的连续详细技术讲解。' +
    '分为六大节，每节至少 1400 汉字，写清示例数据、假设、公式与实际操作步骤；依次逐节写完全部正文，不要概述或改成提纲。' +
    '第一节完成后调用 Bash 工具执行 pwd；第三节完成后调用 Bash 工具执行 date；第五节完成后调用 Bash 工具执行 whoami。' +
    '这些命令只作验收标记；必须继续写后面的章节，不用 sleep、不用后台任务。最后一节写完才停止。';
  const startedAt = Date.now();
  await bridge.handle(message(`om_xs5long${startedAt}`, prompt));
  let measuredId = null, settled = false, final = null, finishedAt = null;
  for (let i = 0; i < 1400; i++) {
    await sleep(500);
    const b = await state();
    const current = observed.filter(x => x.source === 'transcript' && x.at >= startedAt && x.inputId && x.turnId);
    if (!measuredId && current.length) { measuredId = current[0].turnId; say('MEASURED_TURN', measuredId); }
    // Store turn.settled is written before the entire 1200-character card chain
    // has reached Feishu. Wait for the FINAL normalized text and every close.
    const last = measuredId && current.filter(x => x.turnId === measuredId).at(-1);
    if (last?.settled && b.turn?.id === measuredId && b.turn.settled) {
      settled = true; final = b.turn; finishedAt ??= Date.now();
      const entry = streamCore?.current(b)?.streamTurns?.[b.streamActiveKey];
      if (normalize(cards()) === normalize(last.text) && entry?.parts?.length && entry.parts.every(p => p.closed)) {
        say('DELIVERY_COMPLETE', 'postSettleMs', Date.now() - finishedAt, 'parts', entry.parts.length);
        break;
      }
    }
    if (i && i % 60 === 0) say('progress', { seconds: Math.round((Date.now() - startedAt) / 1000),
      transcript: charLen(last?.text), cards: charLen(cards()), frames: frames().length, turn: b.turn?.id, settled: b.turn?.settled });
  }
  const b = await state(); final ??= b.turn;
  const measured = observed.filter(x => x.source === 'transcript' && x.turnId === measuredId && x.at >= startedAt);
  const lastText = measured.at(-1)?.text ?? '';
  // A committed increment is reflected once its new suffix appears across all
  // currently published card segments. Measure every increment, including failures.
  const contentFrames = frames();
  const latencies = [], fullPropagationMs = [], unmatched = [], transcriptLatencySamples = [];
  // Replay successful writes so a preview that arrived before a transcript
  // sample is credited at its actual earlier time, not from the final snapshot.
  for (const [i, sample] of measured.entries()) {
    const prev = measured[i - 1]?.text ?? '';
    if (sample.text === prev) continue;
    const delta = normalize(sample.text.startsWith(prev) ? sample.text.slice(prev.length) : sample.text);
    if (!delta) continue;
    const prefix = delta.slice(0, 24), suffix = normalize(sample.text).slice(-24);
    const atSample = new Map();
    for (const f of contentFrames) if (f.at <= sample.at) atSample.set(f.cardId, f.text);
    const already = normalize(cardOrder.map(id => atSample.get(id) ?? '').join('')).includes(prefix);
    const first = already ? sample.at : contentFrames.find(f => f.at >= sample.at && normalize(f.text).includes(prefix))?.at;
    const all = contentFrames.find(f => f.at >= sample.at && normalize(f.text).includes(suffix))?.at;
    if (first != null) {
      latencies.push(first - sample.at);
      transcriptLatencySamples.push({ observedAt: sample.at, chars: charLen(sample.text), delayMs: first - sample.at });
    } else unmatched.push({ at: sample.at, len: charLen(sample.text), prefix });
    if (all != null) fullPropagationMs.push(all - sample.at);
  }
  const screenSamples = observed.filter(x => x.source === 'screen' && x.at >= startedAt);
  const screenLatencies = [], unmatchedScreen = [], screenLatencySamples = [];
  for (const [i, sample] of screenSamples.entries()) {
    const prev = screenSamples[i - 1]?.key === sample.key ? screenSamples[i - 1].text : '';
    const delta = normalize(sample.text.startsWith(prev) ? sample.text.slice(prev.length) : sample.text);
    if (!delta) continue;
    const prefix = delta.slice(0, 24);
    const hit = contentFrames.find(f => f.at >= sample.at && normalize(f.text).includes(prefix));
    if (hit) {
      screenLatencies.push(hit.at - sample.at);
      screenLatencySamples.push({ observedAt: sample.at, chars: charLen(sample.text), delayMs: hit.at - sample.at });
    } else unmatchedScreen.push({ at: sample.at, len: charLen(sample.text), prefix });
  }
  const inMemory = streamCore?.current(b)?.streamTurns ?? {};
  const leftovers = Object.entries(inMemory).filter(([key, e]) => !e.turnId || (e.parts ?? []).some(p => !p.closed))
    .map(([key]) => key);
  const result = { settled, durationSec: Math.round((Date.now() - startedAt) / 1000),
    transcriptChars: charLen(lastText), cardChars: charLen(cards()), transcriptSamples: measured.length,
    matchedSamples: latencies.length, unmatched, maxLatencyMs: latencies.length ? Math.max(...latencies) : null,
    screenSamples: screenSamples.length, matchedScreenSamples: screenLatencies.length, unmatchedScreen,
    maxScreenLatencyMs: screenLatencies.length ? Math.max(...screenLatencies) : null,
    maxFullPropagationMs: fullPropagationMs.length ? Math.max(...fullPropagationMs) : null,
    finalEqual: normalize(cards()) === normalize(lastText), streamContentFrames: contentFrames.length,
    toolCount: final?.toolCount ?? 0, clippedFrames: emitted.filter(x => /仅显示末尾/.test(x.text)).length,
    leftovers, cardCount: cardOrder.length };
  say('RESULT', JSON.stringify(result));
  await fs.writeFile(`${DIR}/result.json`, JSON.stringify({ topicId, result, transcriptLatencySamples,
    screenLatencySamples, observed, cards: cardOrder.map(id => ({ id, content: cardContents.get(id) })), emitted }, null, 2));
  if (!settled || result.durationSec <= 120 || result.transcriptChars < 6000 || result.toolCount < 1 ||
      !result.transcriptSamples || !result.screenSamples ||
      !result.finalEqual || result.leftovers.length || result.clippedFrames || result.unmatched.length ||
      result.unmatchedScreen.length || result.maxLatencyMs > 3000 || result.maxScreenLatencyMs > 3000)
    process.exitCode = 1;
} finally {
  await bridge.stop().catch(() => {});
}
