import test from 'node:test';import assert from 'node:assert/strict';
import {Store} from '../src/store.js';import {TerminalTree} from '../src/terminal-tree.js';
test('tree rows use one binding snapshot and preserve parent lookup order',()=>{
 const store=new Store('unused'),parent={chatId:'c',topicId:'parent',paneId:'hc:t1',identity:{terminalId:'first'},sessionTitle:'Parent'},
 alternative={chatId:'c',topicId:'later-parent',paneId:'hc:t2',identity:{terminalId:'other'},sessionTitle:'Alternative'},
 child={chatId:'c',topicId:'child',paneId:'hc:t3',identity:{terminalId:'child'},sessionTitle:'Child',tree:{parentTopicId:'later-parent',parentTerminalId:'first',name:'Child',status:'ready',createdAt:0}};
 store.data.bindings=[parent,alternative,child];let scans=0;const list=store.list.bind(store);store.list=()=>{scans++;return list()};
 const bridge={store,now:()=>1,sessionIdentity:b=>({title:b.sessionTitle,sessionId:null})},tree=new TerminalTree(bridge);
 assert.equal(tree.parent(child).topicId,'parent');assert.equal(scans,0);
 const rows=tree.rows(parent);assert.equal(scans,1);assert.equal(rows.length,1);assert.equal(rows[0].topicId,'child');
 const snapshot=store.treeParent('c','later-parent','first');snapshot.identity.terminalId='changed';assert.equal(store.data.bindings[0].identity.terminalId,'first');
});
