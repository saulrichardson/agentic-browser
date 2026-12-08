import path from 'node:path';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {VirtualMachine} from './machine.mjs';
import {connectBrowser} from './pair.mjs';
const root=path.resolve(process.argv[2]);
const machine=new VirtualMachine({runner:path.join(root,'vm-runner'),directory:path.join(root,'live')});
let browser,clone,copied;
try{
 await machine.start();console.log('LIVE_READY',machine.endpoint,machine.api);
 browser=await connectBrowser(machine);const page=browser.contexts()[0].pages()[0];await page.goto('data:text/html,<h1>VM fork</h1><input id="edit"><script>let secret=String(Math.random());window.getSecret=()=>secret</script>');await page.locator('#edit').fill('unsaved state');const secret=await page.evaluate(()=>getSecret());await browser.close();browser=null;
 clone=await machine.fork(path.join(root,'smoke-fork-'+Date.now()));console.log('CLONE_READY',clone.endpoint,clone.api);
 copied=await connectBrowser(clone);const p=copied.contexts()[0].pages().find(p=>p.url().startsWith('data:'));assert.equal(await p.locator('#edit').inputValue(),'unsaved state');assert.equal(await p.evaluate(()=>getSecret()),secret);console.log('CLONED: unsaved input and JavaScript memory preserved');
 await fs.writeFile(path.join(root,'smoke.png'),await p.screenshot());
 console.log('WORKER',JSON.stringify(await clone.request('/execute',{code:'bu.state()',timeout:15})));
}catch(e){console.error(e);process.exitCode=1;}finally{await copied?.close();await browser?.close();await clone?.close();await machine.close();}
