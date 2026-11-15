import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { Store } from '../src/store.js';
import { StreamTurns, splitStreamText } from '../src/stream-turn.js';
import { turnChunks } from '../src/turns.js';

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'ft-stream-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const store=await new Store(join(root,'state.json')).load();
  await store.bind({chatId:'c',topicId:'t',paneId:'hc:t1',identity:{terminalId:'t1'},nonce:'nonce'});
  const calls=[], contents=new Map();let n=0, failSend=false, failContent=false;
  const feishu={
    async streamCreate(card){const id=`card-${++n}`;calls.push({op:'create',id,card});return id;},
    async streamSend(topic,id,uuid){calls.push({op:'send',id,uuid});if(failSend){failSend=false;throw new Error('response lost')}return `message-${id}`;},
    async streamContent(id,element,text,sequence,uuid){calls.push({op:'content',id,element,text,sequence,uuid});if(failContent){failContent=false;throw new Error('response lost')}contents.set(id,text);},
    async streamOpen(id,sequence,uuid){calls.push({op:'open',id,sequence,uuid});},
    async streamClose(id,sequence,uuid){calls.push({op:'close',id,sequence,uuid});},
  };
  const b={store,feishu,now:Date.now,deliveryEvents:new EventEmitter(),sameGeneration:(a,c)=>a?.generation===c?.generation,
    updateGeneration:async(binding,patch)=>{const current=b.store.binding(binding.chatId,binding.topicId);if(current?.generation!==binding.generation)return false;await b.store.update(binding.chatId,binding.topicId,patch);return true;},
    rememberCard:async()=>{}};
  return {b,store,calls,contents,stream:new StreamTurns(b),binding:()=>store.binding('c','t'),failNextSend:()=>{failSend=true},failNextContent:()=>{failContent=true}};
}
const turn=(id,text,extra={})=>({id,inputId:id,agent:'Claude',adapter:'claude',path:'fixture',status:'working',settled:false,text,streamText:text,...extra});

test('split preserves every Unicode character and starts a continuation when needed',()=>{
  const text='😀汉a'.repeat(1100)+'tail';const parts=splitStreamText(text,1200);
  assert.ok(parts.length>1);assert.equal(parts.join(''),text);assert.ok(parts.every(x=>Array.from(x).length<=1200));
});

test('each input gets a distinct streaming card and its own cumulative output',async t=>{
  const h=await fixture(t),a=turn('a','first'),b=turn('b','second');
  await h.stream.start(h.binding(),'a');await h.stream.publish(h.binding(),a);
  await h.stream.start(h.binding(),'b');await h.stream.publish(h.binding(),b);
  const first=h.stream.current(h.store.binding('c','t')).streamTurns.a.parts[0],second=h.stream.current(h.store.binding('c','t')).streamTurns.b.parts[0];
  assert.notEqual(first.messageId,second.messageId);assert.equal(h.contents.get(first.entityId),'first');assert.equal(h.contents.get(second.entityId),'second');
  assert.ok(!h.contents.get(second.entityId).includes('first'));
});

test('long replies continue on new cards without loss or truncation',async t=>{
  const h=await fixture(t),text='😀汉字xyz'.repeat(600);await h.stream.publish(h.binding(),turn('long',text,{settled:true,status:'idle'}));
  const parts=h.stream.current(h.binding()).streamTurns.long.parts;assert.ok(parts.length>1);assert.equal(parts.map(p=>h.contents.get(p.entityId)).join(''),text);
  assert.ok(parts.every(p=>p.closed));assert.equal(h.calls.filter(c=>c.op==='close').length,parts.length);
});

test('completed stream metadata is pruned only after its turn is no longer active',async t=>{
  const h=await fixture(t);await h.stream.publish(h.binding(),turn('a','finished',{settled:true,status:'idle'}));
  await h.store.update('c','t',{turn:turn('b','new')});
  await h.stream.start(h.binding(),'b');
  assert.equal(h.stream.current(h.binding()).streamTurns.a,undefined);assert.ok(h.stream.current(h.binding()).streamTurns.b);
});

test('uncertain send and content updates retry their original idempotency keys and sequences',async t=>{
  const h=await fixture(t);h.failNextSend();await assert.rejects(h.stream.start(h.binding(),'x'));
  await h.stream.start(h.binding(),'x');const sends=h.calls.filter(c=>c.op==='send');assert.equal(sends.length,2);assert.equal(sends[0].uuid,sends[1].uuid);
  h.failNextContent();await assert.rejects(h.stream.publish(h.binding(),turn('x','hello')));
  const reloaded=await new Store(h.store.file).load();h.b.store=reloaded;
  await new StreamTurns(h.b).publish(reloaded.binding('c','t'),turn('x','hello'));const updates=h.calls.filter(c=>c.op==='content');
  assert.equal(updates.length,2);assert.equal(updates[0].uuid,updates[1].uuid);assert.equal(updates[0].sequence,updates[1].sequence);
});

test('an interim screen preview is not replaced by an older transcript prefix',async t=>{
  const h=await fixture(t);await h.stream.start(h.binding(),'x');await h.stream.preview(h.binding(),'x','hello world');
  await h.stream.publish(h.binding(),turn('x','hello'));assert.equal(h.calls.filter(c=>c.op==='content').length,1);
  await h.stream.publish(h.binding(),turn('x','hello world!',{settled:true,status:'idle'}));
  const p=h.stream.current(h.binding()).streamTurns.x.parts[0];assert.equal(h.contents.get(p.entityId),'hello world!');
});

test('a blocked card can reopen and continue with increasing CardKit sequences',async t=>{
  const h=await fixture(t);
  await h.stream.publish(h.binding(),turn('x','start',{status:'blocked'}));
  assert.equal(h.stream.current(h.binding()).streamTurns.x.parts[0].closed,true);
  await h.stream.publish(h.binding(),turn('x','start continued'));
  const operations=h.calls.filter(c=>['content','close','open'].includes(c.op));
  assert.deepEqual(operations.map(x=>x.sequence),[1,2,3,4]);
  assert.deepEqual(operations.map(x=>x.op),['content','close','open','content']);
});

test('transcript retains full text and associates a matched input with its new turn',()=>{
  const input={id:'input-id',prefix:'hello',length:5,hash:'fixture-hash',sentAt:1,expires:100,terminalId:'t1'};
  const text='A'.repeat(4000);const result=turnChunks([{role:'user',text:'hello',ts:2},{role:'assistant',text}],null,{key:'claude',path:'x'},'Claude','working',[input],()=> 'fixture-hash',{now:3,terminalId:'t1'});
  const item=result.chunks.find(c=>c.turn).turn;assert.equal(item.inputId,'input-id');assert.equal(item.streamText,text);assert.equal(item.fullText,text);
});

test('an input-keyed stream entry without a turn id is closed and pruned', async t => {
  const h = await fixture(t);
  const binding = h.binding();
  // What start() leaves behind when the transcript turn never adopts the key.
  const entries = h.stream.current(binding).streamTurns;
  entries['orphan-input'] = { turnId: null, createdAt: 0,
    parts: [{ messageUuid: 'u', sequence: 0, text: 'stuck', closed: false, messageId: 'm-orphan', entityId: 'e-orphan' }] };
  await h.stream.save(binding, entries);
  const pruned = await h.stream.prune(binding, { maxAgeMs: 60000 });
  assert.equal(pruned, true);
  assert.equal(h.stream.current(binding).streamTurns['orphan-input'], undefined, 'no orphan entry is left behind');
  assert.ok(h.calls.some(c => c.op === 'close' && c.id === 'e-orphan'), 'its card is closed first');
});
