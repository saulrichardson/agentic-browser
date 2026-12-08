// One decision plus optional in-place workspace edits.
// responseSchema() is sent to the endpoint as a JSON Schema. It keeps to what
// llama.cpp's schema-to-grammar converter handles: type, properties, required,
// enum, const, items, maxItems, anyOf, pattern and additionalProperties: false.
// parseResponse() checks the same shapes by hand, since the endpoint may not
// have enforced the schema.

export const INTERACTION_TYPES = ['click', 'click_xy', 'move_xy', 'drag_xy', 'type_text', 'type', 'press', 'select', 'hover', 'drag', 'scroll', 'upload', 'navigate', 'tab', 'dialog', 'wait', 'script'];

export const LIMITS = {code: 20000, waitSeconds: 10};

// Field kinds. 'name' is a non-empty string; 'string' may be empty; 'list' is any array.
const name = {kind: 'name'};
const reference = {kind: 'reference'};
const referencePattern = '^(f[0-9]+:)?[0-9]+$';
const referenceRegex = new RegExp(referencePattern);
const string = {kind: 'string'};
const number = {kind: 'number'};
const integer = {kind: 'integer'};
const boolean = {kind: 'boolean'};
const names = {kind: 'names'};
const oneOf = values => ({kind: 'enum', values});

// For each interaction type: required fields, then optional fields.
const interactionFields = {
  click: [{ref: reference}, {}],
  click_xy: [{x: number, y: number}, {}],
  move_xy: [{x: number, y: number}, {}],
  drag_xy: [{x1: number, y1: number, x2: number, y2: number}, {}],
  type_text: [{text: string}, {}],
  type: [{ref: reference, text: string}, {enter: boolean}],
  press: [{key: name}, {ref: reference}],
  select: [{ref: reference, value: string}, {}],
  hover: [{ref: reference}, {}],
  drag: [{from: reference, to: reference}, {}],
  scroll: [{dy: number}, {dx: number, x: number, y: number}],
  upload: [{ref: reference, paths: names}, {}],
  navigate: [{url: name}, {}],
  tab: [{action: oneOf(['new', 'switch', 'close'])}, {url: name, id: name}],
  dialog: [{accept: boolean}, {text: string}],
  wait: [{}, {seconds: number, text: string}],
  script: [{code: name}, {}],
  code: [{code: name}, {}],
};
const inspectionFields = what => what === 'element'
  ? [{what: oneOf(['element']), ref: reference}, {}]
  : [{what: oneOf(['tabs', 'text'])}, {}];

// Each operation variant: the constant fields that pick it, required fields, optional fields.
const evidenceVariants = [
  {consts:{op:'retrieve',source:'snapshot'},required:{snapshot:integer},optional:{}},
  {consts:{op:'retrieve',source:'submission'},required:{submission:integer},optional:{}},
  {consts:{op:'retrieve',source:'search'},required:{query:name},optional:{limit:integer}},
  {consts:{op:'retrieve',source:'execution'},required:{attempt:name},optional:{step:integer}},
  {consts:{op:'drop'},required:{handles:names},optional:{}},
];
export function allowedInteractions(options={}) {
 const types=[...INTERACTION_TYPES,'code','inspect'];
 return options.allowedInteractions ? types.filter(t=>options.allowedInteractions.includes(t)) : types;
}

// Textual tool descriptions and output constraints serve different purposes.
// Generate the readable field contract from the same definitions as validation.
export function actionReference(options={}) {
 const short=field=>field.kind==='enum'?field.values.map(v=>JSON.stringify(v)).join('|'):field.kind==='reference'?'current-ref':field.kind==='names'?'string[]':['name','string'].includes(field.kind)?'string':field.kind;
 const lines=[];
 for(const type of allowedInteractions(options)){
  const variants=type==='inspect'?['element','text','tabs'].map(inspectionFields):[interactionFields[type]];
  for(const [required,optional]of variants){
   const fields=[...Object.entries(required).map(([k,v])=>`${k}: ${short(v)}`),...Object.entries(optional).map(([k,v])=>`${k}?: ${short(v)}`)];
   lines.push(`- ${type}: ${fields.join(', ')||'no fields'}`);
  }
 }
 return 'Available actions: each JSON object has "type" plus the fields below; ? marks optional fields. A current-ref is a string from the current LIVE tree.\n'+[...new Set(lines)].join('\n');
}

