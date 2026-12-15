// The meetings on this Mac, as the sync engine sees them: reads and writes the
// local database and the meeting folders. Nothing here talks to the network.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { updateArtifactsFile } from '../ai/artifactStore.js';
import { artifactsHash, isSyncableName } from './engine.js';

const text = (value, max) => String(value ?? '').trim().slice(0, max) || null;
const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

function folderOf(row) {
  const file = row.audio_file_path || row.transcript_path || row.artifacts_path || row.video_file_path;
  return file ? path.dirname(file) : null;
}

function metaOf(row) {
  return {
    title: String(row.title ?? '').trim().slice(0, 300),
    startedAt: iso(row.start_time_ms) ?? new Date(row.date).toISOString(),
    endedAt: iso(row.end_time_ms),
    client: text(row.client_name, 200),
    project: text(row.project_name, 200),
    agenda: text(row.agenda, 10_000),
    source: text(row.source, 20),
    recordingMode: text(row.recording_mode, 20),
    captureMode: text(row.capture_mode, 20),
    ownerName: text(row.owner_name, 120),
  };
}

/**
 * @param {object} deps
 * @param {() => import('better-sqlite3').Database} deps.getDB
 * @param {() => string} deps.recordingsDir
 * @param {(dbId:number) => boolean} deps.isLive  being recorded right now
 * @param {(name:string) => {id:number}} deps.saveClient
 * @param {(dbId:number, extraction:object) => void} deps.syncItems  decisions and tasks, from the minutes
 * @param {(dbId:number|null) => void} deps.onChanged  a meeting appeared or changed because of sync
 */
