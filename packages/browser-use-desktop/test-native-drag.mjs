import test from 'node:test';
import assert from 'node:assert/strict';
import {NativeDrag} from './native-drag.mjs';

function fixture(native=false){
 const sent=[];let reported=false;
 const data={items:[{mimeType:'text/plain',data:'browser payload'}],dragOperationsMask:1};
 const drag=new NativeDrag(async(method,params,sessionId)=>{
  sent.push({method,params,sessionId});
  if(native&&!reported&&method==='Input.dispatchMouseEvent'&&params.type==='mouseMoved'){
   reported=true;drag.event({method:'Input.dragIntercepted',sessionId,params:{data}});
  }
  return {};
 });
 const mouse=(type,x=10,y=20)=>drag.dispatch('Input.dispatchMouseEvent',{type,button:'left',x,y},'s');
 return {drag,sent,data,mouse};
}
test('native drag uses the browser payload and emits enter, over and drop',async()=>{
 const f=fixture(true);await f.mouse('mousePressed');await f.mouse('mouseMoved',30,40);await f.mouse('mouseMoved',50,60);await f.mouse('mouseReleased',50,60);
 const events=f.sent.filter(x=>x.method==='Input.dispatchDragEvent').map(x=>x.params);
 assert.deepEqual(events.map(x=>x.type),['dragEnter','dragOver','dragOver','drop']);
 assert(events.every(x=>x.data===f.data));assert.equal(events.at(-1).x,50);
 assert.equal(f.sent.at(-1).params.enabled,false);assert.equal(f.drag.sessions.size,0);
});
test('canvas dragging stays ordinary pointer input when the browser reports no native drag',async()=>{
 const f=fixture();for(const t of ['mousePressed','mouseMoved','mouseReleased'])await f.mouse(t);
 assert.deepEqual(f.sent.filter(x=>x.method==='Input.dispatchMouseEvent').map(x=>x.params.type),['mousePressed','mouseMoved','mouseReleased']);
 assert.equal(f.sent.some(x=>x.method==='Input.dispatchDragEvent'),false);
});
test('cancelling a held native drag never drops its payload',async()=>{
 const f=fixture(true);await f.mouse('mousePressed');await f.mouse('mouseMoved');assert.deepEqual(await f.drag.cancel(),[]);await f.mouse('mouseReleased');
 assert(f.sent.some(x=>x.params.type==='dragCancel'));assert.equal(f.sent.some(x=>x.params.type==='drop'),false);
});
test('explicit protocol drag handling remains available to code',async()=>{
 const f=fixture(true);await f.drag.dispatch('Input.setInterceptDrags',{enabled:true},'s');await f.mouse('mousePressed');await f.mouse('mouseMoved');
 assert.equal(f.drag.sessions.size,0);assert.equal(f.sent.filter(x=>x.method==='Input.setInterceptDrags').length,1);
});
test('a lost cancellation reply cannot turn later release into a drop',async()=>{
 const f=fixture(true);await f.mouse('mousePressed');await f.mouse('mouseMoved');const send=f.drag.send;
 f.drag.send=async(...args)=>{if(args[1]?.type==='dragCancel')throw Error('reply lost');return send(...args);};
 assert.equal((await f.drag.cancel()).length,1);await f.mouse('mouseReleased');
 assert.equal(f.sent.some(x=>x.params.type==='drop'),false);
});
test('Escape cancels the native drag before a subsequent pointer release',async()=>{
 const f=fixture(true);await f.mouse('mousePressed');await f.mouse('mouseMoved');
 await f.drag.dispatch('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape'},'s');await f.mouse('mouseReleased');
 assert.equal(f.sent.some(x=>x.params.type==='drop'),false);assert(f.sent.some(x=>x.params.type==='dragCancel'));
});