export class ResponseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ResponseError';
    this.code = code;
  }
}

const schemaError = message => new ResponseError('SCHEMA', message);

function fieldSchema(field) {
  switch (field.kind) {
    case 'reference': return {type: 'string', pattern: referencePattern};
    case 'name':
    case 'string': return {type: 'string'};
    case 'number': return {type: 'number'};
    case 'integer': return {type: 'integer'};
    case 'boolean': return {type: 'boolean'};
    case 'names':
    case 'strings': return {type: 'array', items: {type: 'string'}};
    case 'enum': return {type: 'string', enum: field.values};
  }
}

function objectSchema(consts, required, optional) {
  const properties = {};
  for (const [key, value] of Object.entries(consts)) properties[key] = {const: value};
  for (const [key, field] of Object.entries({...required, ...optional})) properties[key] = fieldSchema(field);
  return {type: 'object', properties, required: [...Object.keys(consts), ...Object.keys(required)], additionalProperties: false};
}

export function responseSchema(options={}) {
 const types=allowedInteractions(options), variants=[];
 for(const type of types){
  if(type==='inspect'){for(const what of ['element','text','tabs'])variants.push(objectSchema({type},...inspectionFields(what)));}
  else variants.push(objectSchema({type},...interactionFields[type]));
 }
 const common={memory:{type:'string'}};
 common.evidence={type:'array',maxItems:12,items:{anyOf:evidenceVariants.map(v=>objectSchema(v.consts,v.required,v.optional))}};
 const decisions={
  propose:{intent:{type:'string'},actions:{type:'array',minItems:1,items:{anyOf:variants}}},
  accept:{},discard:{},observe:{},edit:{},finish:{answer:{type:'string'}},
 };
 const phase=options.phase;
 return {anyOf:Object.entries(decisions).filter(([d])=>phase==='live'?['propose','edit','finish'].includes(d):phase==='review'?['accept','discard','edit'].includes(d):phase==='unavailable'?['observe','discard','edit'].includes(d):true).map(([decision,fields])=>({type:'object',properties:{decision:{const:decision},...fields,...common},required:['decision',...Object.keys(fields)],additionalProperties:false}))};
}

const quoted = keys => keys.map(k => `"${k}"`);
const listed = keys => {
  const q = quoted(keys);
  return q.length <= 1 ? q.join('') : `${q.slice(0, -1).join(', ')} and ${q.at(-1)}`;
};
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function describe(field) {
  switch (field.kind) {
    case 'reference': return 'an observed reference string such as "34" or "f1:7"';
    case 'name': return 'a non-empty string';
    case 'string': return 'a string';
    case 'number': return 'a number';
    case 'integer': return 'an integer';
    case 'boolean': return 'true or false';
    case 'names': return 'a non-empty list of non-empty strings';
    case 'strings': return 'a list of non-empty strings';
    case 'list': return 'a list';
    case 'enum': return `one of ${quoted(field.values).join(', ')}`;
  }
}

function fits(field, value) {
  switch (field.kind) {
    case 'reference': return typeof value === 'string' && referenceRegex.exec(value)?.[0] === value;
    case 'name': return typeof value === 'string' && value.length > 0;
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'names': return Array.isArray(value) && value.length > 0 && value.every(v => typeof v === 'string' && v.length > 0);
    case 'strings': return Array.isArray(value) && value.every(v => typeof v === 'string' && v.length > 0);
    case 'list': return Array.isArray(value);
    case 'enum': return field.values.includes(value);
  }
}

// Checks an object against required and optional fields. `what` names the shape in messages.
function checkFields(where, what, value, required, optional, consts = {}) {
  const missing = Object.keys(required).filter(k => value[k] === undefined);
  if (missing.length) throw schemaError(`${where}: ${what} needs ${listed(Object.keys(required))}`);
  const fields = {...required, ...optional};
  const unknown = Object.keys(value).filter(k => !(k in fields) && !(k in consts));
  if (unknown.length) {
    const allowed = [...Object.keys(consts), ...Object.keys(fields)];
    throw schemaError(`${where}: ${what} does not take ${listed(unknown)}; it takes ${listed(allowed)}`);
  }
  for (const [key, field] of Object.entries(fields)) {
    if (value[key] !== undefined && !fits(field, value[key])) throw schemaError(`${where}: "${key}" must be ${describe(field)}`);
  }
}

