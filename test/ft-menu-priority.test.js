import test from 'node:test';import assert from 'node:assert/strict';
import {detectMenu,sameMenuChoices} from '../src/menus.js';import {screenCard,turnCard} from '../src/render.js';import {legacyHarness,message,eventually} from './helpers.js';
const prompt='Allow this command?\n❯ 1. Allow this carefully described operation with a sufficiently long explanation that should remain visible on a phone screen\n  2. Deny this operation\nPress Enter to confirm · Esc to cancel';
const hasButtons=card=>JSON.stringify(card).includes('behaviors')||JSON.stringify(card).includes('"action"');
test('a visible approval is recognized even if agent status still says working',()=>{
 const m=detectMenu(prompt,{status:'working',cli:'claude'});assert.equal(m.kind,'numbered');assert.equal(m.items.length,2);
 const question='Which approach?\n❯ 1. First option\n  2. Second option\nEnter to select · Esc to cancel';
 assert.equal(detectMenu(question,{status:'working',cli:'claude'}).kind,'numbered');
 const history='Allow this command?\n1. Allow\n2. Deny\nThe operation finished.';assert.equal(detectMenu(history,{status:'working',cli:'claude'}).kind,null);
});
test('changed option keys invalidate an otherwise identical menu',()=>{
 const a={kind:'numbered',title:'Choose?',items:[{label:'First',key:'1'},{label:'Second',key:'2'}]};
 const b={...a,items:[{label:'First',key:'2'},{label:'Second',key:'1'}]};assert.equal(sameMenuChoices(a,b),false);
});
test('fallback approval choices use a single column and show the full option',()=>{
 const one=screenCard({agent:'claude',status:'blocked',text:prompt,topicId:'fixture',nonce:'n',suppressMenu:true});
 const two=turnCard({turn:{agent:'Claude',text:'pending',status:'blocked'},screen:prompt,topicId:'fixture',nonce:'n',suppressMenu:true});
 assert.ok(!JSON.stringify(one).includes('column_set'));assert.ok(!JSON.stringify(two).includes('column_set'));
 assert.ok(one.elements.filter(x=>x.tag==='action').every(x=>x.actions.length===1));
 assert.ok(JSON.stringify(one).includes('sufficiently long explanation that should remain visible on a phone screen'));
 assert.ok(JSON.stringify(two).includes('sufficiently long explanation that should remain visible on a phone screen'));
});
test('slow tree and transcript work do not block the first visible approval card',async t=>{
 const h=await legacyHarness(t),p=h.fake.create();Object.assign(p,{agent:'claude',agent_status:'idle',visible:'ready'});
 await h.bridge.handle(message('/t open w1:p1','open'));const b=()=>h.store.forPane('w1:p1');let releaseTree,releaseFlush;
 const tree=new Promise(r=>{releaseTree=r}),flush=new Promise(r=>{releaseFlush=r});h.bridge.tree.tick=async()=>tree;h.bridge.scanSessions=async()=>{};h.bridge.flush=async()=>flush;
 Object.assign(p,{agent_status:'blocked',visible:prompt});h.bridge.state(b()).dirty=true;
 const tick=h.bridge.tick({waitForScan:false});try{await eventually(()=>Boolean(b().menuCardId),'menu before slow maintenance');assert.ok(b().cardMenu?.kind)}finally{releaseTree();releaseFlush();await tick}
});
test('approval appears before a slow topic-title update',async t=>{
 const h=await legacyHarness(t),p=h.fake.create();Object.assign(p,{agent:'claude',agent_status:'idle',visible:'ready'});
 await h.bridge.handle(message('/t open w1:p1','open'));const b=()=>h.store.forPane('w1:p1');let release;
 const gate=new Promise(r=>{release=r});h.bridge.syncTopicTitle=async()=>gate;Object.assign(p,{agent_status:'blocked',visible:prompt});h.bridge.state(b()).dirty=true;
 const tick=h.bridge.tick();try{await eventually(()=>Boolean(b().menuCardId),'menu before slow title update');assert.ok(b().cardMenu?.kind)}finally{release();await tick}
});

test('an uncertain menu send is reconciled by UUID even if the desktop menu disappeared',async t=>{
 const h=await legacyHarness(t),p=h.fake.create();Object.assign(p,{agent:'claude',agent_status:'idle',visible:'ready'});
 await h.bridge.handle(message('/t open w1:p1','open'));const b=()=>h.store.forPane('w1:p1');Object.assign(p,{agent_status:'blocked',visible:prompt});
 const original=h.feishu.reply.bind(h.feishu);let firstId,firstUuid,failed=false;
 h.feishu.reply=async(...args)=>{const id=await original(...args);if(args[2]==='interactive'&&JSON.stringify(args[1]).includes('Allow this command')){
   if(!failed){failed=true;firstId=id;firstUuid=args[3];throw Error('lost acknowledgement')}
   assert.equal(args[3],firstUuid);h.feishu.calls.at(-1).id=firstId;return firstId;
 }return id};
 h.bridge.state(b()).dirty=true;await h.bridge.tick();assert.ok(b().pendingMenuCard?.uuid);
 Object.assign(p,{agent_status:'working',visible:'working after desktop choice'});h.advance(2000);h.bridge.state(b()).dirty=true;await h.bridge.tick();
 assert.equal(b().pendingMenuCard,null);assert.equal(b().menuCardId,null);assert.ok(h.feishu.calls.some(x=>x.type==='patch'&&x.id===firstId));
});

test('a menu chosen on desktop during card publication is immediately retired',async t=>{
 const h=await legacyHarness(t),p=h.fake.create();Object.assign(p,{agent:'claude',agent_status:'idle',visible:'ready'});
 await h.bridge.handle(message('/t open w1:p1','open'));const b=()=>h.store.forPane('w1:p1');Object.assign(p,{agent_status:'blocked',visible:prompt});
 const original=h.feishu.reply.bind(h.feishu);let release,signal;const entered=new Promise(r=>{signal=r}),gate=new Promise(r=>{release=r});let delayed=false;
 h.feishu.reply=async(...args)=>{if(!delayed&&args[2]==='interactive'&&JSON.stringify(args[1]).includes('Allow this command')){delayed=true;signal();await gate}return original(...args)};
 h.bridge.state(b()).dirty=true;const tick=h.bridge.tick();try{await entered;Object.assign(p,{agent_status:'working',visible:'working after desktop choice'});release();await tick;assert.equal(b().menuCardId,null);const sent=h.feishu.calls.filter(x=>x.type==='reply'&&x.msgType==='interactive').at(-1);assert.ok(sent);const patch=h.feishu.calls.filter(x=>x.type==='patch'&&x.id===sent.id).at(-1);assert.ok(patch,'obsolete menu card is replaced');assert.ok(!JSON.stringify(patch.card??patch.content).includes('Allow this command'),'replacement has no stale approval prompt');assert.ok(!/"key":"[12]"/.test(JSON.stringify(patch.card??patch.content)),'replacement has no stale choices');}finally{release();await tick.catch(()=>{})}
});
