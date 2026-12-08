// Chromium headless does not drive the platform drag loop from mouse events.
// Preserve ordinary pointer input, but complete a browser-reported native drag
// through CDP using the browser's own DragData. No DOM events or site rules.
export class NativeDrag {
  constructor(send) { this.send=send; this.sessions=new Map(); this.manual=new Set(); }
  event({method,sessionId,params}) {
    const state=this.sessions.get(sessionId);
    if(method==='Input.dragIntercepted'&&state&&!state.cancelled)state.data=params.data;
  }
  async dispatch(method,params,sessionId) {
    if(method==='Input.dispatchKeyEvent'&&['keyDown','rawKeyDown'].includes(params.type)&&(params.key==='Escape'||params.code==='Escape'||params.windowsVirtualKeyCode===27)) {
      const errors=await this.cancel(sessionId);
      if(errors.length)throw Error('Native drag cancellation failed: '+JSON.stringify(errors));
    }
    if(method==='Input.setInterceptDrags') {
      params.enabled?this.manual.add(sessionId):this.manual.delete(sessionId);
      return this.send(method,params,sessionId);
    }
    if(method!=='Input.dispatchMouseEvent'||this.manual.has(sessionId))return this.send(method,params,sessionId);
    if(params.type==='mousePressed'&&params.button==='left') {
      this.sessions.set(sessionId,{data:null,entered:false,cancelled:false,x:params.x,y:params.y});
      await this.send('Input.setInterceptDrags',{enabled:true},sessionId);
    }
    const state=this.sessions.get(sessionId);
    if(state){state.x=params.x;state.y=params.y;}
    const drag=async type=>this.send('Input.dispatchDragEvent',{type,x:params.x,y:params.y,data:state.data,modifiers:params.modifiers??0},sessionId);
    if(params.type==='mouseMoved'&&state) {
      let result={};
      if(!state.data)result=await this.send(method,params,sessionId);
      if(state.data&&!state.cancelled) {
        if(!state.entered){await drag('dragEnter');state.entered=true;}
        await drag('dragOver');
      }
      return result;
    }
    if(params.type==='mouseReleased'&&params.button==='left'&&state) {
      try {
        if(state.data&&!state.cancelled)return await drag('drop');
        return await this.send(method,params,sessionId);
      } finally {
        this.sessions.delete(sessionId);
        await this.send('Input.setInterceptDrags',{enabled:false},sessionId);
      }
    }
    return this.send(method,params,sessionId);
  }
  async cancel(onlySession) {
    const errors=[];
    for(const [sessionId,state] of this.sessions) {
      if(onlySession!==undefined&&sessionId!==onlySession)continue;
      state.cancelled=true;
      try {
        if(state.data)await this.send('Input.dispatchDragEvent',{type:'dragCancel',x:state.x,y:state.y,data:{items:[],dragOperationsMask:65535}},sessionId);
        await this.send('Input.setInterceptDrags',{enabled:false},sessionId);
        this.sessions.delete(sessionId);
      } catch(error){errors.push({sessionId,error:error.message});}
    }
    return errors;
  }
}
