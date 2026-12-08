// A stand-in for a llama.cpp OpenAI-compatible server that answers with scripted text.
// Used to test agent mechanics without a model.
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const CHUNK_CHARS = 16;
const N_CTX = 32768;

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', d => { data += d; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function chunkText(text) {
  const chunks = [];
  for (let i = 0; i < text.length; i += CHUNK_CHARS) chunks.push(text.slice(i, i + CHUNK_CHARS));
  return chunks;
}

function tokenEstimate(s) {
  return Math.ceil(s.length / 4);
}

// script: an array of steps, or (requestBody, index) => step.
// step: { text, delayMs = 0, chunkMs = 0, status = 200 }
export async function startScriptedModel(script) {
  const requests = [];
  const aborted = [];
  let inFlight = 0;

  const stepFor = (body, index) => (typeof script === 'function' ? script(body, index) : script[index]);

  async function stream(req, res, raw, body, index) {
    const step = await stepFor(body, index);
    if (!step) return sendJson(res, 500, { error: { message: `no scripted step for request ${index}` } });
    const { text = '', delayMs = 0, chunkMs = 0, status = 200 } = step;
    if (status !== 200) return sendJson(res, status, { error: { message: text } });

    let finished = false;
    let closed = false;
    // Aborted when the connection closes (client disconnect or close()), so a parked wait ends at once.
    const disconnect = new AbortController();
    res.on('close', () => {
      closed = true;
      if (!finished) aborted.push(index);
      disconnect.abort();
    });
    // Resolves true when the wait ran out, false when the connection closed first.
    const wait = ms => sleep(ms, true, { signal: disconnect.signal }).catch(() => false);
    const write = obj => res.write(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`);
    const base = { id: `scripted-${index}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'scripted' };

    inFlight++;
    try {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      if (delayMs && !(await wait(delayMs))) return;
      const chunks = chunkText(text);
      for (let i = 0; i < chunks.length; i++) {
        if (closed) return;
        if (i > 0 && chunkMs && !(await wait(chunkMs))) return;
        if (closed) return;
        write({ ...base, choices: [{ index: 0, delta: { content: chunks[i] }, finish_reason: null }] });
      }
      if (closed) return;
      const promptN = tokenEstimate(raw);
      const predictedN = tokenEstimate(text);
      write({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: promptN, completion_tokens: predictedN, total_tokens: promptN + predictedN },
        timings: { cache_n: 0, prompt_n: promptN, predicted_n: predictedN },
      });
      write('[DONE]');
      finished = true;
      res.end();
    } finally {
      inFlight--;
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      if (req.method === 'GET' && path === '/health') return sendJson(res, 200, { status: 'ok' });
      if (req.method === 'GET' && path === '/slots') return sendJson(res, 200, [{ id: 0, n_ctx: N_CTX, is_processing: inFlight > 0 }]);
      if (req.method !== 'POST') return sendJson(res, 404, { error: { message: 'not found' } });

      const raw = await readBody(req);
      if (path === '/v1/chat/completions/input_tokens') {
        // Scripted mechanics budget, not a real model tokenizer: never count base64 as text.
        let images = 0;
        const text = JSON.stringify(JSON.parse(raw), (key, value) => {
          if (value?.type === 'image_url') { images++; return {type: 'image_placeholder'}; }
          return value;
        });
        return sendJson(res, 200, {input_tokens: tokenEstimate(text) + images * 1024});
      }
      if (path !== '/v1/chat/completions') return sendJson(res, 404, { error: { message: 'not found' } });

      let body;
      try { body = JSON.parse(raw); } catch { return sendJson(res, 400, { error: { message: 'invalid JSON body' } }); }
      const index = requests.length;
      requests.push(body);
      await stream(req, res, raw, body, index);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: { message: String(err?.message ?? err) } });
      else res.destroy();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();

  return {
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    requests,
    aborted,
    close() {
      server.closeAllConnections();
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
}
