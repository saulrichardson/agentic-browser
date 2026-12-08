import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startScriptedModel } from './testing/scripted-model.mjs';
import { ModelClient } from './model-client.mjs';

const cfg = { model: 'scripted', apiKey: undefined, reasoningEffort: 'off', maxOutputTokens: 512 };
const msgs = [{ role: 'user', content: 'hi' }];
const closedEndpoint = 'http://127.0.0.1:9/v1/chat/completions';

async function start(t, script) {
  const m = await startScriptedModel(script);
  t.after(() => m.close());
  return m;
}

function client(m, over = {}) {
  return new ModelClient({ ...cfg, endpoint: m.endpoint, ...over });
}

test('assembles streamed text and returns usage and timings', async t => {
  const m = await start(t, [{ text: '{"finish":{"answer":"ok"}}' }]);
  const out = await client(m).complete({ messages: msgs, schema: {} });
  assert.equal(out.text, '{"finish":{"answer":"ok"}}');
  assert.equal(typeof out.timings.cache_n, 'number');
  assert.equal(typeof out.usage.prompt_tokens, 'number');
  assert.equal(typeof out.ms, 'number');
});

test('sends the schema, reasoning setting and cache flag', async t => {
  const m = await start(t, [{ text: '{}' }]);
  await client(m, { reasoningEffort: 'low' }).complete({ messages: msgs, schema: { type: 'object' } });
  const b = m.requests[0];
  assert.equal(b.response_format.json_schema.schema.type, 'object');
  assert.deepEqual(b.chat_template_kwargs, { reasoning_effort: 'low', enable_thinking: true });
  assert.equal(b.cache_prompt, true);
});

test('abort rejects with ABORTED and the server sees the disconnect', async t => {
  const m = await start(t, [{ text: 'x'.repeat(400), chunkMs: 40 }]);
  const c = new AbortController(); setTimeout(() => c.abort(), 100);
  await assert.rejects(client(m).complete({ messages: msgs, schema: {}, signal: c.signal }), e => e.code === 'ABORTED');
  await sleep(100); assert.deepEqual(m.aborted, [0]);
});

test('optional reasoning budget reserves room for the final response', async t => {
  const m = await start(t, [{text:'{}'}]);
  await client(m, {reasoningEffort:'low',reasoningBudget:128}).complete({messages:msgs,schema:{}});
  assert.equal(m.requests[0].reasoning_budget_tokens,128);
  assert.equal(Object.hasOwn(client(m).body(msgs,{}),'reasoning_budget_tokens'),false);
  for(const reasoningBudget of [-1,512,1.5,null])assert.throws(()=>client(m,{reasoningBudget}),/reasoningBudget/);
});

test('HTTP error and unreachable endpoint are distinct', async t => {
  const m = await start(t, [{ status: 503, text: 'down' }]);
  await assert.rejects(client(m).complete({ messages: msgs, schema: {} }), e => e.code === 'HTTP');
  await assert.rejects(new ModelClient({ ...cfg, endpoint: closedEndpoint }).complete({ messages: msgs, schema: {} }), e => e.code === 'NETWORK');
});

test('ready is true against the scripted endpoint and false against a closed port', async t => {
  const m = await start(t, []);
  assert.equal(await client(m).ready(), true);
  assert.equal(await new ModelClient({ ...cfg, endpoint: closedEndpoint }).ready(), false);
});

test('countTokens uses the token-count route and estimates when it is missing', async t => {
  const m = await start(t, []);
  // The scripted route counts the raw request body, which differs from the local estimate.
  const routed = Math.ceil(JSON.stringify(client(m).body(msgs, {type:'object'})).length / 4);
  assert.equal(await client(m).countTokens(msgs), routed);
  const estimate = Buffer.byteLength(JSON.stringify(msgs));
  assert.equal(await new ModelClient({ ...cfg, endpoint: closedEndpoint }).countTokens(msgs), estimate);
});

test('slot pins the request with id_slot', async t => {
  const m = await start(t, [{ text: '{}' }]);
  await client(m, { slot: 2 }).complete({ messages: msgs, schema: {} });
  assert.equal(m.requests[0].id_slot, 2);
});

test('no slot leaves id_slot out of the body', async t => {
  const m = await start(t, [{ text: '{}' }]);
  await client(m).complete({ messages: msgs, schema: {} });
  assert.equal(Object.hasOwn(m.requests[0], 'id_slot'), false);
});

