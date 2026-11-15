import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyHarness, message } from './helpers.js';

async function fixture(t) {
  const records=[];
  const adapter={locate:async()=> 'turns.jsonl', read:async(_path,cursor)=>({cursor:{offset:records.length},items:cursor?.atEnd?[]:records.slice(cursor?.offset??0)})};
  const h=await legacyHarness(t,{adapters:{claude:adapter}}), pane=h.fake.create();pane.agent='claude';pane.agent_status='idle';
  const created=[],updates=[],closed=[];let seq=0;
  Object.assign(h.feishu,{
    async streamCreate(card){const id=`entity-${++seq}`;created.push({id,card});return id;},
    async streamSend(topic,id,uuid){return `message-${id}`;},
    async streamContent(id,element,content,sequence,uuid){updates.push({id,element,content,sequence,uuid});},
    async streamOpen(id,sequence,uuid){},
    async streamClose(id,sequence,uuid){closed.push({id,sequence,uuid});},
  });
  await h.bridge.handle(message('/t open w1:p1','open'));
  const binding=()=>h.store.forPane('w1:p1');
  const poll=async(ms=0)=>{h.advance(ms);h.bridge.state(binding()).dirty=true;await h.bridge.tick();};
  return {h,pane,records,binding,poll,created,updates,closed};
}

test('rapid consecutive inputs each get their own card without previous-turn text',async t=>{
  const f=await fixture(t),topic=f.binding().topicId;
  await f.h.bridge.handle(message('question one','m1',topic));
  await f.h.bridge.handle(message('question two','m2',topic));
  assert.equal(f.created.length,2,'placeholders are created immediately for both inputs');
  f.records.push({role:'user',text:'question one'},{role:'assistant',text:'FIRST ANSWER'},
    {role:'user',text:'question two'},{role:'assistant',text:'SECOND ANSWER'});
  await f.poll();await f.poll(2500);await f.poll(2500);
  const first=f.updates.find(x=>x.content==='FIRST ANSWER'),second=f.updates.find(x=>x.content==='SECOND ANSWER');
  assert.ok(first);assert.ok(second);assert.notEqual(first.id,second.id);
  assert.ok(!f.updates.some(x=>x.id===second.id&&x.content.includes('FIRST ANSWER')));
});

test('one hey after a completed turn never streams rewrapped old screen content',async t=>{
  const f=await fixture(t),topic=f.binding().topicId;
  f.pane.visible='OLD RESPONSE UNWRAPPED\n❯';
  await f.h.bridge.handle(message('earlier question','single-prior',topic));
  f.records.push({role:'user',text:'earlier question'},{role:'assistant',text:'OLD RESPONSE UNWRAPPED'});
  await f.poll();await f.poll(2500);await f.poll(2500);
  const streamView=f.h.bridge.streamTurns.current(f.binding()).streamTurns;
  const prior=streamView['single-prior']?.parts?.[0] ?? Object.values(streamView??{}).at(-1)?.parts?.[0];
  assert.ok(prior);assert.ok(f.binding().turn?.text?.includes('OLD RESPONSE'));assert.equal(f.binding().turn.settled,true);
  f.pane.visible='OLD RESPONSE UNWRAPPED\n❯';f.pane.agent_status='idle';
  await f.h.bridge.handle(message('hey','single-hey',topic));
  f.pane.visible='OLD RESPONSE\nUNWRAPPED\n❯ hey\nThinking…';f.pane.agent_status='working';
  await f.poll(3000);await f.poll(2000);
  const newest=f.created.at(-1);assert.notEqual(newest.id,prior.entityId);
  assert.ok(!f.updates.some(x=>x.id===newest.id&&x.content.includes('OLD RESPONSE')));
  f.records.push({role:'user',text:'hey'},{role:'assistant',text:'NEW RESPONSE'});await f.poll(2500);
  assert.ok(f.updates.some(x=>x.id===newest.id&&x.content==='NEW RESPONSE'));
});

test('a slow session-follow scan does not block another topic output',async t=>{
  const f=await fixture(t),topic=f.binding().topicId;let release,timer;
  const gate=new Promise(resolve=>{release=resolve});
  f.h.bridge.scanSessions=async()=>gate;
  try {
    await f.h.bridge.handle(message('scan test','scan',topic));
    f.records.push({role:'user',text:'scan test'},{role:'assistant',text:'prompt output'});
    f.h.bridge.state(f.binding()).dirty = true;
    await Promise.race([f.h.bridge.tick({ waitForScan: false }),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('scan blocked output')),15000);})]);
    assert.ok(f.updates.some(x=>x.content==='prompt output'));
  } finally { clearTimeout(timer); release(); }
});

