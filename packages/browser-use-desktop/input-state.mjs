// Tracks Browser Use input across REPL process cancellation. This is lifecycle
// cleanup, not an authority boundary for arbitrary Python or independent CDP.
export class InputState {
  constructor(send) { this.send=send; this.targets=new Map(); this.blocked=false; this.releasing=null; }
  begin() { this.blocked=false; }
  block() { this.blocked=true; }
  dispatch(targetId,sessionId,method,params) {
    if(this.blocked)throw Error('Input stopped; start a new task before sending input');
    let state=this.targets.get(targetId);
    if(!state){state={sessionId,keys:new Map(),buttons:new Map(),x:0,y:0,touch:false,interceptDrags:false};this.targets.set(targetId,state);}
    state.sessionId=sessionId;
    const key=params.code||params.key||String(params.windowsVirtualKeyCode);
    // Record downs before dispatch: a modal dialog can hold the reply indefinitely.
    if(method==='Input.dispatchKeyEvent'&&['keyDown','rawKeyDown'].includes(params.type))state.keys.set(key,{...params});
    if(method==='Input.dispatchMouseEvent'){
      state.x=params.x;state.y=params.y;
      if(params.type==='mousePressed')state.buttons.set(params.button,{...params});
    }
    if(method==='Input.dispatchTouchEvent'&&params.type==='touchStart')state.touch=true;
    if(method==='Input.setInterceptDrags'&&params.enabled)state.interceptDrags=true;
    return this.send(method,params,sessionId).then(result=>{
      if(method==='Input.dispatchKeyEvent'&&params.type==='keyUp')state.keys.delete(key);
      if(method==='Input.dispatchMouseEvent'&&params.type==='mouseReleased')state.buttons.delete(params.button);
      if(method==='Input.dispatchTouchEvent'&&['touchEnd','touchCancel'].includes(params.type))state.touch=false;
      if(method==='Input.dispatchDragEvent'&&params.type==='drop')state.buttons.clear();
      if(method==='Input.setInterceptDrags'&&!params.enabled)state.interceptDrags=false;
      if(!state.keys.size&&!state.buttons.size&&!state.touch&&!state.interceptDrags)this.targets.delete(targetId);
      return result;
    });
  }
  snapshot(){return [...this.targets].map(([targetId,s])=>({targetId,keys:[...s.keys.keys()],buttons:[...s.buttons.keys()],touch:s.touch}));}
  releaseAll({block=true}={}){
    // Dialog interruption needs cleanup without restarting a running task.
    // A non-blocking release never clears a Stop that has already blocked input.
    if(block)this.block();
    if(this.releasing)return this.releasing;
    this.releasing=(async()=>{
      const report={releasedKeys:0,releasedButtons:0,releasedTouches:0,errors:[]};
      for(const [targetId,s] of this.targets){
        const send=async(method,params)=>{try{await this.send(method,params,s.sessionId);return true;}catch(e){report.errors.push({targetId,method,error:e.message});return false;}};
        // An interrupted replay may have enabled interception before its drop.
        // Cleanup cancels it; releasing input must never commit a pending drag.
        if(s.interceptDrags){
          if(await send('Input.dispatchDragEvent',{type:'dragCancel',x:s.x,y:s.y,data:{items:[],dragOperationsMask:65535}})&&await send('Input.setInterceptDrags',{enabled:false}))s.interceptDrags=false;
        }
        for(const [key,p] of s.keys){
          const params={type:'keyUp',modifiers:0};
          for(const k of ['key','code','windowsVirtualKeyCode','location','isKeypad'])if(p[k]!==undefined)params[k]=p[k];
          if(await send('Input.dispatchKeyEvent',params)){s.keys.delete(key);report.releasedKeys++;}
        }
        const masks={left:1,right:2,middle:4,back:8,forward:16};
        for(const [button,p] of s.buttons){
          const buttons=[...s.buttons.keys()].filter(b=>b!==button).reduce((n,b)=>n|(masks[b]||0),0);
          if(await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:s.x,y:s.y,button,buttons,clickCount:p.clickCount||1,modifiers:0})){s.buttons.delete(button);report.releasedButtons++;}
        }
        if(s.touch&&await send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]})){s.touch=false;report.releasedTouches++;}
        if(!s.keys.size&&!s.buttons.size&&!s.touch&&!s.interceptDrags)this.targets.delete(targetId);
      }
      return report;
    })().finally(()=>{this.releasing=null;});
    return this.releasing;
  }
  disconnected(){this.block();this.targets.clear();}
}

export function taskStatus(result,reason){
  if(reason)return reason;
  if(result.status==='completed')return result.success===false?'failed':'unverified';
  return {cancelled:'cancelled',error:'failed',timeout:'expired',max_steps:'budget_exhausted'}[result.status]||'failed';
}

export function editingCommands(method,params,platform=process.platform){
  if(platform!=='darwin'||method!=='Input.dispatchKeyEvent'||!['keyDown','rawKeyDown'].includes(params.type)||params.commands!==undefined)return params;
  const modifiers=params.modifiers||0;
  if(!(modifiers&4)||(modifiers&3))return params;
  const key=(params.key||String.fromCharCode(params.windowsVirtualKeyCode||0)).toLowerCase();
  const command={a:'selectAll',c:'copy',v:'paste',x:'cut',z:modifiers&8?'redo':'undo'}[key];
  return command?{...params,commands:[command]}:params;
}
