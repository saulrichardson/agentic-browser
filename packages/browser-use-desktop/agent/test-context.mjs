import test from 'node:test';
import assert from 'node:assert/strict';
import {ContextRenderer} from './context.mjs';
const settings={contextAllocation:32768,maxOutputTokens:1024};
const parts=m=>m.flatMap(m=>typeof m.content==='string'?[{type:'text',text:m.content}]:m.content);
const text=m=>parts(m).filter(p=>p.text).map(p=>p.text).join('\n');
const images=m=>parts(m).filter(p=>p.type==='image_url');
const deps={readImage:async p=>Buffer.from(p).toString('base64'),countTokens:async m=>parts(m).reduce((n,p)=>n+(p.text?Math.ceil(p.text.length/4):1024),0)};
const snapshot=id=>({id,tree:`[${id}] button Test`,url:'http://test/',title:'Test',meta:{},screenshot:{path:`/${id}.png`}});
function state(){const list=[snapshot(1),snapshot(2),snapshot(3)];list[2].meta.preparedSnapshotId=2;return {instructions:'Rules',transcript:[{kind:'user',text:'Goal'},{kind:'observation',snapshotId:1},{kind:'response',text:'OLD_ACTION'},{kind:'observation',snapshotId:3}],snapshots:id=>list.find(s=>s.id===id)};}
test('workspace replaces history, keeps paired images and user corrections',async()=>{
 const input=state();input.transcript.push({kind:'user',text:'Correction'});
 const out=await new ContextRenderer(settings,deps).render(input);
 assert.equal(images(out.messages).length,2);assert.doesNotMatch(text(out.messages),/OLD_ACTION|Observation 1/);
 assert.match(text(out.messages),/View: LIVE/);assert.match(text(out.messages),/View: CLONE/);assert.match(text(out.messages),/Correction/);
 assert.equal(out.messages[2].role,'assistant');
 assert.equal(out.messages[1].role,'user');
 assert.deepEqual(out.regions.map(r=>r.name),['instructions','notes','evidence','work','current']);
});
test('notes and evidence edit in place; prefix boundaries accurately locate recomputation',async()=>{
 const r=new ContextRenderer(settings,deps),input=state();input.workspace={notes:'old memory',evidence:[{handle:'e1',source:'snapshot',snapshotId:1}]};
 const a=await r.render(input);assert.equal(images(a.messages).length,3);
 input.workspace={notes:'new memory',evidence:[]};const b=await r.render(input);
 assert.doesNotMatch(text(b.messages),/old memory|Observation 1/);assert.equal(images(b.messages).length,2);
 assert.equal(JSON.stringify(a.messages).slice(0,b.firstChange),JSON.stringify(b.messages).slice(0,b.firstChange));
 assert(b.firstChange>=b.regions.find(r=>r.name==='notes').start);
 assert.deepEqual(b.boundaries[0],{name:'instructions',messages:2});
 assert.deepEqual((await r.render(input)).messages,b.messages);
});
test('clone errors and live delivery remain separately attributed after transition',async()=>{
 const input=state();input.runtimeStatus={phase:'live',lastSubmission:{interactions:[{interaction:{type:'code',code:'save()'},state:'failed',detail:JSON.stringify({error:'CLONE_ERROR',output:'200'})}]},preview:{receipts:[{attempt:'A',outcome:'all_sent',issued:1,total:1,result:{steps:[{method:'Runtime.evaluate',reply:JSON.stringify({result:{value:{status:409}}})}]}}],lastResolution:{action:'accept',state:'accepted'}}};
 const out=text((await new ContextRenderer(settings,deps).render(input)).messages);
 assert.match(out,/CLONE outcomes/);assert.match(out,/CLONE_ERROR/);
 const receipt=out.split('\n').find(l=>l.startsWith('Latest LIVE execution receipt'));assert.match(receipt,/409/);assert.doesNotMatch(receipt,/200|CLONE_ERROR/);
});
test('decision errors stay visible, transport helper source and review tokens stay out',async()=>{
 const input=state();input.transcript.push({kind:'error',code:'SCHEMA',message:'Fix field'});
 input.runtimeStatus={preview:{reviewedOperations:[{method:'Runtime.evaluate',params:{expression:'INTERNAL'}}],review:{token:'SECRET'}}};
 const out=text((await new ContextRenderer(settings,deps).render(input)).messages);assert.match(out,/Fix field/);assert.doesNotMatch(out,/INTERNAL|SECRET/);
});
test('budget trims whole tree lines without dropping either current image',async()=>{
 const input=state();input.snapshots(2).tree=Array.from({length:1000},(_,i)=>`[${i}] ${'x'.repeat(100)}`).join('\n');
 const r=new ContextRenderer({...settings,contextAllocation:3700,maxOutputTokens:1000},deps),out=await r.render(input);
 assert.equal(images(out.messages).length,2);assert.match(text(out.messages),/remaining tree lines omitted/);assert(await deps.countTokens(out.messages)<=2700);
});
test('unshrinkable context fails explicitly and cancellation propagates',async()=>{
 await assert.rejects(new ContextRenderer({...settings,contextAllocation:1500,maxOutputTokens:1000},deps).render(state()),{code:'CONTEXT_OVERFLOW'});
 const c=new AbortController();c.abort();await assert.rejects(new ContextRenderer(settings,deps).render({...state(),signal:c.signal}),{name:'AbortError'});
});

