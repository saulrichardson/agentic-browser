import {ContextRenderer} from './context.mjs';
import {parseResponse, responseSchema, ResponseError} from './operations.mjs';

import fs from 'node:fs/promises';

const append = (r, run, entry) => r.journal.append(run.threadId, entry);
// Why a turn ended, as the cause recorded for a preparation it leaves open.
export const turnEnding = (status, why) => `turn ${status}${why ? ': ' + String(why).slice(0, 300) : ''}`;
const checkOpen = run => { if (run.closed) throw Error('Stopped'); };
const cap = (name, n) => Error(`Reached the limit of ${n} ${name}`);

export async function runTurn(r, run) {
  const {settings, journal, executor} = r;
  const responseOptions = r.responseOptions;
  let schema = r.responseSchema, phase = 'live';
  const renderer = new ContextRenderer(settings, {
    countTokens: (messages, options) => r.model.countTokens(messages, {...options, schema}),
    readImage: async filename => (await fs.readFile(filename)).toString('base64'),
  });
  let snapshot, preview, viewStatus = null, workspaceErrors = [];
  // One transition owns current reality. Replacement rendering uses this
  // observation boundary to supersede old observations and active work; notes,
  // selected evidence and the append-only journal are unaffected.
  const refreshObservation = async status => {
    const current = await executor.observe(run); checkOpen(run);
    snapshot = current;
    append(r, run, {kind: 'observation', snapshotId: current.id});
    preview = structuredClone(await r.host.workingStatus?.());
    phase = current.meta?.preparedSnapshotId || preview?.view==='review' ? 'review' : current.provenance?.origin==='working' || preview?.view==='working' || preview?.state==='prepared'&&preview.preparedCalls?.length ? 'unavailable' : 'live';
    schema = responseSchema({...responseOptions,phase});
    viewStatus = status ?? null;
  };
  await r.host.begin(run); checkOpen(run);
  await refreshObservation();
  while (!run.closed) {
    if (run.inferences >= settings.caps.inferences) throw cap('inferences', settings.caps.inferences);
    const epoch = run.epoch;
    const controller = new AbortController(); run.inference = controller;
    let rendered, response, workingDecision;
    const startedAt = new Date().toISOString();
    try {
      const unresolved = journal.unresolved(run.threadId);
      const transcript = journal.transcript(run.threadId, {withSequence: true});
      const workspace = journal.workspace(run.threadId);
      // Approval refers to the state shown for THIS inference. Never substitute
      // a newer revision/token when executing a model decision later.
      workingDecision=structuredClone({epoch,revision:preview?.revision,view:preview?.view,review:preview?.review});
      const latestSubmission=journal.latestSubmission(run.threadId);
      const runtimeStatus = {lastSubmission: latestSubmission, phase, 'Unresolved attempts (do not replay automatically)': unresolved, viewChange: viewStatus,
        workspaceErrors, workspace: {notesCharacters: workspace.notes.length, evidenceItems: workspace.evidence.length},
        ...(preview ? {preview} : {})};
      rendered = await renderer.render({instructions: r.instructions, transcript, workspace, runtimeStatus, snapshots: id => journal.getSnapshot(run.threadId, id), signal: controller.signal});
      checkOpen(run);
      if (epoch !== run.epoch) continue;
      if (run.inferences >= settings.caps.inferences) throw cap('inferences', settings.caps.inferences);
      run.inferences++; r.updateUsage(run);
      r.markDelivered(run, transcript.filter(e => e.kind === 'user').map(e => e.id));
      response = await r.model.complete({messages: rendered.messages, boundaries: rendered.boundaries, schema, signal: controller.signal, sessionId: run.threadId, requestEpoch: epoch});
      journal.recordModelCall(run.threadId, {request: response.request || r.model.body?.(rendered.messages, schema) || {messages: rendered.messages, schema}, response, usage: response.usage, timings: response.timings, startedAt, ms: response.ms, dropped: rendered.dropped, aborted: controller.signal.aborted});
      checkOpen(run);
      if (epoch !== run.epoch) continue;
    } catch (error) {
      if (rendered && !response) journal.recordModelCall(run.threadId, {request: r.model.body?.(rendered.messages, schema) || {messages: rendered.messages, schema}, response: {...(error.response??{}),error: error.message}, startedAt, dropped: rendered.dropped, aborted: controller.signal.aborted});
      if (!run.closed && epoch !== run.epoch && controller.signal.aborted) continue;
      // A length-limited response is not a decision, even if its partial text
      // happens to be valid JSON. Keep the current phase/review unchanged and
      // let the model produce a shorter complete decision within the same cap.
      if (!run.closed && epoch === run.epoch && !controller.signal.aborted && error.code === 'INCOMPLETE' && error.response?.finishReason === 'length' && error.response?.done) {
        append(r,run,{kind:'error',code:'OUTPUT_LIMIT',message:'The previous response exceeded the output token limit. None of it was executed. Return a shorter complete decision; use smaller code/actions and omit unchanged Notes.'});
        continue;
      }
      const retryable = error.code === 'NETWORK' || error.code === 'HTTP' && [502, 503, 504].includes(error.status);
      if (!run.closed && epoch === run.epoch && !controller.signal.aborted && retryable && !journal.unresolved(run.threadId).length && (run.transportRetries || 0) < (settings.inferenceRetries ?? 2)) {
        run.transportRetries = (run.transportRetries || 0) + 1;
        if (r.model.ready && !await r.model.ready({signal: controller.signal})) throw error;
        checkOpen(run);
        if (epoch !== run.epoch) continue;
        await refreshObservation({reason: 'Inference connection failed; partial output was discarded and the current page recaptured', retry: run.transportRetries});
        continue;
      }
      throw error;
    } finally { if (run.inference === controller) run.inference = null; }
    let parsed;
    try { parsed = parseResponse(response.text, {...responseOptions,phase}); }
    catch (e) { if (!(e instanceof ResponseError)) throw e; append(r, run, {kind: 'response', text: response.text}); append(r, run, {kind: 'error', code: e.code, message: e.message}); continue; }
    // Responses remain in the immutable archive, not the replacement workspace.
    append(r, run, {kind: 'response', text: response.text});
    workspaceErrors=[];
    const edits=[...(parsed.memory!==undefined?[{op:'notes',text:parsed.memory}]:[]),...(parsed.evidence??[])];
    for(const edit of edits){const result=await r.workspaceOperation(run,edit);if(!result.success)workspaceErrors.push(result.detail);}
    checkOpen(run);
    if(epoch!==run.epoch)continue;
    // Workspace editing neither recaptures the browser nor changes review authority.
    if(parsed.decision==='edit')continue;
    if(['accept','discard','observe'].includes(parsed.decision)){
      const op=parsed.decision==='observe'?'review':parsed.decision;
      const outcome=await r.workspaceOperation(run,{op},workingDecision);
      await refreshObservation({decision:parsed.decision,success:outcome.success,detail:outcome.detail});
      continue;
    }
    if (parsed.decision==='propose') {

      if(snapshot.provenance?.origin==='working'){
        append(r,run,{kind:'error',code:'LIVE_VIEW_REQUIRED',message:'No live view is available for a new proposal. Request review or discard before submitting new actions.'});continue;
      }
      const mode = 'working';
      const interactions = parsed.actions;
      const submission = journal.openSubmission(run.threadId, {snapshotId: snapshot.id, mode, interactions});
      append(r,run,{kind:'proposal',submissionId:submission,intent:parsed.intent});
      const card = r.startCard(run, 'propose', {intent:parsed.intent,actions:parsed.actions});
      const lines = []; let stopReason = null, dispatchError = null;
      try {
        for (let i = 0; i < interactions.length; i++) {
          checkOpen(run);
          if (epoch !== run.epoch) { stopReason = 'New user instruction; remaining interactions not dispatched'; break; }
          if (run.interactions >= settings.caps.actions) throw cap('interactions', settings.caps.actions);
          journal.intend(run.threadId, submission, i);
          run.interactions++; r.updateUsage(run);
          const result = await executor.interact(run, snapshot, interactions[i]);
          checkOpen(run); // interrupted in-flight attempts intentionally stay unresolved
          const state = result.refused ? 'refused' : result.error ? 'failed' : result.dispatched ? 'dispatched' : 'refused';
          journal.settle(run.threadId, submission, i, {state, detail: JSON.stringify(result)});
          lines.push(`Interaction ${i}: ${JSON.stringify(result)}`);
          if (state !== 'dispatched') { stopReason = result.refused || result.error || 'Not dispatched'; break; }
        }
      } catch (e) { stopReason = e.message; dispatchError = e; }
      finally {
        journal.closeSubmission(run.threadId, submission, stopReason);
        append(r, run, {kind: 'results', lines: [...lines, ...(stopReason ? [stopReason] : [])]});
        if (!run.closed) await r.finishCard(run, card, {activity: [{type: 'json', value: journal.getSubmission(run.threadId, submission)}], success: !stopReason});
      }
      checkOpen(run);
      // Even a lost interaction reply may have changed the page. Capture it,
      // preserve the unresolved intent, then fail without replaying the action.
      if(dispatchError){
        // A timed-out worker may still be executing. Stop it before observing;
        // the final cleanup awaits this same promise before releasing ownership.
        run.cleanup ||= Promise.resolve().then(()=>r.host.stop(run,turnEnding('failed',dispatchError.message)));
        await run.cleanup;
        checkOpen(run);
      }
      try { await refreshObservation(); }
      catch(error) { throw dispatchError || error; }
      if(dispatchError)throw dispatchError;

    } else if (parsed.decision==='finish') {
      r.message(run, parsed.answer); return;
    }
  }
}
