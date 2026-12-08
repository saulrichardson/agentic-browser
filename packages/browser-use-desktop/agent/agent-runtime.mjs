import {workingInstructions} from '../working/instructions.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {ChatStore, publicArtifact, upsertItem} from '../chat-store.mjs';
import {toolPresentation} from '../tool-results.mjs';
import {resolveSettings} from './settings.mjs';
import {Journal} from './journal.mjs';
import {ModelClient} from './model-client.mjs';
import {Executor} from './executor.mjs';
import {runTurn, turnEnding} from './loop.mjs';
import {responseSchema} from './operations.mjs';
import {executionSummary, liveReceipt} from './executions.mjs';

const now = () => new Date().toISOString();

const textInput = text => [{type: 'text', text, textElements: []}];

export class AgentRuntime extends EventEmitter {
  constructor(c, host, {model, store} = {}) {
    super();
    this.c = c; this.host = host;
    this.settings = resolveSettings(c.dataRoot, c.agent);
    this.responseOptions = {...this.settings};
    this.responseSchema = responseSchema(this.responseOptions);
    this.instructions = workingInstructions(this.responseOptions).trimEnd() + '\n';
    this.profileHash = createHash('sha256').update(this.instructions+JSON.stringify(this.responseSchema)).digest('hex');
    this.store = store || new ChatStore(c.dataRoot);
    this.journal = new Journal(this.store.db, {dataRoot: c.dataRoot});
    this.executor = new Executor(host, this.store, this.journal, this.settings);
    this.model = model; this.active = null; this.locks = new Map(); this.lastError = null; this._ready = false; this.unledgered = [];
    for (const t of this.store.list()) if (['starting', 'running', 'stopping'].includes(t.turn?.status)) {
      t.turn = {...t.turn, status: 'interrupted', error: {message: 'The local service restarted. Send a message to continue.'}};
      this.unledgered.push(t.id);
      t.queuePaused = true; t.requests = [];
      for (const item of t.items) if (['running', 'inProgress'].includes(item.status)) item.status = 'interrupted';
      this.store.save(t);
    }
  }
  get ready() { return this._ready; }
  profile() { return {id: 'clone-workspace-v1', profileHash: this.profileHash, model: this.settings.model, instructions: this.instructions}; }
  fail(e) { this.lastError = e.message; this.emit('change'); }
  save(t) { this.store.save(t); this.emit('change', t.id); return t; }
  get(id) { const t = this.store.get(id); if (!t) throw Error('Chat not found'); return t; }
  summaries() { return this.store.list().map(({id,title,createdAt,updatedAt,turn}) => ({id,title,createdAt,updatedAt,status:turn?.status || 'idle'})); }
  snapshot(id) {
    const t = id ? this.store.get(id) : null;
    return {thread: t ? {...t, artifacts: this.store.artifacts(id).map(publicArtifact)} : null, threads: this.summaries(), runtime: {ready: this.ready, error: this.lastError, model: this.settings.model, profile: 'clone-workspace-v1', activeThreadId: this.active?.threadId || null}};
  }
  async initialize() {
    if (this.closing) throw Error('Runtime is closing');
    if (!this.initializing) this.initializing = (async () => {
      // Turns a restart interrupted get their ledger once the host can be asked.
      for (const id of [...this.unledgered]) { const t = this.store.get(id); if (t?.turn) this.save(this.attachLedger(t, t.turn.id, await this.executionLedger(id))); this.unledgered.shift(); }
      if (!this.model) {
        const apiKey = await fs.readFile(this.settings.apiKeyFile, 'utf8').catch(e => { if (e.code !== 'ENOENT') throw e; return ''; });
        this.model = new ModelClient({...this.settings, apiKey: apiKey.trim()});
      }
      this._ready = true; this.lastError = null; this.emit('change');
    })().catch(e => { this.initializing = null; this.fail(e); throw e; });
    return this.initializing;
  }
  async create() {
    await this.initialize();
    const id = randomUUID(), workspace = path.join(this.c.dataRoot, 'chats', id);
    await fs.mkdir(workspace, {recursive: true, mode: 0o700});
    await fs.writeFile(path.join(workspace, 'profile.json'), JSON.stringify({manifest: this.profile()}, null, 2), {mode: 0o600});
    return this.save({id, title: 'New chat', workspace, profile: 'clone-workspace-v1', profileHash: this.profileHash, createdAt: now(), items: [], queue: [], requests: [], turn: null});
  }
  async send(id, text, {messageId = randomUUID(), queue = false} = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 32000) throw Error('Enter a message of at most 32,000 characters');
    if (typeof messageId !== 'string' || !messageId || messageId.length > 256) throw Error('Invalid messageId');
    return this.lock(id, () => this.submit(id, text.trim(), messageId, queue));
  }
  async lock(id, fn) {
    const previous = this.locks.get(id) || Promise.resolve();
    const operation = previous.catch(() => {}).then(fn);
    this.locks.set(id, operation);
    try { return await operation; } finally { if (this.locks.get(id) === operation) this.locks.delete(id); }
  }
  async submit(id, text, clientId, queue, fromQueue = false) {
    await this.initialize();
    const t = this.get(id);
    if (t.profile !== 'clone-workspace-v1' || t.profileHash !== this.profileHash) throw Error('This chat uses a different browser profile. Start a new chat.');
    if (fromQueue && (this.active || this.closing || t.queuePaused || t.queue[0]?.id !== clientId)) return t;
    if (t.items.some(i => i.clientId === clientId) || (!fromQueue && t.queue.some(i => i.id === clientId))) return t;
    if (this.active && this.active.threadId !== id) throw Error('Another chat is using the browser. Stop it before starting this chat.');
    if (this.active?.closed) throw Error('The browser is stopping. Your message has not been sent.');
    if (queue && this.active) {
      if (t.queue.length >= 5) throw Error('The follow-up queue is full');
      t.queue.push({id: clientId, text}); return this.save(t);
    }
    if (fromQueue) text = t.queue.shift().text; // Consume the latest edited text only after admission, without another await.
    upsertItem(t, {id: 'user-' + clientId, clientId, type: 'userMessage', content: textInput(text), delivery: 'accepted'});
    if (t.title === 'New chat') t.title = text.slice(0, 65);
    this.journal.append(id, {kind: 'user', id: clientId, text});
    if (this.active) {
      this.active.epoch++; this.active.inference?.abort();
      return this.save(t);
    }
    const run = {threadId: id, workspace: t.workspace, turnId: randomUUID(), owner: randomUUID(), closed: false, epoch: 0, controller: new AbortController(), inferences: 0, interactions: 0};
    // Admission happens without an await after checking this.active.
    this.active = run; t.queuePaused = false; t.turn = {id: run.turnId, status: 'starting', startedAt: now()}; t.usage = {inferences: 0, interactions: 0}; this.save(t);
    run.timer = setTimeout(() => this.stop(id, `Reached the limit of ${this.settings.caps.wallSeconds} seconds`, 'failed').catch(e => this.fail(e)), this.settings.caps.wallSeconds * 1000);
    run.done = this.executeRun(run);
    return this.get(id);
  }
  async executeRun(run) {
    let status = 'completed', error;
    try {
      const t = this.get(run.threadId); t.turn.status = 'running'; this.save(t);
      await runTurn(this, run);
    } catch (e) { status = 'failed'; error = e.message; }
    finally {
      run.closed = true; clearTimeout(run.timer);
      // A rejected worker transport may still have an executing child. Quiesce
      // owned work before releasing admission; releaseAll alone cannot stop JS.
      if (status === 'failed' && !run.cleanup) {
        run.cleanup = Promise.resolve().then(() => this.host.stop(run, turnEnding(status, error)));
        run.cleanup.catch(() => {});
      }
      try { if (run.cleanup) await run.cleanup; } catch (e) { error = error || e.message; }
      try {
        // A preparation still open when the turn ends is discarded with the turn's own ending.
        const released = await this.host.release(run.stopping ? turnEnding(run.stopStatus || 'interrupted', run.stopReason) : turnEnding(status, error));
        if (released?.errors?.length) throw Error('Input cleanup failed: ' + JSON.stringify(released.errors));
      } catch (e) { error = error || e.message; status = 'failed'; }
      if (run.stopping) { status = run.stopStatus || 'interrupted'; error = run.stopReason || error; }
      const executions = await this.executionLedger(run.threadId);
      const t = this.attachLedger(this.get(run.threadId), run.turnId, executions);
      t.turn = {...t.turn, status, finishedAt: now(), ...(error ? {error: {message: error}} : {})}; t.requests = [];
      if (status !== 'completed') t.queuePaused = true;
      for (const item of t.items) if (['running', 'inProgress'].includes(item.status)) item.status = run.stopping ? 'interrupted' : 'failed';
      if (this.active === run) this.active = null;
      this.save(t);
      if (!this.closing && status === 'completed' && t.queue.length && !t.queuePaused) {
        setImmediate(() => this.drainQueue(t.id).catch(e => { if (!this.closing) this.fail(e); }));
      }
    }
  }
  // The harness's own record of the executions this chat issued and what has
  // been concluded about each, so the model's answer is never the only record.
  async executionLedger(threadId) {
    if (!this.host.workingStatus) return null;
    try {
      const issued = new Set(this.journal.transcript(threadId).filter(e => e.kind === 'execution').map(e => e.attempt));
      if (!issued.size) return [];
      const {receipts = []} = await this.host.workingStatus();
      return receipts.filter(receipt => issued.has(receipt.attempt)).map(executionSummary);
    } catch (e) { return {error: e.message}; }
  }
  attachLedger(t, turnId, executions) {
    if (!executions) return t;
    this.journal.append(t.id, {kind: 'ledger', turnId, executions});
    t.turn = {...t.turn, executions};
    return t;
  }
  async drainQueue(id) {
    if (this.closing) return;
    return this.lock(id, () => {
      const t = this.get(id), next = t.queue[0];
      if (!next || t.queuePaused || this.active || this.closing) return t;
      return this.submit(id, next.text, next.id, false, true);
    });
  }
  updateUsage(run) { const t = this.get(run.threadId); t.usage = {inferences: run.inferences, interactions: run.interactions}; this.save(t); }
  markDelivered(run, ids) { const t = this.get(run.threadId); for (const item of t.items) if (ids.includes(item.clientId)) item.delivery = 'delivered'; this.save(t); }
  message(run, text) { if (run.closed) return; const t = this.get(run.threadId); t.items.push({id: randomUUID(), turnId: run.turnId, type: 'agentMessage', text, status: 'completed'}); this.save(t); }
  startCard(run, tool, args) {
    const t = this.get(run.threadId), id = randomUUID();
    t.items.push({id, turnId: run.turnId, type: 'dynamicToolCall', tool, arguments: args, status: 'inProgress', presentation: {activity: [], outputs: []}}); this.save(t); return id;
  }
  async finishCard(run, id, result) {
    const presentation = toolPresentation(this.store, run.threadId, result);
    if (run.closed) return;
    const t = this.get(run.threadId), item = t.items.find(i => i.id === id);
    item.presentation = presentation; item.status = result.success === false ? 'failed' : 'completed'; this.save(t);
  }
  async workspaceOperation(run, op, workingDecision) {
    const id = this.startCard(run, op.op, op); let lines, outputs = [], success = true;
    try {
      if (op.op === 'notes') {
        if (op.text.length > this.settings.notesMaxCharacters) throw Error(`Notes exceed ${this.settings.notesMaxCharacters} characters`);
        const previous = this.journal.workspace(run.threadId);
        if (previous.notes === op.text) lines = [`Working notes unchanged (${op.text.length} characters, revision ${previous.revision})`];
        else {
          const state = this.journal.editWorkspace(run.threadId, op, w => ({...w, notes: op.text}));
          lines = [`Updated working notes (${op.text.length} characters, revision ${state.revision})`];
        }
      } else if (op.op === 'retrieve') {
        let item;
        if (op.source === 'snapshot') {
          const snapshot = this.journal.getSnapshot(run.threadId, op.snapshot);
          if (!snapshot) throw Error(`Snapshot ${op.snapshot} not found in this chat`);
          item = {source: 'snapshot', snapshotId: snapshot.id};
        } else if (op.source === 'execution') {
          if(!this.host.workingEvidence)throw Error('Execution evidence is unavailable');
          // Without a step: the execution's receipt and accepted calls; with one: that step's live reply.
          if(op.step===undefined){
            const {receipts=[]}=await this.host.workingStatus(),receipt=receipts.findLast(r=>r.attempt===op.attempt);
            if(!receipt)throw Error('Unknown execution receipt');
            item={source:'execution',content:{receipt:liveReceipt(receipt),acceptedCalls:receipt.calls??[]}};
          }else item={source:'execution',content:await this.host.workingEvidence(run,op.attempt,op.step)};
        } else if (op.source === 'submission') {
          const content = this.journal.getSubmission(run.threadId, op.submission);
          if (!content) throw Error(`Submission ${op.submission} not found in this chat`);
          item = {source: 'submission', content};
        } else item = {source: 'search', content: this.journal.search(run.threadId, op.query, op.limit ?? 8)};
        const state = this.journal.editWorkspace(run.threadId, op, w => {
          if (w.evidence.length >= this.settings.evidenceMaxItems) throw Error(`Evidence holds ${w.evidence.length} items; drop an item before retrieving more`);
          const evidence = [...w.evidence, {...item, handle: `e${w.nextEvidence}`}];
          const characters = evidence.reduce((sum, e) => sum + (e.source === 'snapshot' ? JSON.stringify(this.journal.getSnapshot(run.threadId, e.snapshotId)).length : JSON.stringify(e.content).length), 0);
          if (characters > this.settings.evidenceMaxCharacters) throw Error(`Evidence exceeds ${this.settings.evidenceMaxCharacters} characters; drop older evidence first`);
          return {...w, evidence, nextEvidence: w.nextEvidence + 1};
        });
        lines = [`Retrieved ${item.source} as ${state.evidence.at(-1).handle}; its content is in the evidence region`];
      } else if (op.op === 'drop') {
        this.journal.editWorkspace(run.threadId, op, w => ({...w, evidence:w.evidence.filter(e=>!op.handles.includes(e.handle))}));
        lines = [`Evidence ${op.handles.join(', ')} is no longer retained; durable history is unchanged`];
      } else if (op.op === 'review' || op.op === 'accept' || op.op === 'discard') {
        if(workingDecision?.epoch!==run.epoch)throw Error('Decision superseded by a new user instruction');
        if(op.op==='review'&&!Number.isInteger(workingDecision?.revision))throw Error('Review requires the working state shown in this inference');
        if(op.op==='accept'&&(workingDecision?.view!=='review'||!workingDecision.review?.token))throw Error('Accept requires a completed fresh live review shown in this inference');
        // This chat's link to the execution it asks for, recorded before anything can be sent.
        if(op.op==='accept'){const {attempt}=await this.host.workingStatus();if(attempt)this.journal.append(run.threadId,{kind:'execution',attempt});}
        const result=op.op==='review'?await this.host.workingReview(run,workingDecision.revision):op.op==='accept'?await this.host.workingAccept(run,workingDecision.revision,workingDecision.review.token,workingDecision.epoch):await this.host.workingReset(run);
        lines=[JSON.stringify(result)];success=!result.refused&&!result.error;
      } else throw Error('Unsupported workspace operation');
    } catch (e) { if (run.closed) throw e; lines = [e.message]; success = false; }
    if (run.closed) throw Error('Stopped');
    this.journal.append(run.threadId, {kind: 'results', lines});
    await this.finishCard(run, id, {activity: lines.map(text => ({type: 'text', text})), outputs, success});
    return {success, observe: ['review','accept','discard'].includes(op.op), detail:success ? op.op+' completed; see current view and execution receipt' : lines.join('\n')};
  }
  async stop(id, reason, status = 'interrupted') {
    const run = this.active;
    if (!run || run.threadId !== id) return this.get(id);
    if (!run.stopping) {
      run.stopping = true; run.closed = true; run.stopReason = reason; run.stopStatus = status; clearTimeout(run.timer);
      run.controller.abort(); run.inference?.abort();
      const t = this.get(id); t.turn.status = 'stopping'; t.queuePaused = true; this.save(t);
      run.cleanup ||= Promise.resolve().then(() => this.host.stop(run, reason ? turnEnding(status, reason) : 'Stop')); run.cleanup.catch(() => {});
    }
    await run.done;
    return this.get(id);
  }
  async editQueue(id, messageId, text) {
    const t = this.get(id), i = t.queue.findIndex(x => x.id === messageId);
    if (i < 0) throw Error('Queued message not found');
    if (text === null) t.queue.splice(i, 1);
    else if (typeof text === 'string' && text.trim() && text.length <= 32000) t.queue[i].text = text.trim();
    else throw Error('Enter a message of at most 32,000 characters');
    return this.save(t);
  }
  answer() { throw Error('This request is no longer pending'); }
  async close() {
    if (this.closed) return;
    this.closing = true;
    if (this.active) await this.stop(this.active.threadId, 'Service shutting down');
    this._ready = false; this.store.close(); this.closed = true;
  }
}