test('review shows clone before live and excludes resolved earlier executions',async()=>{
 const input=state();input.runtimeStatus={phase:'review',preview:{attempt:'new',receipts:[{attempt:'old',outcome:'all_sent',result:{steps:[{reply:'OLD_RECEIPT'}]}}],lastResolution:{action:'accept',attempt:'old',summary:'OLD_RESOLUTION'}}};
 const out=await new ContextRenderer(settings,deps).render(input),view=out.messages.at(-1).content;
 assert(view.findIndex(p=>p.text?.startsWith('View: CLONE'))<view.findIndex(p=>p.text?.startsWith('View: LIVE')));
 assert.doesNotMatch(text(out.messages),/OLD_RECEIPT|OLD_RESOLUTION/);
 assert.match(text(out.messages),/Browser decisions: accept or discard/);
});

test('intent belongs to the executed proposal and Python output is readable text',async()=>{
 const input=state();input.transcript.push({kind:'proposal',submissionId:7,intent:'Calculate the eligible total'},{kind:'response',text:JSON.stringify({decision:'propose',intent:'INVALID_UNEXECUTED_INTENT'})});
 input.runtimeStatus={lastSubmission:{id:7,interactions:[{interaction:{type:'code',code:'print(2+2)'},state:'dispatched',detail:JSON.stringify({detail:'total: 4\nrows: 2',error:null})}]}};
 const out=text((await new ContextRenderer(settings,deps).render(input)).messages);
 assert.match(out,/Intended result of the latest proposal: Calculate the eligible total/);
 assert.match(out,/Rehearsal output:\ntotal: 4\nrows: 2/);assert.doesNotMatch(out,/INVALID_UNEXECUTED_INTENT/);
});

test('current view follows historical evidence and earlier failed code',async()=>{
 const input=state();input.workspace={notes:'Keep the source facts',evidence:[{handle:'e1',source:'snapshot',snapshotId:1}]};
 input.runtimeStatus={lastSubmission:{interactions:[{interaction:{type:'code',code:'failed_old_code()'},state:'failed',detail:JSON.stringify({error:'OLD_FAILURE'})}]}};
 const out=await new ContextRenderer(settings,deps).render(input);
 const all=text(out.messages);
 assert(all.indexOf('Observation 1')<all.indexOf('View: LIVE'));
 assert(all.indexOf('OLD_FAILURE')<all.indexOf('View: LIVE'));
 assert.equal(out.regions.at(-1).name,'current');
 assert.equal(out.boundaries.at(-1).name,'work');
 assert.match(text([out.messages.at(-1)]),/Observation 3/);
});

test('current paired views carry their own observed tab identities',async()=>{
 const input=state();input.snapshots(2).meta.tabs=[{id:'clone-new',title:'Quote',url:'http://quote/'}];input.snapshots(3).meta.tabs=[{id:'live-new',title:'Quote',url:'http://quote/'}];
 const out=await new ContextRenderer(settings,deps).render(input);const current=text([out.messages.at(-1)]);
 const [clone,live]=current.split('View: LIVE');assert.match(clone,/clone-new/);assert.doesNotMatch(clone,/live-new/);assert.match(live,/live-new/);assert.doesNotMatch(live,/clone-new/);
});
