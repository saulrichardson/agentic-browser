const stepsOf = receipt => (receipt?.replay ?? receipt?.result)?.steps ?? [];
export function executionSummary(receipt) {
  return {attempt:receipt.attempt, outcome:receipt.outcome, issued:receipt.issued, total:receipt.total};
}
// The live receipt as the model sees it: only what the live browser did, step
// by step, with a bounded preview of each live reply. The copy's results and
// the accepted calls are shown apart from it.
const ranges = indices => indices.reduce((out, i) => {
  const last = out.at(-1);
  if (last && last[1] === i - 1) last[1] = i; else out.push([i, i]);
  return out;
}, []).map(([a, b]) => a === b ? String(a) : `${a}-${b}`).join(', ');
export function liveReceipt(r) {
  const steps = stepsOf(r);
  return {attempt: r.attempt, outcome: r.outcome, ...(r.liveReplay ? {liveReplay: r.liveReplay} : {}),
    ...(Number.isInteger(r.total) ? {issued: `${r.issued} of ${r.total}`} : {}),
    ...(r.uncertainSteps?.length ? {uncertainSteps: r.uncertainSteps} : {}),
    ...(r.neverIssuedSteps?.length ? {neverIssuedSteps: ranges(r.neverIssuedSteps)} : {}),
    ...Object.fromEntries(['refused', 'error', 'persistenceError', 'summary', 'warning'].filter(k => r[k]).map(k => [k, r[k]])),
    ...(r.recovered ? {recovered: true} : {}),
    steps: steps.map(s => ({index: s.index, method: s.method, ...(Number.isInteger(s.call) ? {call: s.call} : {}), delivery: s.delivery ?? s.state,
      ...(s.error ? {error: s.error} : {}), ...(s.afterLoss ? {afterLoss: true} : {}),
      ...(s.reply !== undefined ? {reply: s.reply} : {})}))};
}
