import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {Store} from '../src/store.js';
import {StreamTurns} from '../src/stream-turn.js';

async function fixture(t) {
 const root=await mkdtemp(join(tmpdir(),'ft-closed-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const store=await new Store(join(root,'state.json')).load();await store.bind({chatId:'c',topicId:'t',paneId:'hc:t1',identity:{terminalId:'t1'},nonce:'nonce'});
 const calls=[];let closed=false,failOpen=false;
 const api={async streamCreate(){return 'entity'},async streamSend(){return 'message'},
  async streamContent(id,element,text,sequence,uuid){calls.push({kind:'content',text,sequence,uuid});if(closed)throw Object.assign(new Error('closed'),{code:'300309'})},
  async streamOpen(id,sequence,uuid){calls.push({kind:'open',sequence,uuid});closed=false;if(failOpen){failOpen=false;throw Error('response lost')}},
  async streamClose(id,sequence,uuid){calls.push({kind:'close',sequence,uuid});if(closed)throw Object.assign(new Error('closed'),{code:'300309'});closed=true}};
 const b={store,feishu:api,now:Date.now,deliveryEvents:new EventEmitter(),sameGeneration:(x,y)=>x?.generation===y?.generation,
  updateGeneration:async(x,patch)=>{const current=b.store.binding(x.chatId,x.topicId);if(current?.generation!==x.generation)return false;await b.store.update(x.chatId,x.topicId,patch);return true},rememberCard:async()=>{}};
 return {b,store,calls,stream:new StreamTurns(b),binding:()=>b.store.binding('c','t'),closeRemotely:()=>{closed=true},loseOpen:()=>{failOpen=true}};
}
const turn=text=>({id:'a',inputId:'a',agent:'Claude',adapter:'claude',status:'working',settled:false,text,streamText:text});

test('a remotely closed stream reopens and preserves the current output',async t=>{
 const h=await fixture(t);await h.stream.publish(h.binding(),turn('first'));h.closeRemotely();await h.stream.publish(h.binding(),turn('first second'));
 const ops=h.calls.filter(x=>x.kind==='content'||x.kind==='open');assert.deepEqual(ops.map(x=>[x.kind,x.sequence]),[['content',1],['content',2],['open',2],['content',3]]);
 const p=h.stream.current(h.binding()).streamTurns.a.parts[0];assert.equal(p.text,'first second');assert.equal(p.pending,undefined);assert.equal(p.closed,false);
});

test('a lost reopen response survives restart with the original UUID and saved output',async t=>{
 const h=await fixture(t);await h.stream.publish(h.binding(),turn('before'));h.closeRemotely();h.loseOpen();await assert.rejects(h.stream.publish(h.binding(),turn('before after')));
 const pending=h.stream.current(h.binding()).streamTurns.a.parts[0].pending;assert.equal(pending.kind,'open');assert.equal(pending.resumeContent,'before after');
 h.b.store=await new Store(h.store.file).load();const restarted=new StreamTurns(h.b);await restarted.publish(h.binding(),turn('before after'));
 const opens=h.calls.filter(x=>x.kind==='open');assert.equal(opens.length,2);assert.equal(opens[0].uuid,opens[1].uuid);assert.equal(opens[0].sequence,opens[1].sequence);
 // Streaming text lives in memory: the restarted instance owns the new buffer.
 assert.equal(restarted.current(h.binding()).streamTurns.a.parts[0].text,'before after');
});

test('suspending an already closed stream does not block menu publication',async t=>{
 const h=await fixture(t);await h.stream.publish(h.binding(),turn('before'));h.closeRemotely();assert.equal(await h.stream.suspend(h.binding(),'a'),'message');
 const p=h.stream.current(h.binding()).streamTurns.a.parts[0];assert.equal(p.closed,true);assert.equal(p.pending,undefined);assert.equal(p.sequence,1);
});

test('suspending an in-flight rejected content update retains its full text',async t=>{
 const h=await fixture(t);await h.stream.publish(h.binding(),turn('before'));h.closeRemotely();const turns=h.stream.current(h.binding()).streamTurns;turns.a.parts[0].pending={kind:'content',text:'before after',sequence:2,uuid:'pending'};
 await h.store.update('c','t',{streamTurns:turns});assert.equal(await h.stream.suspend(h.binding(),'a'),'message');
 const result=h.stream.current(h.binding()).streamTurns.a.parts[0];assert.equal(result.text,'before after');assert.equal(result.closed,true);assert.equal(result.pending,undefined);
});
