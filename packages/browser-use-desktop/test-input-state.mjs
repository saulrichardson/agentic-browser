import test from 'node:test';
import assert from 'node:assert/strict';
import {InputState,taskStatus} from './input-state.mjs';

test('Stop releases actual held input, rejects late input, and allows a new run',async()=>{
  const sent=[];const state=new InputState(async(...args)=>{sent.push(args);return {};});
  await state.dispatch('tab','session','Input.dispatchKeyEvent',{type:'rawKeyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65});
  await state.dispatch('tab','session','Input.dispatchMouseEvent',{type:'mousePressed',button:'left',x:10,y:20});
  await state.dispatch('tab','session','Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,x:70,y:80});
  const report=await state.releaseAll();
  assert.equal(report.releasedKeys,1);assert.equal(report.releasedButtons,1);assert.deepEqual(report.errors,[]);
  assert.deepEqual(state.snapshot(),[]);
  assert.equal(sent.at(-1)[1].x,70);assert.equal(sent.at(-1)[1].y,80);assert.equal(sent.at(-1)[1].buttons,0);
  assert.throws(()=>state.dispatch('tab','session','Input.insertText',{text:'late'}),/stopped/);
  state.begin();await state.dispatch('tab','session','Input.insertText',{text:'new'});
});
test('an input whose reply failed still gets a release and a failed release remains visible',async()=>{
  let fail=true;const state=new InputState(async()=>{if(fail)throw Error('connection stalled');return {};});
  await assert.rejects(state.dispatch('a','s','Input.dispatchKeyEvent',{type:'keyDown',code:'ShiftLeft',key:'Shift'}));
  const first=await state.releaseAll();assert.equal(first.errors.length,1);assert.equal(state.snapshot()[0].keys[0],'ShiftLeft');
  fail=false;const second=await state.releaseAll();assert.equal(second.releasedKeys,1);assert.deepEqual(state.snapshot(),[]);
});
test('Stop can release a press before its delayed acknowledgement arrives',async()=>{
  let acknowledge;const sent=[];
  const state=new InputState((method,p)=>{sent.push(p.type);return p.type==='mousePressed'?new Promise(r=>acknowledge=r):Promise.resolve({});});
  const press=state.dispatch('a','s','Input.dispatchMouseEvent',{type:'mousePressed',button:'right',x:1,y:2});
  assert.equal((await state.releaseAll()).releasedButtons,1);acknowledge({});await press;
  assert.deepEqual(sent,['mousePressed','mouseReleased']);assert.deepEqual(state.snapshot(),[]);
});
test('ordinary ups clear only their own target; touch cancellation is delivered',async()=>{
  const state=new InputState(async()=>({}));
  for(const t of ['a','b'])await state.dispatch(t,t,'Input.dispatchKeyEvent',{type:'keyDown',key:'x',code:'KeyX'});
  await state.dispatch('a','a','Input.dispatchKeyEvent',{type:'keyUp',key:'x',code:'KeyX'});
  await state.dispatch('b','b','Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:1,y:2}]});
  assert.equal(state.snapshot().length,1);const report=await state.releaseAll();assert.equal(report.releasedKeys,1);assert.equal(report.releasedTouches,1);
});
test('interrupted native drag replay cancels interception before releasing held input',async()=>{
 const sent=[],state=new InputState(async(method,params)=>{sent.push({method,params});return {};});
 await state.dispatch('t','s','Input.setInterceptDrags',{enabled:true});
 await state.dispatch('t','s','Input.dispatchMouseEvent',{type:'mousePressed',button:'left',x:1,y:2});
 await state.releaseAll();
 assert.deepEqual(sent.slice(2).map(x=>x.method),['Input.dispatchDragEvent','Input.setInterceptDrags','Input.dispatchMouseEvent']);
 assert.equal(sent.some(x=>x.params.type==='drop'),false);assert.deepEqual(state.snapshot(),[]);
});
test('a completed native drop does not invent a subsequent mouse-up during cleanup',async()=>{
 const sent=[],state=new InputState(async(method,params)=>{sent.push({method,params});return {};});
 await state.dispatch('t','s','Input.dispatchMouseEvent',{type:'mousePressed',button:'left',x:1,y:2});
 await state.dispatch('t','s','Input.dispatchDragEvent',{type:'drop',x:1,y:2,data:{items:[],dragOperationsMask:1}});
 await state.releaseAll();assert.equal(sent.length,2);assert.deepEqual(state.snapshot(),[]);
});
test('an explicitly unsuccessful result cannot be labelled finished',()=>{
  assert.equal(taskStatus({status:'completed',success:false}),'failed');
  assert.equal(taskStatus({status:'completed',success:true}),'unverified');
  assert.equal(taskStatus({status:'completed',success:false},'cancelled'),'cancelled');
  assert.equal(taskStatus({status:'timeout'}),'expired');
});
test('dialog cleanup permits continuation without clearing an existing Stop',async()=>{
  const state=new InputState(async()=>({}));
  await state.dispatch('tab','session','Input.dispatchMouseEvent',{type:'mousePressed',button:'left',x:3,y:4});
  assert.equal((await state.releaseAll({block:false})).releasedButtons,1);
  await state.dispatch('tab','session','Input.insertText',{text:'after dialog'});
  state.block();
  await state.releaseAll({block:false});
  assert.throws(()=>state.dispatch('tab','session','Input.insertText',{text:'after Stop'}),/stopped/);
});
