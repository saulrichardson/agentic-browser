import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultSettings,resolveSettings} from './settings.mjs';

test('runtime defaults use the canonical workspace profile',()=>{
 const s=defaultSettings('/owned');
 assert.deepEqual(s.caps,{actions:160,inferences:70,wallSeconds:1200});
 assert.equal(s.maxOutputTokens,4096);assert.equal(s.reasoningBudget,768);
 assert.equal(s.apiKeyFile,'/owned/model-api-key');
});
test('explicit endpoint settings and partial budgets override defaults',()=>{
 const s=resolveSettings('/owned',{endpoint:'http://localhost:1234/v1/chat/completions',caps:{inferences:10}});
 assert.equal(s.endpoint,'http://localhost:1234/v1/chat/completions');
 assert.deepEqual(s.caps,{actions:160,inferences:10,wallSeconds:1200});
});
test('invalid allocations and malformed budgets fail before a run starts',()=>{
 for(const value of [null,[],{caps:null},{caps:{actions:0}},{caps:{inferences:0}},{caps:{wallSeconds:0}},
  {contextAllocation:'bogus'},{contextAllocation:100,maxOutputTokens:100},
  {maxOutputTokens:512,reasoningBudget:768},{endpoint:'file:///tmp/model'},
  {inferenceRetries:20},{model:''}])assert.throws(()=>resolveSettings('/owned',value));
});
