import test from 'node:test';
import assert from 'node:assert/strict';
import {parseResponse,responseSchema} from './operations.mjs';
const parse=(value,opts={})=>parseResponse(JSON.stringify(value),opts);
const proposal=actions=>({decision:'propose',intent:'Perform the requested browser step',actions});
test('decisions support attached or standalone workspace edits',()=>{
 const value={decision:'accept',memory:'Chosen option',evidence:[{op:'retrieve',source:'snapshot',snapshot:1}]};
 assert.deepEqual(parse(value,{phase:'review'}),value);
 for(const v of [{memory:'alone'},{operations:[],submit:null,finish:null},{decision:'accept',actions:[]},{decision:'finish',answer:'done',actions:[]}])assert.throws(()=>parse(v));
});
test('phase schema and parser expose the same legal transitions',()=>{
 for(const [phase,allowed]of Object.entries({live:['propose','edit','finish'],review:['accept','discard','edit'],unavailable:['discard','observe','edit']})){
  assert.deepEqual(responseSchema({phase}).anyOf.map(v=>v.properties.decision.const),allowed);
  for(const decision of ['propose','accept','discard','observe','edit','finish']){
   const value={decision,...(decision==='propose'?{intent:'Click the button',actions:[{type:'click',ref:'1'}]}:{}),...(decision==='finish'?{answer:'done'}:{}),...(decision==='edit'?{memory:'Remembered fact'}:{})};
   if(allowed.includes(decision))assert.doesNotThrow(()=>parse(value,{phase}));else assert.throws(()=>parse(value,{phase}));
  }
 }
});
test('observed references and empty proposals are checked',()=>{
 for(const ref of ['1','f12:34'])assert.equal(parse(proposal([{type:'click',ref}])).actions[0].ref,ref);
 for(const ref of ['name','1\n','-1',''])assert.throws(()=>parse(proposal([{type:'click',ref}])));
 assert.throws(()=>parse(proposal([])));
 const actions=Array.from({length:12},(_,i)=>({type:'type',ref:String(i+1),text:'field value'}));
 assert.equal(parse(proposal(actions)).actions.length,12);
 assert.equal(responseSchema().anyOf[0].properties.actions.maxItems,undefined);
 assert.throws(()=>parse(proposal([{type:'wait',seconds:100}])));
 assert.throws(()=>parseResponse('not json'),{code:'INVALID_JSON'});
});
test('capabilities constrain both grammar and parser',()=>{
 const options={allowedInteractions:['code']};
 assert.deepEqual(responseSchema(options).anyOf[0].properties.actions.items.anyOf.map(v=>v.properties.type.const),['code']);
 assert.doesNotThrow(()=>parse(proposal([{type:'code',code:'print(1)'}]),options));
 assert.throws(()=>parse(proposal([{type:'click',ref:'1'}]),options));
 assert.doesNotThrow(()=>parse({decision:'edit',memory:'x'},options));
 assert.equal(JSON.stringify(responseSchema(options)).includes('retrieve'),true);
});
test('inspection and evidence identifiers are validated',()=>{
 assert.doesNotThrow(()=>parse(proposal([{type:'inspect',what:'element',ref:'12'},{type:'inspect',what:'tabs'}])));
 assert.throws(()=>parse(proposal([{type:'inspect',what:'element'}])));
 assert.throws(()=>parse({decision:'observe',evidence:[{op:'retrieve',source:'snapshot',snapshot:0}]}));
 assert.throws(()=>parse({decision:'observe',evidence:[{op:'drop',what:'work'}]}));
 assert.throws(()=>parse({decision:'observe',memory:'large'},{notesMaxCharacters:2}));
});

test('standalone workspace edit must carry a real edit',()=>{
 assert.throws(()=>parse({decision:'edit'}));
 assert.throws(()=>parse({decision:'edit',evidence:[]}));
 assert.doesNotThrow(()=>parse({decision:'edit',memory:''},{phase:'review'}));
});

test('focused typing needs text but no accessibility reference',()=>{
 const value=proposal([{type:'type_text',text:'Renée: 2 kits'}]);assert.deepEqual(parse(value,{allowedInteractions:['type_text']}),value);
 assert.throws(()=>parse(proposal([{type:'type_text',ref:'1',text:'x'}])));
});