test('new terminal screen output streams before the transcript without showing old output',async t=>{
  const f=await fixture(t),topic=f.binding().topicId;
  f.pane.visible='❯ prior prompt\n● OLD ANSWER\n❯';
  await f.h.bridge.handle(message('new prompt','screen-stream',topic));
  f.pane.agent_status='working';f.pane.visible='❯ prior prompt\n● OLD ANSWER\n❯ new prompt\n● New partial';
  f.records.push({role:'user',text:'new prompt'});await f.poll(250);
  const first=f.updates.find(x=>x.content==='New partial');assert.ok(first);
  f.pane.visible='❯ prior prompt\n● OLD ANSWER\n❯ new prompt\n● New partial answer';await f.poll(250);
  assert.ok(f.updates.some(x=>x.id===first.id&&x.content==='New partial answer'));
  assert.ok(!f.updates.some(x=>x.id===first.id&&x.content.includes('OLD ANSWER')));
});

test('a menu closes the stream and patches controls on the same card',async t=>{
  const f=await fixture(t),topic=f.binding().topicId;
  await f.h.bridge.handle(message('menu prompt','menu',topic));
  f.records.push({role:'user',text:'menu prompt'},{role:'assistant',text:'Current answer'});await f.poll();
  const streamId=f.binding().cardId;
  f.pane.agent_status='blocked';f.pane.visible='Select an option\n> Choice A\n  Choice B\nEsc to cancel';
  await f.poll(2500);
  assert.equal(f.binding().cardId,streamId);assert.ok(f.closed.length>=1);
  const patches=f.h.feishu.calls.filter(c=>c.type==='patch'&&c.id===streamId);
  assert.ok(patches.length>0);assert.ok(JSON.stringify(patches.at(-1).card).includes('Choice A'));
});

test('timing telemetry contains phases and random trace IDs but no message content',async t=>{
  const f=await fixture(t),topic=f.binding().topicId,events=[];
  f.h.bridge.timing = event => events.push(event);
  await f.h.bridge.handle(message('private synthetic prompt','timing',topic));
  f.records.push({role:'user',text:'private synthetic prompt'},{role:'assistant',text:'private synthetic response'});
  await f.poll();await f.poll(2500);
  assert.ok(events.some(e=>e.phase==='event_received'));assert.ok(events.some(e=>e.phase==='input_written'));
  for (const phase of ['card_entity_request','card_entity_created','card_send_request','card_send_completed','card_created','card_updated'])
    assert.ok(events.some(e=>e.phase===phase), phase);
  assert.ok(!JSON.stringify(events).includes('private synthetic'));
  assert.equal(new Set(events.map(e=>e.trace)).size,1);
});

test('blocked input retry retains the original timing trace until written',async t=>{
  const f=await fixture(t),topic=f.binding().topicId,events=[];f.h.bridge.timing=event=>events.push(event);
  const send=f.h.bridge.backend.sendText.bind(f.h.bridge.backend);let attempts=0;
  f.h.bridge.backend.sendText=async(...args)=>{if(++attempts===1)throw Object.assign(new Error('busy'),{code:'agent_blocked'});return send(...args);};
  await f.h.bridge.handle(message('retry prompt','retry-trace',topic));
  await f.h.store.update(f.binding().chatId,topic,{queuedInputs:[{id:'queued',type:'input',text:'retry prompt'}]});
  f.h.advance(301000); // A long-lived queued input must not lose its trace.
  await f.h.bridge.input(f.binding(),'retry prompt');
  assert.equal(attempts,2);const received=events.find(e=>e.phase==='event_received'),written=events.find(e=>e.phase==='input_written');
  assert.ok(received);assert.ok(written);assert.equal(written.trace,received.trace);
});

test('stream updates keep the current turn on one card and preserve a long answer over continuation cards',async t=>{
  const f=await fixture(t),topic=f.binding().topicId,text='汉🙂a'.repeat(1000);
  await f.h.bridge.handle(message('long answer','long',topic));
  f.records.push({role:'user',text:'long answer'},{role:'assistant',text});
  await f.poll();await f.poll(2500);
  assert.ok(f.created.length>1);assert.equal(f.updates.map(x=>x.content).join(''),text);
});
