import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startScriptedModel } from './testing/scripted-model.mjs';

async function start(t, script) {
  const m = await startScriptedModel(script);
  t.after(() => m.close());
  return m;
}

// POST a chat request and return the concatenated delta content of the SSE stream.
async function collect(endpoint, body, signal) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  assert.equal(res.status, 200);
  const raw = await res.text();
  let text = '';
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const data = line.slice(6);
    if (data === '[DONE]') break;
    const chunk = JSON.parse(data);
    text += chunk.choices?.[0]?.delta?.content ?? '';
  }
  return text;
}

test('streams the scripted text and records the request', async t => {
  const m = await start(t, [{ text: '{"finish":{"answer":"ok"}}' }]);
  assert.equal(await collect(m.endpoint, { messages: [{ role: 'user', content: 'hi' }] }), '{"finish":{"answer":"ok"}}');
  assert.equal(m.requests[0].messages[0].content, 'hi');
});

test('a client that disconnects mid-stream is recorded as aborted', async t => {
  const m = await start(t, [{ text: 'x'.repeat(200), chunkMs: 50 }]);
  const c = new AbortController();
  const p = collect(m.endpoint, { messages: [] }, c.signal).catch(() => {});
  await sleep(120); c.abort(); await p; await sleep(80);
  assert.deepEqual(m.aborted, [0]);
});

test('a step can return an HTTP error', async t => {
  const m = await start(t, [{ status: 503, text: 'down' }]);
  assert.equal((await fetch(m.endpoint, { method: 'POST', body: '{}' })).status, 503);
});

test('health returns 200', async t => {
  const m = await start(t, []);
  const res = await fetch(new URL('/health', m.endpoint));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('/slots reports is_processing during a slow stream and not after it ends', async t => {
  const m = await start(t, [{ text: 'y'.repeat(64), chunkMs: 50 }]);
  const slots = async () => (await (await fetch(new URL('/slots', m.endpoint))).json());
  assert.deepEqual(await slots(), [{ id: 0, n_ctx: 32768, is_processing: false }]);
  const p = collect(m.endpoint, { messages: [] });
  await sleep(60);
  assert.equal((await slots())[0].is_processing, true);
  assert.equal(await p, 'y'.repeat(64));
  assert.equal((await slots())[0].is_processing, false);
  assert.deepEqual(m.aborted, []);
});

test('/slots goes idle soon after a client aborts during a long delay', async t => {
  const m = await start(t, [{ text: 'z', delayMs: 3000 }]);
  const slots = async () => (await (await fetch(new URL('/slots', m.endpoint))).json());
  const c = new AbortController();
  const p = collect(m.endpoint, { messages: [] }, c.signal).catch(() => {});
  await sleep(100);
  assert.equal((await slots())[0].is_processing, true);
  const abortedAt = Date.now();
  c.abort(); await p;
  while ((await slots())[0].is_processing && Date.now() - abortedAt < 1000) await sleep(20);
  assert.equal((await slots())[0].is_processing, false, 'still processing 1 s after the abort');
  assert.deepEqual(m.aborted, [0]);
});