export function createLibrary({ getDB, recordingsDir, isLive, saveClient, syncItems, onChanged }) {
  const SELECT = `SELECT m.*, c.name AS client_name, p.name AS project_name FROM Meetings m
    LEFT JOIN Clients c ON c.id = m.client_id LEFT JOIN Projects p ON p.id = m.project_id`;
  const finished = (row) => ['done', 'error'].includes(row.processing_state ?? 'done') && !isLive(row.id);

  const clientId = (name) => (name ? Number((getDB().prepare('SELECT id FROM Clients WHERE name = ? COLLATE NOCASE').get(name) ?? saveClient({ name })).id) : null);
  const projectId = (name, client) => {
    if (!name) return null;
    const found = getDB().prepare('SELECT id FROM Projects WHERE name = ? COLLATE NOCASE ORDER BY (client_id IS ?) DESC LIMIT 1').get(name, client);
    return Number(found?.id ?? getDB().prepare("INSERT INTO Projects (name, client_id, notes, created_at) VALUES (?, ?, '', ?)").run(name, client, new Date().toISOString()).lastInsertRowid);
  };

  async function readExtraction(file) {
    try { return JSON.parse(await fsp.readFile(file, 'utf8')).extraction ?? null; } catch { return null; }
  }
  // The minutes are the truth; the rows made from them are refreshed, and a file that does not fit changes nothing.
  async function refreshItems(dbId, file) {
    const extraction = await readExtraction(file);
    if (!Array.isArray(extraction?.decisions) || !Array.isArray(extraction?.action_items)) return;
    try { syncItems(dbId, extraction); } catch (error) { console.warn('[Sync] Could not refresh decisions and tasks:', error.message); }
  }

  return {
    list() {
      const db = getDB();
      for (const row of db.prepare('SELECT id FROM Meetings WHERE sync_uid IS NULL').all()) {
        db.prepare('UPDATE Meetings SET sync_uid = ? WHERE id = ?').run(crypto.randomUUID(), row.id);
      }
      return db.prepare(`${SELECT} ORDER BY m.date DESC`).all().map((row) => {
        let base = null;
        try { base = row.sync_base ? JSON.parse(row.sync_base) : null; } catch { /* agreed state unknown: compared afresh */ }
        return { dbId: row.id, uid: row.sync_uid, folder: folderOf(row), ready: finished(row), choice: row.sync_choice ?? null, base, meta: metaOf(row) };
      });
    },
    isReady(dbId) {
      const row = getDB().prepare('SELECT id, processing_state FROM Meetings WHERE id = ?').get(dbId);
      return Boolean(row) && finished(row);
    },
    choiceOf: (dbId) => getDB().prepare('SELECT sync_choice FROM Meetings WHERE id = ?').get(dbId)?.sync_choice ?? null,
    setChoice(dbId, choice) { getDB().prepare('UPDATE Meetings SET sync_choice = ? WHERE id = ?').run(choice, dbId); },
    setBase(dbId, base) { getDB().prepare('UPDATE Meetings SET sync_base = ? WHERE id = ?').run(base ? JSON.stringify(base) : null, dbId); },
    isForgotten: (uid) => Boolean(getDB().prepare('SELECT 1 FROM SyncForgotten WHERE uid = ?').get(uid)),
    /** Deleted on this Mac: it is not fetched again. */
    forget(uid) { if (uid) getDB().prepare('INSERT OR IGNORE INTO SyncForgotten (uid, at) VALUES (?, ?)').run(uid, new Date().toISOString()); },
    /** Connected as someone else: what was agreed with the last account means nothing to this one. */
    startAfresh() {
      getDB().prepare("UPDATE Meetings SET sync_base = NULL, sync_choice = CASE WHEN sync_choice = 'local' THEN 'local' END").run();
      getDB().prepare('DELETE FROM SyncForgotten').run();
    },

    applyMeta(dbId, meta) {
      const client = clientId(meta.client);
      getDB().prepare('UPDATE Meetings SET title = ?, client_id = ?, project_id = ?, agenda = ?, owner_name = ? WHERE id = ?')
        .run(meta.title || 'Untitled Meeting', client, projectId(meta.project, client), meta.agenda, meta.ownerName, dbId);
      getDB().prepare('UPDATE MeetingItems SET client_id = ? WHERE meeting_id = ?').run(client, dbId);
    },
    changed: (dbId) => onChanged(dbId),

    /** Puts another Mac's minutes in place, through the app's own write queue, unless they were edited just now. */
    async writeArtifacts(m, incoming, expectedHash) {
      const row = getDB().prepare('SELECT start_time_ms, transcript_path, artifacts_path FROM Meetings WHERE id = ?').get(m.dbId);
      const file = row.artifacts_path || path.join(m.folder, 'artifacts.json');
      const full = { meetingId: row.start_time_ms, dbId: m.dbId, transcriptPath: row.transcript_path, artifactsPath: file, ...incoming };
      if (!row.artifacts_path) getDB().prepare('UPDATE Meetings SET artifacts_path = ? WHERE id = ?').run(file, m.dbId);
      if (!fs.existsSync(file)) await fsp.writeFile(file, JSON.stringify(full, null, 2), 'utf8');
      else await updateArtifactsFile(file, (current) => {
        if (expectedHash && artifactsHash(current) !== expectedHash) throw Object.assign(new Error('This meeting was changed just now.'), { code: 'CHANGED_HERE' });
        return full;
      });
      await refreshItems(m.dbId, file);
    },
    /** After files came in: a recording that was missing here can be played again. */
    filesReplaced(dbId, folder, names) {
      const audio = names.find((name) => /\.(mp3|m4a)$/i.test(name));
      if (audio) getDB().prepare('UPDATE Meetings SET audio_file_path = ? WHERE id = ?').run(path.join(folder, audio), dbId);
    },

    stagingFolder: (uid) => path.join(recordingsDir(), '.sync-incoming', uid),
    async importMeeting({ uid, meta, staging, files, base }) {
      const db = getDB();
      if (db.prepare('SELECT 1 FROM Meetings WHERE sync_uid = ?').get(uid)) return;
      if (!files.every(isSyncableName)) throw new Error('Vantage sent a file this app does not accept.');
      const started = new Date(meta.startedAt);
      const stamp = new Date(started.getTime() - started.getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace(/[T:]/g, '-');
      const name = `${stamp}-${String(meta.title || 'Meeting').replace(/[^a-zA-Z0-9-_ ]/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || 'Meeting'}`;
      let folder = path.join(recordingsDir(), name);
      for (let n = 2; fs.existsSync(folder); n += 1) folder = path.join(recordingsDir(), `${name}-${n}`);
      await fsp.rename(staging, folder);
      try {
        const audio = files.find((f) => /\.(mp3|m4a)$/i.test(f));
        const transcriptPath = path.join(folder, 'transcript.json');
        const artifactsPath = path.join(folder, 'artifacts.json');
        const client = clientId(meta.client);
        const dbId = Number(db.prepare(`INSERT INTO Meetings (title, date, start_time_ms, end_time_ms, video_file_path, audio_file_path, transcript_path, artifacts_path, client_id, project_id, agenda, source,
            processing_state, recording_mode, owner_name, capture_mode, sync_uid, sync_choice, sync_base) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?, 'sync', ?)`)
          .run(meta.title || 'Untitled Meeting', started.toISOString(), started.getTime(), meta.endedAt ? new Date(meta.endedAt).getTime() : null, audio ? path.join(folder, audio) : null, transcriptPath, artifactsPath,
            client, projectId(meta.project, client), meta.agenda ?? null, meta.source || 'live', meta.recordingMode || 'notes', meta.ownerName ?? null, meta.captureMode ?? null, uid, JSON.stringify(base)).lastInsertRowid);
        if (files.includes('artifacts.json')) {
          const incoming = JSON.parse(await fsp.readFile(artifactsPath, 'utf8'));
          await fsp.writeFile(artifactsPath, JSON.stringify({ meetingId: started.getTime(), dbId, transcriptPath, artifactsPath, ...incoming }, null, 2), 'utf8');
          await refreshItems(dbId, artifactsPath);
        }
        onChanged(dbId);
      } catch (error) {
        // nothing half there: the files go back to where they were collected, and the next pass tries again
        db.prepare('DELETE FROM Meetings WHERE sync_uid = ?').run(uid);
        await fsp.rename(folder, staging).catch(() => {});
        throw error;
      }
    },
  };
}
