import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { HcBackend } from '../src/backends/hc.js';
import { Backends } from '../src/backends/index.js';
import { Bridge } from '../src/bridge.js';
import { SessionFollow } from '../src/session-follow.js';
import { terminalInScope, remoteTerminalAddress } from '../src/terminal-scope.js';
import { harness, message } from './helpers.js';

function fakeHc() {
  const calls=[];
  const terminal = address => ({ address, state:'live', created_ms:1, pid:2, reported:true, status:{state:'idle'} });
  const client={
    async request(method,params,onHello=()=>{}) {calls.push({method,params});onHello({core:{id:'core'}});
      if(method==='terminal.list')return {terminals:[terminal('t1'),terminal('mac/t2'),terminal('win2/t3')]};
      if(method==='terminal.get')return terminal(params.terminal);
      if(method==='terminal.send'||method==='terminal.keys')return {turn:1}; return {};},
    subscribe(ids,cb){this.ids=ids;this.emit=cb;return ()=>{};},close(){} };
  return {client,calls};
}
async function bindRemote(h, extra={}) {
  await h.store.bind({chatId:'oc_test',topicId:'remote-topic',paneId:'hc:mac/t6',identity:{terminalId:'remote-identity'},
    cli:'claude',cwd:'/tmp',sessionId:'remote-session',lastInputAt:99,...extra});
}

test('terminalScope defaults to all and rejects invalid settings',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ft-scope-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'config.json'),base={chatIds:['oc_test'],operatorOpenIds:['ou_test'],defaultCwd:dir};
  const env={FEISHU_APP_ID:'fixture',FEISHU_APP_SECRET:'fixture',FEISHU_TERMINAL_CONFIG:file};
  await writeFile(file,JSON.stringify(base));assert.equal((await loadConfig(env)).terminalScope,'all');
  await writeFile(file,JSON.stringify({...base,terminalScope:'local'}));assert.equal((await loadConfig(env)).terminalScope,'local');
  await writeFile(file,JSON.stringify({...base,terminalScope:'remote'}));await assert.rejects(loadConfig(env),/terminalScope/);
});

test('local scope filters hc listing and rejects every remote terminal operation before RPC', async()=>{
  const f=fakeHc(),b=new HcBackend(f.client,{terminalScope:'local'});
  assert.deepEqual((await b.list()).map(x=>x.pane_id),['hc:t1']);
  const before=f.calls.length;
  for(const action of [()=>b.get('hc:mac/t2'),()=>b.read('hc:win2/t3'),()=>b.sendText('hc:mac/t2','fixture',{submit:true}),
    ()=>b.sendKeys('hc:mac/t2',['enter']),()=>b.close('hc:mac/t2'),()=>b.remove('hc:mac/t2')])
    await assert.rejects(Promise.resolve().then(action),{code:'terminal_out_of_scope'});
  assert.equal(f.calls.length,before);let seen=[];b.subscribe(['hc:t1','hc:mac/t2'],e=>seen.push(e.data.pane_id));
  assert.deepEqual(f.client.ids,['hc:t1']);f.client.emit({data:{pane_id:'hc:mac/t2'}});f.client.emit({data:{pane_id:'hc:t1'}});assert.deepEqual(seen,['hc:t1']);
});

test('all scope retains the previous remote hc behavior',async()=>{
  const f=fakeHc(),b=new HcBackend(f.client);
  assert.deepEqual((await b.list()).map(x=>x.pane_id),['hc:t1','hc:mac/t2','hc:win2/t3']);
  await b.get('hc:mac/t2');assert.ok(f.calls.some(c=>c.method==='terminal.get'&&c.params.terminal==='mac/t2'));
  assert.equal(terminalInScope('hc:mac/t6'),true);assert.equal(terminalInScope('hc:mac/t6','local'),false);
  assert.equal(terminalInScope('hc:t6','local'),true);assert.equal(remoteTerminalAddress('hc:mac/t6'),'mac/t6');
  assert.equal(terminalInScope('mac/t6','local'),false);
});

