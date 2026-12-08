// Client for an OpenAI-compatible chat completions server (llama.cpp's server, or the scripted stand-in in tests).
// One `complete` call is one streamed inference; its signal cancels the HTTP request.

const COMPLETIONS_PATH = '/v1/chat/completions';

export class ModelError extends Error {
  constructor(code, message, { status, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ModelError';
    this.code = code; // ABORTED | HTTP | NETWORK | EMPTY
    if (status !== undefined) this.status = status;
  }
}

function isAbort(err, signal) {
  return signal?.aborted || err?.name === 'AbortError';
}

function abortFailure(signal, cause, operation = 'model request') {
  const timedOut = signal?.reason?.name === 'TimeoutError';
  const detail = signal?.reason?.noProgress ? `: ${signal.reason.message}` : '';
  return new ModelError(timedOut ? 'TIMEOUT' : 'ABORTED', `${operation} ${timedOut ? 'timed out' : 'aborted'}${detail}`, {cause});
}
// A limit on the absence of progress, not on elapsed time.
const noProgress = message => Object.assign(new Error(message), {name: 'TimeoutError', noProgress: true});

async function errorText(res) {
  try {
    const raw = await res.text();
    try { return JSON.parse(raw)?.error?.message ?? raw; } catch { return raw; }
  } catch {
    return '';
  }
}

export class ModelClient {
  // Under memory pressure a response can be slow without being dead: prefill of
  // a long context with weights paged back in, or tokens arriving slowly. Limits
  // therefore apply to the absence of progress: until the first streamed bytes
  // (while the server keeps answering /health), and between streamed chunks.
  // requestTimeoutMs remains an optional overall cap and is off by default.
  constructor({ endpoint, model, apiKey, reasoningEffort, reasoningBudget, maxOutputTokens, slot, requestTimeoutMs, firstByteTimeoutMs = 600000, idleTimeoutMs = 120000, livenessIntervalMs = 15000, livenessFailures = 3, probeTimeoutMs = 10000 }) {
    this.endpoint = endpoint;
    this.base = endpoint.endsWith(COMPLETIONS_PATH) ? endpoint.slice(0, -COMPLETIONS_PATH.length) : endpoint;
    this.model = model;
    this.apiKey = apiKey;
    this.reasoningEffort = reasoningEffort;
    if (reasoningBudget !== undefined && (!Number.isSafeInteger(reasoningBudget) || reasoningBudget < 0 || reasoningBudget >= maxOutputTokens)) throw Error('reasoningBudget must be a nonnegative integer smaller than maxOutputTokens');
    this.reasoningBudget = reasoningBudget;
    this.maxOutputTokens = maxOutputTokens;
    this.slot = slot;
    this.requestTimeoutMs = requestTimeoutMs;
    Object.assign(this, {firstByteTimeoutMs, idleTimeoutMs, livenessIntervalMs, livenessFailures});
    this.probeTimeoutMs = probeTimeoutMs;
  }