function checkInteraction(item, i, options) {
  const where = `interactions[${i}]`;
  if (!isObject(item)) throw schemaError(`${where} must be an object with a "type"`);
  if (!allowedInteractions(options).includes(item.type)) {
    throw schemaError(`${where}: "type" must be one of ${quoted(allowedInteractions(options)).join(', ')}`);
  }
  const [required, optional] = item.type === 'inspect' ? inspectionFields(item.what) : interactionFields[item.type];
  checkFields(where, `"${item.type}"`, item, required, optional, {type: true});
  if (item.type === 'wait' && item.seconds !== undefined && !(item.seconds > 0 && item.seconds <= LIMITS.waitSeconds)) {
    throw schemaError(`${where}: "seconds" must be more than 0 and at most ${LIMITS.waitSeconds}`);
  }
  if (['script','code'].includes(item.type) && item.code.length > LIMITS.code) {
    throw schemaError(`${where}: "code" is ${item.code.length} characters; the limit is ${LIMITS.code}`);
  }
  return item;
}

function checkEvidence(item,i){
 const where=`evidence[${i}]`;
 if(!isObject(item))throw schemaError(where+' must be an object');
 const v=evidenceVariants.find(v=>Object.entries(v.consts).every(([k,x])=>item[k]===x));
 if(!v)throw schemaError(where+': unsupported evidence edit');
 checkFields(where,'evidence edit',item,v.required,v.optional,v.consts);
 for(const key of ['snapshot','submission','limit'])if(item[key]!==undefined&&item[key]<1)throw schemaError(where+': '+key+' must be positive');
 if(item.step!==undefined&&item.step<0)throw schemaError(where+': step must be nonnegative');
 if(item.limit>20)throw schemaError(where+': limit must not exceed 20');
}
export function parseResponse(text,options={}){
 let value;try{value=JSON.parse(text)}catch(e){throw new ResponseError('INVALID_JSON','Return one JSON decision: '+e.message)}
 if(!isObject(value))throw schemaError('Return one JSON decision object');
 const kinds={propose:{intent:name,actions:{kind:'list'}},accept:{},discard:{},observe:{},edit:{},finish:{answer:string}};
 if(!Object.hasOwn(kinds,value.decision))throw schemaError('Choose propose, accept, discard, observe, edit, or finish');
 const optional={memory:string,evidence:{kind:'list'}};
 checkFields('response','decision',value,{decision:name,...kinds[value.decision]},optional);
 if(value.memory?.length>(options.notesMaxCharacters??16000))throw schemaError('Memory exceeds character budget');
 if(value.evidence){if(value.evidence.length>12)throw schemaError('At most 12 evidence edits');value.evidence.forEach(checkEvidence);}
 if(options.phase==='live'&&!['propose','edit','finish'].includes(value.decision))throw schemaError('The current live view is already supplied. Propose browser actions, edit the workspace, or finish; observation is automatic.');
 if(['review','unavailable'].includes(options.phase)&&value.decision==='finish')throw new ResponseError('PENDING_BATCH','Accept or discard the draft before finishing');
 if(options.phase==='review'&&!['accept','discard','edit'].includes(value.decision))throw schemaError('A rehearsal is pending. Accept it to execute live, discard it before proposing different actions, or edit the workspace without changing the pending review.');
 if(options.phase==='unavailable'&&!['observe','discard','edit'].includes(value.decision))throw schemaError('Paired review unavailable; observe again, discard, or edit the workspace');
 if(value.decision==='edit'&&value.memory===undefined&&!value.evidence?.length)throw schemaError('A workspace edit must change Notes or retrieve/drop Evidence');
 if(value.decision==='propose'){
  if(!value.actions.length)throw schemaError('Propose at least one action');
    value.actions.forEach((item,i)=>checkInteraction(item,i,options));
 }
 return value;
}
