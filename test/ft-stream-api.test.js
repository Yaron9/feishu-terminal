import test from 'node:test';
import assert from 'node:assert/strict';
import { Feishu } from '../src/feishu.js';
import { bridgeTransport } from '../src/transport.js';

test('CardKit transport creates, sends, updates and closes with sequenced requests', async () => {
  const calls=[];
  const client={request:async x=>{calls.push(x);return {code:0,data:x.url.endsWith('/cards')?{card_id:'entity'}:{}};},
    im:{message:{reply:async x=>{calls.push(x);return {code:0,data:{message_id:'message'}};}}}};
  const f=new Feishu({client,ws:{close(){}}});f.nextSend=0;
  const originalApi=f.api.bind(f);f.api=async fn=>{f.nextSend=0;return originalApi(fn)};
  const card={schema:'2.0',config:{streaming_mode:true},body:{elements:[]}};
  const id=await f.streamCreate(card);assert.equal(id,'entity');
  assert.equal(await f.streamSend('topic',id,'send-uuid'),'message');
  await f.streamContent(id,'ft_output','content',1,'update-uuid');
  await f.streamOpen(id,2,'open-uuid');await f.streamClose(id,3,'close-uuid');
  assert.equal(calls[0].url,'/open-apis/cardkit/v1/cards');assert.equal(calls[0].data.type,'card_json');
  assert.deepEqual(JSON.parse(calls[1].data.content),{type:'card',data:{card_id:'entity'}});
  assert.equal(calls[2].url,'/open-apis/cardkit/v1/cards/entity/elements/ft_output/content');
  assert.equal(calls[2].data.sequence,1);assert.equal(calls[2].data.uuid,'update-uuid');
  assert.equal(JSON.parse(calls[3].data.settings).config.streaming_mode,true);
  assert.equal(JSON.parse(calls[4].data.settings).config.streaming_mode,false);
});

test('bridgeTransport exposes CardKit only when all methods are available',()=>{
  const base={send(){},reply(){},patch(){},getMessage(){}};
  assert.equal(bridgeTransport(base).streamCreate,undefined);
  const stream={...base,streamCreate(){},streamSend(){},streamContent(){},streamOpen(){},streamClose(){}};
  assert.equal(typeof bridgeTransport(stream).streamCreate,'function');
});
