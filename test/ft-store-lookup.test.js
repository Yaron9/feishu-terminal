import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';

test('single binding lookups remain independent deep snapshots',()=>{
  const store=new Store('unused');store.data.bindings=[
    {chatId:'a',topicId:'x',paneId:'hc:t1',nested:{items:['original']}},
    {chatId:'b',topicId:'y',paneId:'hc:t2',nested:{items:['other']}}];
  const byTopic=store.binding('a','x'),byPane=store.forPane('hc:t1');
  byTopic.nested.items[0]='changed';byPane.nested.items.push('changed');
  assert.deepEqual(store.data.bindings[0].nested.items,['original']);
  assert.equal(store.binding('a','missing'),undefined);assert.equal(store.forPane('hc:missing'),undefined);
  assert.deepEqual(store.list(),store.data.bindings);
});