async function rawServer(t, response) {
  const {default:http} = await import('node:http');
  const server = http.createServer((req,res) => { res.writeHead(200, {'content-type':'text/event-stream'}); res.end(response); });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  return {endpoint:`http://127.0.0.1:${server.address().port}/v1/chat/completions`};
}

test('valid JSON with premature EOF cannot become an actionable completion', async t => {
  const m=await rawServer(t, 'data: '+JSON.stringify({choices:[{delta:{content:'{"finish":{"answer":"done"}}'}}]})+'\n\n');
  await assert.rejects(client(m).complete({messages:msgs,schema:{}}), e=>e.code==='INCOMPLETE');
});
test('reasoning is retained as diagnostic output and never parsed as an action',async t=>{
 const m=await rawServer(t,'data: '+JSON.stringify({choices:[{delta:{reasoning_content:'Consider whether this draft is ready.'}}]})+'\n\n'+'data: '+JSON.stringify({choices:[{delta:{content:'{}'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
 const result=await client(m).complete({messages:msgs,schema:{}});
 assert.equal(result.text,'{}');assert.equal(result.reasoning,'Consider whether this draft is ready.');
 assert.doesNotMatch(JSON.stringify(result.request.messages),/Consider whether/);
});

test('output-limit termination and malformed chunks fail explicitly', async t => {
  for (const response of [
    'data: '+JSON.stringify({choices:[{delta:{content:'{}'},finish_reason:'length'}]})+'\n\ndata: [DONE]\n\n',
    'data: malformed\n\ndata: [DONE]\n\n',
    'data: '+JSON.stringify({error:{message:'server failure'}})+'\n\ndata: [DONE]\n\n',
  ]) {
    const m=await rawServer(t,response);
    await assert.rejects(client(m).complete({messages:msgs,schema:{}}), e=>{if(e.code==='INCOMPLETE'){assert.equal(e.response.text,'{}');assert.equal(e.response.finishReason,'length');assert.equal(e.response.done,true);}return ['INCOMPLETE','PROTOCOL'].includes(e.code);});
  }
});

test('missing tokenizer rejects images rather than budgeting their base64 as text', async () => {
  const c=new ModelClient({...cfg, endpoint:closedEndpoint});
  await assert.rejects(c.countTokens([{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}]), e=>e.code==='TOKEN_COUNT');
});

test('aborted token counting is not hidden by fallback estimation', async () => {
  const abort=new AbortController(); abort.abort();
  await assert.rejects(new ModelClient({...cfg,endpoint:closedEndpoint}).countTokens(msgs,{signal:abort.signal}), e=>e.code==='ABORTED');
});

test('request timeout is distinguishable from a user Stop', async t => {
  const m=await start(t,[{text:'x'.repeat(400),chunkMs:40}]);
  await assert.rejects(client(m,{requestTimeoutMs:30}).complete({messages:msgs,schema:{}}),e=>e.code==='TIMEOUT');
});

const preparedMsgs = [{role:'system',content:'rules'},{role:'user',content:'notes'},{role:'user',content:'current'}];

async function preparedServer(t, prepare) {
  const {default:http}=await import('node:http');
  const requests=[];
  const server=http.createServer(async(req,res)=>{
    let text='';for await(const part of req)text+=part;
    const body=JSON.parse(text); requests.push({url:req.url,body});
    if(req.url.endsWith('/prepare')){
      const result=prepare(body);res.writeHead(result.status??200,{'content-type':'application/json'});res.end(JSON.stringify(result.body??result));return;
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{delta:{content:'{}'},finish_reason:'stop'}],timings:{cache_n:17}})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  return {endpoint:`http://127.0.0.1:${server.address().port}/v1/chat/completions`,requests};
}

test('checkpoint hint uses engine token boundary and carries exact request binding', async t => {
  const m=await preparedServer(t,()=>({protocol:'exact-cache-v1',engine_instance:'engine-1',request_digest:'prepared-request',input_tokens:50,boundaries:[{name:'notes',messages:2,token_index:17,position:17,prefix_digest:'prepared-prefix'}]}));
  const out=await client(m).complete({messages:preparedMsgs,schema:{type:'object'},boundaries:[{name:'notes',messages:2}]});
  assert.equal(m.requests.length,2);
  const body=m.requests[1].body;
  assert.equal(body.cache_checkpoint,17);
  assert.equal(body.cache_request_digest,'prepared-request');
  assert.equal(body.cache_prefix_digest,'prepared-prefix');
  assert.deepEqual(out.request,body);
  assert.equal(out.cache.actualReused,17);
});

test('invalid prepared boundaries cannot reach inference', async t => {
  const m=await preparedServer(t,()=>({protocol:'exact-cache-v1',engine_instance:'engine-1',request_digest:'prepared-request',input_tokens:50,boundaries:[{name:'notes',token_index:51,prefix_digest:'prefix'}]}));
  await assert.rejects(client(m).complete({messages:preparedMsgs,schema:{},boundaries:[{name:'notes',messages:1}]}),e=>e.code==='PROTOCOL');
  assert.equal(m.requests.length,1);
});

test('editable notes do not move the protected instructions/objective checkpoint', async t => {
  const m=await preparedServer(t,body=>({protocol:'exact-cache-v1',engine_instance:'engine-1',request_digest:'request',input_tokens:80,boundaries:[
    {name:'instructions',messages:1,token_index:12,prefix_digest:'stable'},
    {name:'notes',messages:2,token_index:body.messages[1].content.length+20,prefix_digest:'edited-notes'},
  ]}));
  const c=client(m);
  for(const note of ['brief','longer revised working notes']){
    const messages=structuredClone(preparedMsgs);messages[1].content=note;
    const out=await c.complete({messages,schema:{},boundaries:[{name:'instructions',messages:1},{name:'notes',messages:2}]});
    assert.equal(out.request.cache_checkpoint,12);assert.equal(out.request.cache_prefix_digest,'stable');
  }
});

test('an endpoint without exact preparation cannot silently bypass prefix validation', async t => {
  const m=await preparedServer(t,()=>({status:404,body:{error:{message:'not found'}}}));
  await assert.rejects(client(m).complete({messages:preparedMsgs,schema:{},boundaries:[{name:'notes',messages:1}]}),e=>e.code==='HTTP'&&e.status===404);
  assert.equal(m.requests.length,1);
});

// Slow is not failed: limits apply to the absence of progress (memory pressure
// can make prefill and token streaming slow without anything being wrong).
test('a slow prefill longer than the idle limit still completes while the server answers health checks', async t => {
  const m = await start(t, [{ text: '{"finish":{"answer":"ok"}}', delayMs: 400 }]);
  const out = await client(m, { idleTimeoutMs: 100, firstByteTimeoutMs: 5000, livenessIntervalMs: 50 }).complete({ messages: msgs, schema: {} });
  assert.equal(out.text, '{"finish":{"answer":"ok"}}');
});
test('a long stream that keeps producing tokens is not cut off by elapsed time', async t => {
  const m = await start(t, [{ text: 'x'.repeat(400), chunkMs: 40 }]);
  const started = Date.now();
  const out = await client(m, { idleTimeoutMs: 300 }).complete({ messages: msgs, schema: {} });
  assert.equal(out.text.length, 400); assert(Date.now() - started > 180, 'the stream was expected to take a while');
});
test('a stream that stops producing tokens fails with a stall timeout', async t => {
  const m = await start(t, [{ text: 'x'.repeat(40), chunkMs: 400 }]);
  await assert.rejects(client(m, { idleTimeoutMs: 100 }).complete({ messages: msgs, schema: {} }), e => e.code === 'TIMEOUT' && /stalled/.test(e.message));
});
test('a server that stops answering health checks before the first token fails early', async t => {
  const { default: http } = await import('node:http');
  const server = http.createServer((req, res) => { if (req.url === '/health') { res.writeHead(503).end(); return; } /* never answers the completion */ });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => { server.closeAllConnections?.(); server.close(); });
  const started = Date.now();
  await assert.rejects(new ModelClient({ ...cfg, endpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, firstByteTimeoutMs: 10000, livenessIntervalMs: 30, livenessFailures: 2 }).complete({ messages: msgs, schema: {} }),
    e => e.code === 'TIMEOUT' && /health/.test(e.message));
  assert(Date.now() - started < 2000, 'a dead server was waited on until the first-byte limit');
});
