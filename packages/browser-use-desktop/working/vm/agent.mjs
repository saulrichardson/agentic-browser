import fs from 'node:fs/promises';
import path from 'node:path';
import {VirtualMachine} from './machine.mjs';
import {connectBrowser} from './pair.mjs';
import {vmHost} from './host.mjs';
import {AgentRuntime} from '../../agent/agent-runtime.mjs';
import {ModelClient} from '../../agent/model-client.mjs';
const [directory,endpointFile,taskFile,startUrl]=process.argv.slice(2);
if(!directory||!endpointFile||!taskFile)throw Error('Usage: node vm/agent.mjs VM_DIRECTORY ENDPOINT_JSON TASK_TEXT_FILE [INITIAL_LIVE_URL]');
const root=path.resolve(directory),endpoint=JSON.parse(await fs.readFile(endpointFile,'utf8')),profile=JSON.parse(await fs.readFile(new URL('../profile.json',import.meta.url),'utf8'));
const modelSettings={
 reasoningEffort:endpoint.reasoningEffort??profile.reasoningEffort,
 reasoningBudget:endpoint.reasoningBudget??profile.reasoningBudget,
 maxOutputTokens:endpoint.maxOutputTokens??profile.maxOutputTokens,
};
const apiKey=endpoint.apiKeyFile?(await fs.readFile(endpoint.apiKeyFile,'utf8')).trim():'';
const model=new ModelClient({...endpoint,...modelSettings,apiKey}),capabilities=await model.capabilities();
if(!await model.ready()||!capabilities?.exact_multimodal_checkpoints||!Number.isInteger(capabilities.context_tokens))throw Error('A ready exact multimodal inference engine is required');
const machine=new VirtualMachine({runner:path.join(root,'vm-runner'),directory:path.join(root,'live')});let host,runtime;
const stop=async()=>{try{await runtime?.close();}finally{try{await host?.close();}finally{await machine.close();}}};
process.once('SIGINT',()=>stop().then(()=>process.exit(130)));process.once('SIGTERM',()=>stop().then(()=>process.exit(143)));
try{
 await machine.start();
 if(startUrl){const browser=await connectBrowser(machine);try{const page=browser.contexts()[0].pages()[0];await page.goto(startUrl,{waitUntil:'domcontentloaded'});const c=await page.context().newCDPSession(page),{targetInfo}=await c.send('Target.getTargetInfo');await machine.request('/select',{targetId:targetInfo.targetId});await c.detach();}finally{await browser.close();}}
 const state=await fs.mkdtemp(path.join(root,'clone-agent-'));
 host=await vmHost(machine,{directory:path.join(state,'attempts')});
 await fs.mkdir(path.join(state,'data'),{recursive:true});
 runtime=new AgentRuntime({dataRoot:path.join(state,'data'),agent:{...endpoint,...profile,...modelSettings,contextAllocation:capabilities.context_tokens}},host);
 await runtime.initialize();const thread=await runtime.create();await runtime.send(thread.id,await fs.readFile(taskFile,'utf8'));
 while(runtime.active)await new Promise(r=>setTimeout(r,500));
 console.log(JSON.stringify(runtime.get(thread.id),null,2));
}finally{await stop();}