test('session following ignores remote hc candidates in local scope',async()=>{
  const follow=new SessionFollow();follow.terminalScope='local';
  const local={pane_id:'hc:t1',created_ms:1},remote={pane_id:'hc:mac/t2',created_ms:2};
  follow.backend={backends:new Map([['hc',{list:async()=>[local,remote]}]]),processOf:()=>7,identity:t=>({terminalId:t.pane_id})};
  follow.describe=async()=>({sessionVerified:true,sessionId:'fixture',cli:'claude'});
  assert.deepEqual((await follow.hcCandidates('fixture')).map(x=>x.terminalId),['hc:t1']);
});

test('a scoped bridge does not alter a backend shared by other hosts',async()=>{
  const f=fakeHc(),hc=new HcBackend(f.client),backend=new Backends([hc]);
  const bridge=new Bridge({backend,config:{terminalScope:'local'},store:{data:{}},feishu:{},registry:{},audit:async()=>{}});
  assert.deepEqual((await bridge.backend.list()).map(x=>x.pane_id),['hc:t1']);
  assert.equal((await backend.list()).length,3);assert.equal(hc.terminalScope,'all');
});

test('startup detaches and archives a remote binding without terminal activity and sends one notice',async t=>{
  const h=await harness(t);await bindRemote(h,{queuedInputs:[{id:'keep',text:'preserved'}]});h.config.terminalScope='local';
  await h.restart();const store=h.bridge.store;
  assert.equal(store.binding('oc_test','remote-topic'),undefined);
  assert.deepEqual(store.data.scopeDetached[0].binding.queuedInputs,[{id:'keep',text:'preserved'}]);
  assert.equal(store.data.scopeDetachNotices.length,0);
  const notices=h.feishu.calls.filter(c=>c.type==='reply'&&String(c.content).includes('本机模式下已解绑'));
  assert.equal(notices.length,1);assert.match(notices[0].content,/mac\/t6/);
  await h.bridge.detachRemoteBindings();await h.bridge.flushScopeNotices();
  assert.equal(h.feishu.calls.filter(c=>c.type==='reply'&&String(c.content).includes('本机模式下已解绑')).length,1);
});

test('notice failure is durably retried with the same idempotency key',async t=>{
  const h=await harness(t);await bindRemote(h);h.config.terminalScope='local';const reply=h.feishu.reply.bind(h.feishu),uuids=[];let fail=true;
  h.feishu.reply=async(topic,text,type,uuid)=>{uuids.push(uuid);if(fail){fail=false;throw Error('network')}return reply(topic,text,type,uuid)};
  await h.bridge.detachRemoteBindings();await h.bridge.flushScopeNotices();assert.equal(h.store.data.scopeDetachNotices.length,1);
  await h.restart();assert.equal(h.bridge.store.data.scopeDetachNotices.length,0);assert.equal(uuids.length,2);assert.equal(uuids[0],uuids[1]);
});

test('topics, open, delivery, wake and transcript access reject an existing remote binding',async t=>{
  const h=await harness(t);await bindRemote(h,{dormant:true,queuedInputs:[]});h.config.terminalScope='local';const b=h.store.binding('oc_test','remote-topic');
  assert.ok(!(await h.bridge.topics()).some(x=>x.topicId==='remote-topic'));
  assert.equal(h.bridge.recentMemberTopic('oc_test',null),null);
  assert.deepEqual(h.bridge.adaptersFor('hc:mac/t6'),{});
  await assert.rejects(h.bridge.openTopic('remote-topic'),{code:'topic_not_found'});
  await assert.rejects(h.bridge.deliverTo({chatId:'oc_test',topicId:'remote-topic',text:'fixture',from:'test',timeoutMs:1000}),{code:'no_topic'});
  await h.bridge.handle(message('/t open mac/t6','open-test'));
  assert.ok(h.feishu.calls.some(c=>c.type==='reply'&&String(c.content).includes('不能打开远程终端')));
  await h.bridge.wake.route(b,{type:'input',text:'not delivered'});
  await h.bridge.wake.ensure(b,{wait:false});assert.deepEqual(h.store.binding('oc_test','remote-topic').queuedInputs,[]);
});

test('all mode keeps an existing remote binding on startup',async t=>{
  const h=await harness(t);await bindRemote(h);h.config.terminalScope='all';await h.restart();
  assert.ok(h.bridge.store.binding('oc_test','remote-topic'));
  assert.ok(!(h.bridge.store.data.scopeDetached?.length));
});
