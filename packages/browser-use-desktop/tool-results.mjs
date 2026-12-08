// Validate durable activity records and their conversation-owned artifacts.
export function toolPresentation(store,threadId,{activity=[],outputs=[]}){
  function artifact(id){
    const a=store.artifact(id);
    if(!a||a.threadId!==threadId)throw Error('Artifact not found in this conversation');
    return a;
  }
  function display(parts){
    return parts.map(part=>{
      if(['text','markdown'].includes(part.type)&&typeof part.text==='string')return {type:part.type,text:part.text};
      if(part.type==='json')return {type:'json',value:part.value};
      if(part.type==='artifact'){
        artifact(part.artifactId);
        if(!['inline','attachment'].includes(part.presentation))throw Error('Invalid artifact presentation');
        return {type:'artifact',artifactId:part.artifactId,presentation:part.presentation};
      }
      throw Error('Unsupported display content: '+part.type);
    });
  }
  return {activity:display(activity),outputs:display(outputs)};
}
