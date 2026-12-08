import test, {beforeEach, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Journal} from './journal.mjs';

let dataRoot, db, j;

function open() {
  db = new DatabaseSync(path.join(dataRoot, 'chat.sqlite'));
  db.exec('PRAGMA journal_mode=WAL;');
  j = new Journal(db, {dataRoot});
  return j;
}

function reopen() {
  db.close();
  return open();
}

const snap = () => ({
  capturedAt: '2026-12-05T00:00:00.000Z',
  targetId: 'T1',
  url: 'http://127.0.0.1/page',
  title: 'Page',
  tree: '[1] button "Save"\n[2] link "Home"',
  meta: {viewport: {width: 1280, height: 800}},
  unstable: false,
  imageId: 'img-1',
  screenshot: {artifactId: 'a1', path: '/tmp/a1.png', width: 1280, height: 800},
  provenance: {origin: 'live', capturedAt: 1764892800000, sequence: 3, executionsBefore: ['A'], document: {targetId: 'T1', loaderId: 'L1'}},
});

const click = ref => ({type: 'click', ref});

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-journal-'));
  open();
});
afterEach(() => {
  db.close();
  fs.rmSync(dataRoot, {recursive: true, force: true});
});

test('snapshot ids increase per chat and round-trip', () => {
  const a = j.recordSnapshot('c1', snap()), b = j.recordSnapshot('c1', snap()), other = j.recordSnapshot('c2', snap());
  assert.deepEqual([a.id, b.id, other.id], [1, 2, 1]);
  assert.equal(j.getSnapshot('c1', 2).tree, snap().tree);
});

test('an intended interaction with no result is unresolved', () => {
  const s = j.openSubmission('c1', { snapshotId: 1, mode: 'direct', interactions: [click('5'), click('6')] });
  j.intend('c1', s, 0); j.settle('c1', s, 0, { state: 'dispatched', detail: '' }); j.intend('c1', s, 1);
  assert.deepEqual(j.unresolved('c1').map(u => u.index), [1]);
});

test('a settled interaction cannot be rewritten', () => {
  const s = j.openSubmission('c1', { snapshotId: 1, mode: 'direct', interactions: [click('5')] });
  j.intend('c1', s, 0); j.settle('c1', s, 0, { state: 'dispatched', detail: '' });
  assert.throws(() => j.settle('c1', s, 0, { state: 'refused', detail: '' }), /already settled/);
});

test('transcript preserves order across reopen', () => {
  j.append('c1', { kind: 'user', text: 'a' }); j.append('c1', { kind: 'response', text: 'b' });
  assert.deepEqual(reopen().transcript('c1').map(e => e.kind), ['user', 'response']);
});

test('model call request is stored on disk, not in the row', () => {
  const id = j.recordModelCall('c1', { request: { big: 'x'.repeat(5000) }, response: 'r', usage: {}, timings: null, aborted: false, startedAt: 't', ms: 1 });
  assert.ok(fs.existsSync(path.join(dataRoot, 'agent', 'c1', `model-call-${id}.json`)));
});

test('a full snapshot round-trips with parsed fields', () => {
  const a = j.recordSnapshot('c1', snap());
  assert.deepEqual(j.getSnapshot('c1', a.id), {id: 1, chatId: 'c1', ...snap()});
  assert.deepEqual(a, j.getSnapshot('c1', a.id));
  assert.equal(j.recordSnapshot('c1', {...snap(), screenshot: null, unstable: true}).screenshot, null);
  assert.equal(j.getSnapshot('c1', 2).unstable, true);
  assert.equal(j.getSnapshot('c1', 99), null);
});

test('an older snapshot table gains host provenance without losing rows', () => {
  db.close(); fs.rmSync(dataRoot, {recursive: true, force: true}); fs.mkdirSync(dataRoot);
  const old = new DatabaseSync(path.join(dataRoot, 'chat.sqlite'));
  old.exec(`CREATE TABLE agent_snapshots(chat_id TEXT NOT NULL, id INTEGER NOT NULL, captured_at TEXT, target_id TEXT, url TEXT, title TEXT, tree TEXT, meta TEXT,
    unstable INTEGER NOT NULL, image_id TEXT, screenshot TEXT, PRIMARY KEY(chat_id, id))`);
  old.prepare('INSERT INTO agent_snapshots(chat_id, id, tree, meta, unstable) VALUES (?, ?, ?, ?, ?)').run('c1', 1, 'old tree', '{"observationOrigin":"live"}', 0);
  old.close(); open();
  assert.equal(j.getSnapshot('c1', 1).tree, 'old tree'); assert.equal(j.getSnapshot('c1', 1).provenance, null);
  assert.deepEqual(j.recordSnapshot('c1', snap()).provenance, snap().provenance);
});

