// Where and when a view was captured comes only from the host's provenance
// stamp (result.provenance). Model code in the working copy can shape what the
// guest returns, so guest meta never supplies harness facts.
const harnessFields = new Set(['observationOrigin', 'executionEvidence', 'preparedSnapshotId', 'provenance']);
function snapshotFields(result, screenshot) {
  const {capturedAt, provenance, capture, ...value} = result.value;
  const meta = Object.fromEntries(Object.entries(value.meta ?? {}).filter(([key]) => !harnessFields.has(key)));
  return {...value, meta: {...meta, ...(capture?{capture}:{})}, screenshot, provenance: result.provenance ?? null,
    ...(result.provenance ? {capturedAt: new Date(result.provenance.capturedAt).toISOString()} : {})};
}

// The only bridge between the agent loop and the existing Browser Use worker.
export class Executor {
  constructor(host, store, journal, settings) { Object.assign(this, {host, store, journal, settings}); }
  async observe(run) {
    const result = await this.host.agent(run, {fn: 'observe', args: {tree_limit: this.settings.treeLimit}, timeout: 30});
    if (run.closed) throw Error('Stopped');
    if (result.error || !result.value) throw Error(result.error || 'Observation returned no value');
    const images = result.images || [];
    const image = images.filter(i => i.path).at(-1);
    const screenshot = image ? await this.store.register(run.threadId, run.workspace, image.path) : null;
    if (run.closed) throw Error('Stopped');
    let preparedSnapshotId;
    if(result.prepared){
      if(result.prepared.error||!result.prepared.value)throw Error('Working review observation failed');
      const file=result.prepared.images?.filter(i=>i.path).at(-1);
      const preparedImage=file?await this.store.register(run.threadId,run.workspace,file.path):null;
      if (!preparedImage || !screenshot || [result, result.prepared].some(view => typeof view.value.tree !== 'string')) throw Error('Review requires a screenshot and accessibility tree from each browser');
      preparedSnapshotId=this.journal.recordSnapshot(run.threadId,snapshotFields(result.prepared,preparedImage)).id;
    }
    const fields = snapshotFields(result, screenshot);
    return this.journal.recordSnapshot(run.threadId, {...fields, meta: {...fields.meta, ...(preparedSnapshotId ? {preparedSnapshotId} : {})}});
  }
  async interact(run, snapshot, interaction) {
    // A returned Python exception is a tool outcome, just like a failed click.
    // The request itself rejecting still means an unknown transport outcome.
    let result;
    if (interaction.type==='code') {
      result=await this.host.execute(run,{code:interaction.code,timeout:30}).then(r=>({value:{dispatched:true,error:r.error??null,detail:r.output??r.value??''}}));
    } else if (interaction.type==='inspect') {
      const {type,...request}=interaction;
      const r=await this.host.agent(run,{fn:'inspect',args:{request:{op:'inspect',...request}},timeout:30});
      if(!r.error&&!Array.isArray(r.value?.lines))throw Error('Inspection returned no lines');
      result={value:{dispatched:true,error:r.error??null,detail:r.value?.lines?.join('\n')??''}};
    } else result=await this.host.agent(run, {fn: 'interact', args: {interaction, capture: snapshot.meta?.capture}, timeout: 30});
    // A transport error is not a settled interaction. The caller keeps its intent unresolved.
    if (result.error || !result.value) throw Error(result.error || 'Interaction returned no result');
    const value = result.value;
    if (typeof value.dispatched !== 'boolean') throw Error('Interaction returned an invalid dispatch status');
    return value;
  }
}
