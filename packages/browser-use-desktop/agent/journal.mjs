import fs from 'node:fs';
import path from 'node:path';

// The agent's execution record, kept apart from what the model sees.
// Every id is an integer assigned per chat. Snapshots, recorded intents and
// transcript entries are only ever inserted; nothing here updates or deletes them.

const settledStates = ['dispatched', 'refused', 'failed'];

const schema = `
CREATE TABLE IF NOT EXISTS agent_snapshots(
  chat_id TEXT NOT NULL, id INTEGER NOT NULL,
  captured_at TEXT, target_id TEXT, url TEXT, title TEXT, tree TEXT, meta TEXT,
  unstable INTEGER NOT NULL, image_id TEXT, screenshot TEXT, provenance TEXT,
  PRIMARY KEY(chat_id, id));
CREATE TABLE IF NOT EXISTS agent_submissions(
  chat_id TEXT NOT NULL, id INTEGER NOT NULL,
  snapshot_id INTEGER, mode TEXT NOT NULL, stop_reason TEXT,
  opened_at TEXT NOT NULL, closed_at TEXT,
  PRIMARY KEY(chat_id, id));
CREATE TABLE IF NOT EXISTS agent_interactions(
  chat_id TEXT NOT NULL, submission_id INTEGER NOT NULL, idx INTEGER NOT NULL,
  interaction TEXT NOT NULL, state TEXT, detail TEXT,
  intended_at TEXT, settled_at TEXT,
  PRIMARY KEY(chat_id, submission_id, idx));
CREATE TABLE IF NOT EXISTS agent_model_calls(
  chat_id TEXT NOT NULL, id INTEGER NOT NULL,
  request_path TEXT NOT NULL, response TEXT, usage TEXT, timings TEXT,
  aborted INTEGER NOT NULL, started_at TEXT, ms REAL, dropped INTEGER,
  PRIMARY KEY(chat_id, id));
CREATE TABLE IF NOT EXISTS agent_transcript(
  chat_id TEXT NOT NULL, seq INTEGER NOT NULL,
  entry TEXT NOT NULL, recorded_at TEXT NOT NULL,
  PRIMARY KEY(chat_id, seq));
CREATE TABLE IF NOT EXISTS agent_workspace_revisions(
  chat_id TEXT NOT NULL, revision INTEGER NOT NULL,
  operation TEXT NOT NULL, workspace TEXT NOT NULL, recorded_at TEXT NOT NULL,
  PRIMARY KEY(chat_id, revision));
`;

const toJson = value => JSON.stringify(value ?? null);
const fromJson = text => (text == null ? null : JSON.parse(text));
const now = () => new Date().toISOString();

export class Journal {
  constructor(db, {dataRoot}) {
    this.db = db;
    this.dataRoot = dataRoot;
    db.exec(schema);
    // A snapshot's provenance is the host's stamp of where and when it was
    // captured, kept apart from the guest's meta. Older databases gain it here.
    if (!db.prepare('PRAGMA table_info(agent_snapshots)').all().some(c => c.name === 'provenance')) db.exec('ALTER TABLE agent_snapshots ADD COLUMN provenance TEXT');
  }

