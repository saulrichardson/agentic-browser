import fs from 'node:fs';
import path from 'node:path';
const profile=JSON.parse(fs.readFileSync(new URL('../working/profile.json',import.meta.url),'utf8'));

export function defaultSettings(dataRoot) {
  return {
    endpoint:'http://127.0.0.1:18400/v1/chat/completions',
    model:'Qwen4-mm-mixed-2GiB',
    apiKeyFile:path.join(dataRoot,'model-api-key'),
    notesMaxCharacters:16000,
    evidenceMaxItems:12,
    evidenceMaxCharacters:48000,
    inferenceRetries:2,
    contextAllocation:32768,
    ...structuredClone(profile),
  };
}

// One explicit configuration path: endpoint settings and the canonical profile.
export function resolveSettings(dataRoot, supplied={}) {
  const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
  if(!object(supplied)||(supplied.caps!==undefined&&!object(supplied.caps)))throw Error('Settings and caps must be objects');
  const defaults=defaultSettings(dataRoot);
  const s={...defaults,...supplied,caps:{...defaults.caps,...supplied.caps}};
  for (const key of ['contextAllocation', 'maxOutputTokens', 'treeLimit', 'notesMaxCharacters', 'evidenceMaxItems', 'evidenceMaxCharacters']) {
    if (!Number.isSafeInteger(s[key]) || s[key] <= 0) throw Error(`Invalid agent setting ${key}: expected a positive integer`);
  }
  if (!Number.isSafeInteger(s.inferenceRetries) || s.inferenceRetries < 0 || s.inferenceRetries > 5) throw Error('Invalid inferenceRetries: expected an integer from 0 to 5');
  for (const key of ['actions', 'inferences']) {
    if (!Number.isSafeInteger(s.caps[key]) || s.caps[key] <= 0) throw Error(`Invalid agent cap ${key}: expected a positive integer`);
  }
  if (!Number.isFinite(s.caps.wallSeconds) || s.caps.wallSeconds <= 0) throw Error('Invalid agent cap wallSeconds: expected positive seconds');
  if (s.maxOutputTokens >= s.contextAllocation) throw Error('maxOutputTokens must be smaller than contextAllocation');
  if (s.reasoningBudget !== undefined && (!Number.isSafeInteger(s.reasoningBudget) || s.reasoningBudget < 0 || s.reasoningBudget >= s.maxOutputTokens)) throw Error('reasoningBudget must be a nonnegative integer smaller than maxOutputTokens');
  const endpoint = new URL(s.endpoint);
  if (!['http:', 'https:'].includes(endpoint.protocol) || !endpoint.pathname.endsWith('/v1/chat/completions')) throw Error('endpoint must be an HTTP(S) chat completions URL');
  if (typeof s.model !== 'string' || !s.model.trim()) throw Error('model must be a non-empty string');
  return s;
}
