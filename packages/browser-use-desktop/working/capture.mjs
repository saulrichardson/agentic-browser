export async function pageState(page, {rawScreenshot=false}={}) {
  const cdp=await page.context().newCDPSession(page);
  try {
    const [{targetInfo},{frameTree},ax]=await Promise.all([cdp.send('Target.getTargetInfo'),cdp.send('Page.getFrameTree'),cdp.send('Accessibility.getFullAXTree')]);
    const controls=await page.locator('input,textarea,select').evaluateAll(els=>els.map(e=>({tag:e.tagName,type:e.type,id:e.id,name:e.name,value:e.value,checked:e.checked})));
    const screenshot=rawScreenshot?Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false})).data,'base64'):await page.screenshot();
    // Capture evidence for display; it is not a whole-page equality gate.
    const tree=ax.nodes.filter(n=>!n.ignored).map(n=>({role:n.role?.value,name:n.name?.value,value:n.value?.value,properties:JSON.parse(JSON.stringify(n.properties??[],(key,value)=>key==='backendDOMNodeId'?undefined:value))}));
    const storage=await page.evaluate(()=>{const read=name=>{try{return Object.fromEntries(Object.entries(window[name]));}catch{return {};}};return {local:read('localStorage'),session:read('sessionStorage'),scroll:{x:scrollX,y:scrollY}};});
    return {url:page.url(),identity:{targetId:targetInfo.targetId,frameId:frameTree.frame.id,loaderId:frameTree.frame.loaderId},controls,storage,tree,screenshot};
  } finally {await cdp.detach();}
}