  #nextId(table, column, chatId) {
    return this.db.prepare(`SELECT COALESCE(MAX(${column}), 0) + 1 AS next FROM ${table} WHERE chat_id = ?`).get(chatId).next;
  }

  #transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  recordSnapshot(chatId, fields) {
    const id = this.#transaction(() => {
      const id = this.#nextId('agent_snapshots', 'id', chatId);
      this.db.prepare(`INSERT INTO agent_snapshots(chat_id, id, captured_at, target_id, url, title, tree, meta, unstable, image_id, screenshot, provenance)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        chatId, id, fields.capturedAt ?? now(), fields.targetId ?? null, fields.url ?? null, fields.title ?? null,
        fields.tree ?? null, toJson(fields.binding ? {...fields.meta, binding: fields.binding} : fields.meta), fields.unstable ? 1 : 0, fields.imageId ?? null, toJson(fields.screenshot), toJson(fields.provenance));
      return id;
    });
    return this.getSnapshot(chatId, id);
  }

  getSnapshot(chatId, id) {
    const row = this.db.prepare('SELECT * FROM agent_snapshots WHERE chat_id = ? AND id = ?').get(chatId, id);
    if (!row) return null;
    const meta = fromJson(row.meta);
    return {
      id: row.id, chatId: row.chat_id, capturedAt: row.captured_at, targetId: row.target_id, url: row.url,
      title: row.title, tree: row.tree, meta, ...(meta?.binding ? {binding: meta.binding} : {}), unstable: row.unstable === 1,
      imageId: row.image_id, screenshot: fromJson(row.screenshot), provenance: fromJson(row.provenance),
    };
  }

  openSubmission(chatId, {snapshotId, mode, interactions}) {
    return this.#transaction(() => {
      const id = this.#nextId('agent_submissions', 'id', chatId);
      this.db.prepare('INSERT INTO agent_submissions(chat_id, id, snapshot_id, mode, opened_at) VALUES (?, ?, ?, ?, ?)')
        .run(chatId, id, snapshotId ?? null, mode, now());
      const insert = this.db.prepare('INSERT INTO agent_interactions(chat_id, submission_id, idx, interaction) VALUES (?, ?, ?, ?)');
      interactions.forEach((interaction, index) => insert.run(chatId, id, index, toJson(interaction)));
      return id;
    });
  }

  #interactionState(chatId, submissionId, index) {
    const row = this.db.prepare('SELECT state FROM agent_interactions WHERE chat_id = ? AND submission_id = ? AND idx = ?')
      .get(chatId, submissionId, index);
    if (!row) throw Error(`Journal: no interaction ${index} in submission ${submissionId} of chat ${chatId}`);
    return row.state;
  }

  // Recorded before the interaction is dispatched, so a crash leaves it unresolved.
  intend(chatId, submissionId, index) {
    this.#transaction(() => {
      const state = this.#interactionState(chatId, submissionId, index);
      if (state !== null) throw Error(`Journal: interaction ${index} of submission ${submissionId} is already intended (${state})`);
      this.db.prepare(`UPDATE agent_interactions SET state = 'intended', intended_at = ?
        WHERE chat_id = ? AND submission_id = ? AND idx = ? AND state IS NULL`).run(now(), chatId, submissionId, index);
    });
  }

  settle(chatId, submissionId, index, {state, detail}) {
    if (!settledStates.includes(state)) {
      throw Error(`Journal: settle state must be one of ${settledStates.join(', ')}, got ${JSON.stringify(state)}`);
    }
    this.#transaction(() => {
      const current = this.#interactionState(chatId, submissionId, index);
      if (current === null) throw Error(`Journal: interaction ${index} of submission ${submissionId} was not intended`);
      if (current !== 'intended') throw Error(`Journal: interaction ${index} of submission ${submissionId} is already settled (${current})`);
      this.db.prepare(`UPDATE agent_interactions SET state = ?, detail = ?, settled_at = ?
        WHERE chat_id = ? AND submission_id = ? AND idx = ? AND state = 'intended'`)
        .run(state, detail ?? null, now(), chatId, submissionId, index);
    });
  }

  closeSubmission(chatId, submissionId, stopReason) {
    const {changes} = this.db.prepare('UPDATE agent_submissions SET stop_reason = ?, closed_at = ? WHERE chat_id = ? AND id = ? AND closed_at IS NULL')
      .run(stopReason, now(), chatId, submissionId);
    if (changes !== 1) throw Error(`Journal: no open submission ${submissionId} in chat ${chatId}`);
  }

  getSubmission(chatId, submissionId) {
    const row = this.db.prepare('SELECT * FROM agent_submissions WHERE chat_id = ? AND id = ?').get(chatId, submissionId);
    if (!row) return null;
    const interactions = this.db.prepare('SELECT idx, interaction, state, detail FROM agent_interactions WHERE chat_id = ? AND submission_id = ? ORDER BY idx')
      .all(chatId, submissionId)
      .map(r => ({index: r.idx, interaction: fromJson(r.interaction), state: r.state, detail: r.detail}));
    return {id: row.id, snapshotId: row.snapshot_id, mode: row.mode, stopReason: row.stop_reason, interactions};
  }

  unresolved(chatId) {
    return this.db.prepare(`SELECT submission_id, idx, interaction FROM agent_interactions
      WHERE chat_id = ? AND state = 'intended' ORDER BY submission_id, idx`).all(chatId)
      .map(r => ({submissionId: r.submission_id, index: r.idx, interaction: fromJson(r.interaction)}));
  }

  latestSubmission(chatId) {
    const row = this.db.prepare('SELECT id FROM agent_submissions WHERE chat_id = ? ORDER BY id DESC LIMIT 1').get(chatId);
    return row ? this.getSubmission(chatId, row.id) : null;
  }

  recordModelCall(chatId, {request, response, usage, timings, aborted, startedAt, ms, dropped}) {
    return this.#transaction(() => {
      const id = this.#nextId('agent_model_calls', 'id', chatId);
      const dir = path.join(this.dataRoot, 'agent', chatId);
      const requestPath = path.join(dir, `model-call-${id}.json`);
      fs.mkdirSync(dir, {recursive: true});
      fs.writeFileSync(requestPath, JSON.stringify(request));
      this.db.prepare(`INSERT INTO agent_model_calls(chat_id, id, request_path, response, usage, timings, aborted, started_at, ms, dropped)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        chatId, id, requestPath, toJson(response), toJson(usage), toJson(timings), aborted ? 1 : 0,
        startedAt ?? null, ms ?? null, dropped ?? null);
      return id;
    });
  }

  append(chatId, entry) {
    return this.#transaction(() => {
      const seq = this.#nextId('agent_transcript', 'seq', chatId);
      this.db.prepare('INSERT INTO agent_transcript(chat_id, seq, entry, recorded_at) VALUES (?, ?, ?, ?)')
        .run(chatId, seq, toJson(entry), now());
      return seq;
    });
  }

  transcript(chatId, {withSequence = false} = {}) {
    return this.db.prepare('SELECT seq, entry FROM agent_transcript WHERE chat_id = ? ORDER BY seq').all(chatId)
      .map(r => withSequence ? {...fromJson(r.entry), seq: r.seq} : fromJson(r.entry));
  }

  workspace(chatId) {
    const row = this.db.prepare('SELECT revision, workspace FROM agent_workspace_revisions WHERE chat_id = ? ORDER BY revision DESC LIMIT 1').get(chatId);
    return row ? {...fromJson(row.workspace), revision: row.revision}
      : {revision: 0, notes: '', evidence: [], nextEvidence: 1};
  }

  // Append-only revisions: editing the model's current workspace never rewrites
  // observations, actions, transcript entries, or earlier note revisions.
  editWorkspace(chatId, operation, change) {
    return this.#transaction(() => {
      const previous = this.workspace(chatId);
      const workspace = change(structuredClone(previous));
      workspace.revision = previous.revision + 1;
      this.db.prepare('INSERT INTO agent_workspace_revisions(chat_id, revision, operation, workspace, recorded_at) VALUES (?, ?, ?, ?, ?)')
        .run(chatId, workspace.revision, toJson(operation), toJson(workspace), now());
      return workspace;
    });
  }

  // Search returns bounded historical excerpts and stable identifiers. Full
  // snapshots/submissions can then be retrieved explicitly, including images.
  search(chatId, query, limit = 8) {
    const needle = query.toLocaleLowerCase();
    const excerpt = text => {
      const at = text.toLocaleLowerCase().indexOf(needle);
      return at < 0 ? null : text.slice(Math.max(0, at - 160), at + needle.length + 800);
    };
    const matches = [];
    const add = (kind, id, text) => { const found = excerpt(text); if (found !== null) matches.push({kind, id, excerpt: found}); };
    for (const row of this.db.prepare('SELECT id, url, title, tree FROM agent_snapshots WHERE chat_id = ? ORDER BY id DESC').iterate(chatId)) {
      add('snapshot', row.id, [row.url, row.title, row.tree].join('\n'));
      if (matches.length >= limit) return matches;
    }
    for (const row of this.db.prepare('SELECT id FROM agent_submissions WHERE chat_id = ? ORDER BY id DESC').iterate(chatId)) {
      add('submission', row.id, JSON.stringify(this.getSubmission(chatId, row.id)));
      if (matches.length >= limit) return matches;
    }
    for (const row of this.db.prepare('SELECT seq, entry FROM agent_transcript WHERE chat_id = ? ORDER BY seq DESC').iterate(chatId)) {
      add('transcript', row.seq, row.entry);
      if (matches.length >= limit) return matches;
    }
    return matches;
  }
}