  headers() {
    const h = { 'content-type': 'application/json' };
    if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  body(messages, schema) {
    const body = {
      model: this.model, messages, stream: true, stream_options: { include_usage: true },
      temperature: 0, max_tokens: this.maxOutputTokens, cache_prompt: true,
      response_format: { type: 'json_schema', json_schema: { name: 'agent_response', strict: true, schema } },
      chat_template_kwargs: { reasoning_effort: this.reasoningEffort, enable_thinking: this.reasoningEffort !== 'off' },
    };
    if (this.slot !== undefined && this.slot !== null) body.id_slot = this.slot;
    if (this.reasoningBudget !== undefined) body.reasoning_budget_tokens = this.reasoningBudget;
    return body;
  }

  async capabilities({signal} = {}) {
    const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.probeTimeoutMs)]) : AbortSignal.timeout(this.probeTimeoutMs);
    const res = await fetch(`${this.base}/v1/cache/capabilities`, {headers:this.headers(), signal:bounded});
    if (res.status === 404) { await res.body?.cancel(); return null; }
    if (!res.ok) throw new ModelError('HTTP', `Capabilities: ${res.status}: ${await errorText(res)}`, {status:res.status});
    return res.json();
  }

  async prepare(body, boundaries, signal) {
    let res;
    try {
      res = await fetch(`${this.base}${COMPLETIONS_PATH}/prepare`, {
        method:'POST', headers:this.headers(), body:JSON.stringify({...body, boundaries}), signal,
      });
    } catch (error) {
      if (isAbort(error, signal)) throw abortFailure(signal, error, 'request preparation');
      throw new ModelError('NETWORK', `Request preparation failed: ${error.message}`, {cause:error});
    }
    if (!res.ok) throw new ModelError('HTTP', `Request preparation: ${res.status}: ${await errorText(res)}`, {status:res.status});
    const prepared = await res.json();
    if (prepared.protocol !== 'exact-cache-v1' || typeof prepared.engine_instance !== 'string'
        || typeof prepared.request_digest !== 'string' || !Number.isSafeInteger(prepared.input_tokens)
        || !Array.isArray(prepared.boundaries)) throw new ModelError('PROTOCOL', 'Invalid engine preparation response');
    const names = new Set(boundaries.map(b=>b.name));
    for (const b of prepared.boundaries) {
      if (!names.has(b.name) || !Number.isSafeInteger(b.token_index) || b.token_index < 0
          || b.token_index > prepared.input_tokens || typeof b.prefix_digest !== 'string') {
        throw new ModelError('PROTOCOL', 'Engine returned an invalid checkpoint boundary');
      }
    }
    return prepared;
  }

  async complete({ messages, schema, signal, boundaries = [] }) {
    const progress = new AbortController();
    signal = AbortSignal.any([...(signal ? [signal] : []), progress.signal, ...(this.requestTimeoutMs ? [AbortSignal.timeout(this.requestTimeoutMs)] : [])]);
    let stall, liveness, streaming = false;
    const expect = (ms, message) => { clearTimeout(stall); stall = setTimeout(() => progress.abort(noProgress(message)), ms); };
    expect(this.firstByteTimeoutMs, `no response within ${Math.round(this.firstByteTimeoutMs / 1000)} s`);
    // Before the first streamed bytes (prefill), a server that stops answering
    // /health has failed; one that answers is still working, however slowly.
    let misses = 0, probing = false;
    liveness = setInterval(async () => {
      if (streaming || probing || signal.aborted) return; probing = true;
      try { const r = await fetch(`${this.base}/health`, {signal: AbortSignal.timeout(Math.min(this.livenessIntervalMs, 10000))}); misses = r.ok ? 0 : misses + 1; }
      catch { misses++; }
      finally { probing = false; }
      if (misses >= this.livenessFailures) progress.abort(noProgress(`model server stopped answering health checks (${misses} in a row)`));
    }, this.livenessIntervalMs);
    try { return await this.stream({ messages, schema, signal, boundaries, expect, onFirstBytes: () => { streaming = true; } }); }
    finally { clearTimeout(stall); clearInterval(liveness); }
  }

  async stream({ messages, schema, signal, boundaries, expect, onFirstBytes }) {
    const started = Date.now();
    if (signal?.aborted) throw abortFailure(signal);
    const request = this.body(messages, schema);
    boundaries = boundaries.filter(b => b.messages < messages.length);
    const prepared = boundaries.length ? await this.prepare(request, boundaries, signal) : null;
    // Protect the stable instructions/objective before editable notes. Moving
    // a notes fence changes prefill partitions and forces a conservative miss.
    // The server can still retain the later complete-image checkpoint when all
    // intervening notes and image bytes match.
    const checkpoint = prepared?.boundaries.find(b=>b.name === 'instructions' || b.name === 'objective')
      ?? prepared?.boundaries.find(b=>b.name === 'notes');
    if (checkpoint?.token_index > 0) Object.assign(request, {
      cache_checkpoint: checkpoint.token_index,
      cache_request_digest: prepared.request_digest,
      cache_prefix_digest: checkpoint.prefix_digest,
    });

    let res;
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(request),
        signal,
      });
    } catch (err) {
      if (isAbort(err, signal)) throw abortFailure(signal, err);
      throw new ModelError('NETWORK', `model endpoint unreachable: ${err?.cause?.message ?? err?.message ?? err}`, { cause: err });
    }

    if (!res.ok) {
      const detail = await errorText(res);
      throw new ModelError('HTTP', `model endpoint answered ${res.status}${detail ? `: ${detail}` : ''}`, { status: res.status });
    }

    let text = '', reasoning = '';
    let usage = null;
    let timings = null;
    let done = false;
    let finishReason = null;
    let firstTokenMs = null;
    const handle = data => {
      let chunk;
      try { chunk = JSON.parse(data); } catch { throw new ModelError('PROTOCOL', 'model sent malformed stream data'); }
      if (chunk.error) throw new ModelError('PROTOCOL', chunk.error.message ?? 'model stream error');
      if (chunk.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
      const content = chunk.choices?.[0]?.delta?.content;
      const reasoningContent = chunk.choices?.[0]?.delta?.reasoning_content;
      if(typeof reasoningContent==='string')reasoning+=reasoningContent;
      if (typeof content === 'string') { if (content && firstTokenMs === null) firstTokenMs = Date.now() - started; text += content; }
      if (chunk.usage) usage = chunk.usage;
      if (chunk.timings) timings = chunk.timings;
    };

    try {
      const decoder = new TextDecoder();
      let buffer = '';

      for await (const bytes of res.body) {
        onFirstBytes(); expect(this.idleTimeoutMs, `model stream stalled for ${Math.round(this.idleTimeoutMs / 1000)} s`);
        buffer += decoder.decode(bytes, { stream: true });
        let nl;
        while (!done && (nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl).replace(/\r$/, '');
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') done = true;
          else handle(data);
        }
        if (done) break;
      }
    } catch (err) {
      if (isAbort(err, signal)) throw abortFailure(signal, err);
      if (err instanceof ModelError) throw err;
      throw new ModelError('NETWORK', `model stream failed: ${err?.message ?? err}`, { cause: err });
    }
    if (signal?.aborted) throw abortFailure(signal);

    if (!done || finishReason !== 'stop') {
      const error=new ModelError('INCOMPLETE', `Model response did not complete normally (finish_reason=${finishReason ?? 'missing'}, done=${done})`);
      // Preserve the failed generation for diagnostics; callers must not execute it.
      error.response={text,...(reasoning?{reasoning}:{}),usage,timings,finishReason,done,ms:Date.now()-started};
      throw error;
    }
    if (!text) throw new ModelError('EMPTY', 'model returned no text');
    return { text, ...(reasoning?{reasoning}:{}), usage, timings, ms: Date.now() - started, firstTokenMs, request,
      cache: prepared ? {engineInstance:prepared.engine_instance, requestDigest:prepared.request_digest,
        checkpoint:checkpoint??null, inputTokens:prepared.input_tokens, actualReused:timings?.cache_n??null} : {mode:'native'} };
  }

  // A missing model tokenizer cannot safely budget multimodal requests. Text-only
  // fallback uses UTF-8 bytes, deliberately conservative, and records its source.
  async countTokens(messages, {signal, schema} = {}) {
    const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.probeTimeoutMs)]) : AbortSignal.timeout(this.probeTimeoutMs);
    let failure;
    try {
      const res = await fetch(`${this.base}${COMPLETIONS_PATH}/input_tokens`, {
        method: 'POST', headers: this.headers(),
        body: JSON.stringify(this.body(messages, schema ?? {type: 'object'})), signal: bounded,
      });
      if (res.ok) {
        const n = (await res.json())?.input_tokens;
        if (Number.isFinite(n) && n >= 0) { this.tokenCountSource = 'endpoint'; return n; }
      } else await res.body?.cancel();
    } catch (err) { failure = err; }
    if (bounded.aborted) throw abortFailure(bounded, failure, 'token counting');
    const images = messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'));
    if (images) throw new ModelError('TOKEN_COUNT', 'Endpoint did not provide a token count for this image-bearing request');
    this.tokenCountSource = 'utf8-upper-estimate';
    return Buffer.byteLength(JSON.stringify(messages), 'utf8');
  }

  async ready({signal} = {}) {
    try {
      const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.probeTimeoutMs)]) : AbortSignal.timeout(this.probeTimeoutMs);
      const res = await fetch(`${this.base}/health`, {headers: this.headers(), signal: bounded});
      await res.body?.cancel();
      return res.status === 200;
    } catch { return false; }
  }
}