test('intend and settle enforce the state order', () => {
  const s = j.openSubmission('c1', { snapshotId: 1, mode: 'direct', interactions: [click('5'), click('6')] });
  assert.throws(() => j.settle('c1', s, 0, { state: 'dispatched', detail: '' }), /not intended/);
  j.intend('c1', s, 0);
  assert.throws(() => j.intend('c1', s, 0), /already intended/);
  assert.throws(() => j.settle('c1', s, 0, { state: 'intended', detail: '' }), /state/);
  assert.throws(() => j.intend('c1', s, 5), /no interaction/);
});

test('getSubmission reports interactions in order with their states', () => {
  const s = j.openSubmission('c1', { snapshotId: 3, mode: 'batch', interactions: [click('5'), click('6'), click('7')] });
  j.intend('c1', s, 0); j.settle('c1', s, 0, { state: 'failed', detail: 'boom' }); j.intend('c1', s, 1);
  j.closeSubmission('c1', s, 'failure');
  assert.deepEqual(j.getSubmission('c1', s), {
    id: s, snapshotId: 3, mode: 'batch', stopReason: 'failure',
    interactions: [
      {index: 0, interaction: click('5'), state: 'failed', detail: 'boom'},
      {index: 1, interaction: click('6'), state: 'intended', detail: null},
      {index: 2, interaction: click('7'), state: null, detail: null},
    ],
  });
  assert.deepEqual(j.unresolved('c1'), [{submissionId: s, index: 1, interaction: click('6')}]);
  assert.equal(j.getSubmission('c1', 99), null);
});

test('model call row keeps the path and metadata', () => {
  const id = j.recordModelCall('c1', { request: { messages: [] }, response: 'r', usage: {total: 3}, timings: {a: 1}, aborted: false, startedAt: 't', ms: 7, dropped: 2 });
  const file = path.join(dataRoot, 'agent', 'c1', `model-call-${id}.json`);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {messages: []});
  const row = db.prepare('SELECT * FROM agent_model_calls WHERE chat_id = ? AND id = ?').get('c1', id);
  assert.equal(row.request_path, file);
  assert.equal(row.dropped, 2);
  assert.ok(!Object.values(row).some(v => typeof v === 'string' && v.includes('messages')));
  assert.equal(j.recordModelCall('c1', { request: {}, response: null, usage: null, timings: null, aborted: true, startedAt: 't', ms: 0 }), id + 1);
});

test('closing a submission cannot rewrite its recorded outcome', () => {
  const id=j.openSubmission('c1',{snapshotId:1,mode:'direct',interactions:[]});
  j.closeSubmission('c1',id,'stopped');
  assert.throws(()=>j.closeSubmission('c1',id,'completed'),/no open submission/);
  assert.equal(j.getSubmission('c1',id).stopReason,'stopped');
});

test('workspace revisions survive restart without rewriting durable history', () => {
  const snapshot = j.recordSnapshot('c1', snap());
  j.append('c1', {kind: 'response', text: 'original work'});
  j.editWorkspace('c1', {op: 'notes'}, w => ({...w, notes: 'first note'}));
  j.editWorkspace('c1', {op: 'retrieve'}, w => ({...w, evidence: [{handle: 'e1', source: 'snapshot', snapshotId: snapshot.id}], nextEvidence: 2}));
  j.editWorkspace('c1', {op: 'notes'}, w => ({...w, notes: 'revised note', evidence: []}));
  reopen();
  assert.equal(j.workspace('c1').notes, 'revised note');
  assert.deepEqual(j.workspace('c1').evidence, []);
  assert.equal(j.workspace('c1').revision, 3);
  assert.equal(db.prepare('SELECT workspace FROM agent_workspace_revisions WHERE chat_id = ? AND revision = 1').get('c1').workspace.includes('first note'), true);
  assert.deepEqual(j.getSnapshot('c1', snapshot.id), snapshot);
  assert.deepEqual(j.transcript('c1'), [{kind: 'response', text: 'original work'}]);
  assert.equal(j.workspace('c2').revision, 0);
});

test('bounded search finds immutable snapshots and attempts only in the selected chat', () => {
  j.recordSnapshot('c1', {...snap(), tree: 'searchable historical value'});
  j.recordSnapshot('c2', {...snap(), tree: 'private searchable value'});
  const submission = j.openSubmission('c1', {snapshotId: 1, mode: 'direct', interactions: [{type: 'type', ref: '2', text: 'searchable'}]});
  assert.equal(j.search('c1', 'searchable', 1).length, 1);
  const results = j.search('c1', 'searchable', 8);
  assert.ok(results.some(r => r.kind === 'snapshot'));
  assert.ok(results.some(r => r.kind === 'submission' && r.id === submission));
  assert.equal(JSON.stringify(results).includes('private'), false);
});

test('observation binding persists with its immutable snapshot', () => {
  const binding = {targetId: 'T1', documents: [{id: 'f1', loaderId: 'l1'}], viewHash: 'hash'};
  const s = j.recordSnapshot('c1', {...snap(), binding});
  assert.deepEqual(reopen().getSnapshot('c1', s.id).binding, binding);
});
