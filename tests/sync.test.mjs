// Sync between Macs: two or three pretend Macs, each with its own real database
// and folders, and a small Vantage that follows the same rules as the real one.
// Synthetic meetings, no network. With SYNC_TEST_LINKS set to an address that answers
// [link], the main journey runs against a real local Vantage instead.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { connectMac, EARLIER, isSyncableName, mergePlan, parseConnectLink, SyncEngine } from '../electron/sync/engine.js';
import { createLibrary } from '../electron/sync/library.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentzero-sync-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const quiet = { warn() {}, error() {} };
const PART = 1024;
const CODE = 'c'.repeat(43);

/** The rules of Vantage's side, in memory. */
function pretendVantage() {
  const v = { recordings: new Map(), parts: new Map(), removedTokens: new Set(), calls: [], down: false, before: null };
  const reply = (status, body) => new Response(Buffer.isBuffer(body) ? body : JSON.stringify(body), { status });
  const fail = (status, code, details) => reply(status, { error: { code, message: code, details } });
  v.fetch = async (url, { method, headers = {}, body }) => {
    const route = decodeURIComponent(new URL(url).pathname).replace('/api/recorder', '');
    v.calls.push(`${method} ${route}`);
    if (v.down) throw new TypeError('fetch failed');
    if (v.before) { const r = await v.before(method, route); if (r) return r; }
    if (route === '/connect') return reply(200, { token: `key-${v.calls.length}`.padEnd(43, 'x'), account: 'one', device: { id: 'd', name: JSON.parse(body).name } });
    const token = headers.authorization?.slice(7);
    if (v.removedTokens.has(token)) return fail(401, 'DEVICE_REMOVED');
    if (route === '/recordings') return reply(200, { partSize: PART, recordings: [...v.recordings.values()] });
    const [, uid, kind, a, b] = /^\/recordings\/([^/]+)(?:\/(parts|files)\/(.+)\/(\d+))?$/.exec(route) ?? [];
    if (kind === 'parts') { v.parts.set(`${uid}/${a}/${b}`, Buffer.from(body)); return reply(200, {}); }
    const now = v.recordings.get(uid);
    if (kind === 'files') { const f = now.files.find((x) => x.name === a); return reply(200, v.parts.get(`${uid}/${f.sha256}/${b}`)); }
    if (method === 'DELETE') { v.recordings.set(uid, { ...now, removed: true, rev: now.rev + 1, meta: {}, files: [] }); return reply(200, {}); }
    const { baseRev, meta, files, restore } = JSON.parse(body);
    if (now?.removed && !restore) return fail(410, 'RECORDING_REMOVED');
    if ((now?.rev ?? 0) !== baseRev) return fail(409, 'CONFLICT');
    for (const f of files) {
      const bytes = [...Array(f.parts).keys()].map((no) => v.parts.get(`${uid}/${f.sha256}/${no}`));
      if (bytes.includes(undefined)) return fail(409, 'FILE_MISSING', { sha256: f.sha256 });
      if (sha(Buffer.concat(bytes)) !== f.sha256) return fail(422, 'FILE_DAMAGED', { sha256: f.sha256 });
    }
    v.recordings.set(uid, { uid, rev: baseRev + 1, removed: false, meta, files });
    return reply(200, { uid, rev: baseRev + 1 });
  };
  return v;
}

const SCHEMA = `
  CREATE TABLE Meetings (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, date TEXT, start_time_ms INTEGER, end_time_ms INTEGER, video_file_path TEXT, audio_file_path TEXT, transcript_path TEXT, artifacts_path TEXT,
    client_id INTEGER, project_id INTEGER, agenda TEXT, source TEXT DEFAULT 'live', processing_state TEXT DEFAULT 'done', recording_mode TEXT DEFAULT 'notes', owner_name TEXT, capture_mode TEXT, sync_uid TEXT, sync_choice TEXT, sync_base TEXT);
  CREATE TABLE MeetingItems (id INTEGER PRIMARY KEY, meeting_id INTEGER, client_id INTEGER);
  CREATE TABLE Clients (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE COLLATE NOCASE);
  CREATE TABLE Projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, client_id INTEGER, notes TEXT, created_at TEXT);
  CREATE TABLE SyncForgotten (uid TEXT PRIMARY KEY, at TEXT);`;
const write = (file, data) => { fs.writeFileSync(file, typeof data === 'object' && !Buffer.isBuffer(data) ? JSON.stringify(data, null, 2) : data); const old = new Date(Date.now() - 60_000 - Math.random() * 1000); fs.utimesSync(file, old, old); };
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

let n = 0;
async function makeMac(v, { mode = 'ask', link } = {}) {
  const name = `Mac ${++n}`;
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const items = [];
  const library = createLibrary({
    getDB: () => db, recordingsDir: () => dir, isLive: () => false, onChanged: () => {}, syncItems: (dbId) => items.push(dbId),
    saveClient: ({ name: client }) => ({ id: Number(db.prepare('INSERT INTO Clients (name) VALUES (?)').run(client).lastInsertRowid) }),
  });
  const mac = { name, dir, db, library, items, removed: null };
  const fetchImpl = v ? v.fetch : fetch;
  mac.connection = { ...(await connectMac(link ?? `https://vantage.example.com/connect-mac#${CODE}`, name, { fetchImpl })), mode, alwaysSince: mode === 'always' ? new Date().toISOString() : null };
  mac.engine = new SyncEngine({ library, getConnection: () => mac.connection, fetchImpl, log: quiet, settleMs: -1000, onRemoved: (m) => { mac.removed = m; mac.connection = null; } });
  mac.sync = async () => { mac.engine.forgetBackoff(); await mac.engine.runOnce(); if (mac.engine.again) { mac.engine.again = false; await mac.engine.runOnce(); } return mac.engine.status(); };
  mac.record = ({ title = 'Practice review', client = null, start = Date.now() - 3_600_000, words = 'hello', audio = crypto.randomBytes(PART * 2 + 300) } = {}) => {
    const folder = path.join(dir, `rec-${++n}`);
    fs.mkdirSync(folder);
    const [t, a, s] = ['transcript.json', 'artifacts.json', '2026-01-01-review.mp3'].map((f) => path.join(folder, f));
    const clientId = client ? Number(db.prepare('INSERT INTO Clients (name) VALUES (?)').run(client).lastInsertRowid) : null;
    const id = Number(db.prepare('INSERT INTO Meetings (title, date, start_time_ms, end_time_ms, audio_file_path, transcript_path, artifacts_path, client_id, owner_name) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(title, new Date(start).toISOString(), start, start + 1_800_000, s, t, a, clientId, 'Adviser').lastInsertRowid);
    write(s, audio);
    write(t, [{ speakerLabel: 'Adviser', text: words, timestamp: '00:00:01', source: 'you' }]);
    write(a, { version: 1, meetingId: start, dbId: id, title, transcriptPath: t, artifactsPath: a, extraction: { summary: words, decisions: [], action_items: [] } });
    fs.writeFileSync(path.join(folder, 'levels.bin'), 'x');
    fs.writeFileSync(path.join(folder, 'screen.mp4'), 'x');
    return id;
  };
  mac.row = (id) => db.prepare('SELECT * FROM Meetings WHERE id = ?').get(id);
  mac.byUid = (uid) => db.prepare('SELECT * FROM Meetings WHERE sync_uid = ?').get(uid);
  mac.editMinutes = (row, summary) => { const a = read(row.artifacts_path); a.extraction.summary = summary; write(row.artifacts_path, a); };
  return mac;
}
const real = process.env.SYNC_TEST_LINKS;
const freshLink = async () => (real ? (await (await fetch(real)).json())[0] : undefined);

/** Two connected Macs with one synced meeting on both. */
async function pair(v = pretendVantage()) {
  const [one, two] = [await makeMac(v), await makeMac(v)];
  const id = one.record({ client: 'Asha Example' });
  one.library.setChoice(id, 'sync');
  await one.sync();
  await two.sync();
  const uid = one.row(id).sync_uid;
  return { v, one, two, uid, a: () => one.byUid(uid), b: () => two.byUid(uid) };
}

test('the link: only a Vantage connect link over https is accepted', () => {
  assert.deepEqual(parseConnectLink(` https://vantage.example.com/connect-mac#${CODE} `), { baseUrl: 'https://vantage.example.com', code: CODE });
  for (const bad of ['', 'hello', `http://vantage.example.com/connect-mac#${CODE}`, 'https://vantage.example.com/connect-mac', `https://vantage.example.com/pair#${CODE}`, `https://vantage.example.com/connect-mac#short`]) assert.throws(() => parseConnectLink(bad));
});

test('names from outside cannot leave the folder or run', () => {
  for (const bad of ['../a.json', '..\\a.json', '/etc/a.json', '.a.json', 'a..json', 'a.command', 'a.app', 'a/b.json', 'levels.bin', 'x.mp4', '', null]) assert.equal(isSyncableName(bad), false, String(bad));
  assert.equal(isSyncableName('2026-01-01-Review (2).mp3'), true);
});

test('nothing leaves this Mac without a yes: not the files, not even the title', { skip: real }, async () => {
  const v = pretendVantage();
  const mac = await makeMac(v);
  const undecided = mac.record({ title: 'Private title' });
  const kept = mac.record({ title: 'Kept title' });
  mac.library.setChoice(kept, 'local');
  const status = await mac.sync();
  assert.equal(status.meetings[undecided].state, 'undecided');
  assert.equal(status.meetings[kept].state, 'local');
  assert.deepEqual(v.calls.filter((c) => !c.startsWith('GET')), ['POST /connect']);
  assert.equal(v.recordings.size, 0);
});

test('"always" covers meetings from now on, never the older ones', { skip: real }, async () => {
  const v = pretendVantage();
  const mac = await makeMac(v, { mode: 'always' });
  const older = mac.record({ title: 'Older' });
  const newer = mac.record({ title: 'Newer', start: Date.now() + 1000 });
  const status = await mac.sync();
  assert.equal(status.meetings[older].state, 'undecided');
  assert.equal(status.meetings[newer].state, 'synced');
  assert.deepEqual([...v.recordings.values()].map((r) => r.meta.title), ['Newer']);
});

test('another Mac gets a full copy that works by itself, and then both are quiet', async () => {
  const v = real ? null : pretendVantage();
  const [one, two] = [await makeMac(v, { link: await freshLink() }), await makeMac(v, { link: await freshLink() })];
  const audio = crypto.randomBytes(real ? 9 * 1024 * 1024 : PART * 3 + 7);
  const id = one.record({ title: 'Yearly review', client: 'Asha Example', audio });
  one.library.setChoice(id, 'sync');
  assert.equal((await one.sync()).meetings[id].state, 'synced');
  assert.equal((await two.sync()).overall, 'synced');
  const uid = one.row(id).sync_uid;
  const copy = two.byUid(uid);
  assert.equal(copy.title, 'Yearly review');
  assert.equal(copy.start_time_ms, one.row(id).start_time_ms);
  assert.equal(two.db.prepare('SELECT name FROM Clients WHERE id = ?').get(copy.client_id).name, 'Asha Example');
  assert.equal(sha(fs.readFileSync(copy.audio_file_path)), sha(audio));
  assert.deepEqual(read(copy.transcript_path), read(one.row(id).transcript_path));
  const minutes = read(copy.artifacts_path);
  assert.deepEqual([minutes.dbId, minutes.artifactsPath, minutes.transcriptPath, minutes.extraction.summary], [copy.id, copy.artifacts_path, copy.transcript_path, 'hello']);
  assert.ok(two.items.includes(copy.id));
  const files = fs.readdirSync(path.dirname(copy.transcript_path)).sort();
  assert.deepEqual(files, ['2026-01-01-review.mp3', 'artifacts.json', 'transcript.json']); // no video, no working files
  // paths differ on each Mac; that alone must never look like a change
  for (const mac of [one, two, one]) await mac.sync();
  assert.equal(JSON.parse(one.row(id).sync_base).rev, 1);

  // a change on the second Mac arrives on the first
  two.editMinutes(copy, 'changed on two');
  two.db.prepare('UPDATE Meetings SET title = ? WHERE id = ?').run('Renamed on two', copy.id);
  await two.sync();
  await one.sync();
  assert.equal(read(one.row(id).artifacts_path).extraction.summary, 'changed on two');
  assert.equal(read(one.row(id).artifacts_path).dbId, id);
  assert.equal(one.row(id).title, 'Renamed on two');
  if (real) { one.library.setChoice(id, 'local'); await one.sync(); await two.sync(); assert.equal(two.byUid(uid).sync_choice, 'local'); }
});

test('changes to different things on two Macs are both kept', { skip: real }, async () => {
  const { one, two, a, b } = await pair();
  one.db.prepare('UPDATE Meetings SET title = ? WHERE id = ?').run('New title', a().id);
  two.editMinutes(b(), 'new minutes');
  write(path.join(path.dirname(b().transcript_path), 'Letter.md'), 'a letter');
  await one.sync(); await two.sync(); await one.sync();
  for (const row of [a(), b()]) {
    assert.equal(row.title, 'New title');
    assert.equal(read(row.artifacts_path).extraction.summary, 'new minutes');
    assert.ok(fs.existsSync(path.join(path.dirname(row.transcript_path), 'Letter.md')));
  }
});

test('the same thing changed on both: the first to arrive stays, the other copy is kept', { skip: real }, async () => {
  const { v, one, two, a, b } = await pair();
  one.editMinutes(a(), 'from one');
  two.editMinutes(b(), 'from two');
  await one.sync(); await two.sync(); await one.sync();
  for (const row of [a(), b()]) assert.equal(read(row.artifacts_path).extraction.summary, 'from one');
  const kept = path.join(path.dirname(b().transcript_path), EARLIER);
  const copies = fs.readdirSync(kept);
  assert.equal(copies.filter((f) => f.startsWith('artifacts')).length, 1);
  assert.equal(read(path.join(kept, copies.find((f) => f.startsWith('artifacts')))).extraction.summary, 'from two');
  const revs = [...v.recordings.values()].map((r) => r.rev);
  for (const mac of [one, two, one, two]) await mac.sync();
  assert.deepEqual([...v.recordings.values()].map((r) => r.rev), revs); // no ping-pong
});

test('minutes and transcript always come from the same Mac', () => {
  const meta = {};
  const plan = mergePlan({ files: { 'transcript.json': 'L', 'artifacts.json': 'b' }, meta }, { files: { 'transcript.json': 'b', 'artifacts.json': 'R' }, meta }, { files: { 'transcript.json': 'b', 'artifacts.json': 'b' }, meta });
  assert.deepEqual([plan.fetch.sort(), plan.keepCopy, plan.send], [['artifacts.json', 'transcript.json'], ['transcript.json'], false]);
});

test('deleting on one Mac stays on that Mac', { skip: real }, async () => {
  const { v, one, two, uid, a, b } = await pair();
  two.library.forget(uid);
  two.db.prepare('DELETE FROM Meetings WHERE sync_uid = ?').run(uid);
  await two.sync(); await one.sync();
  assert.equal(b(), undefined);
  assert.ok(a());
  assert.equal(v.recordings.get(uid).removed, false);
});

test('taken back, or removed in Vantage: gone there, kept on the Macs, not sent again until asked', { skip: real }, async () => {
  const { v, one, two, uid, a, b } = await pair();
  one.library.setChoice(a().id, 'local');
  await one.sync(); await two.sync(); await one.sync();
  assert.equal(v.recordings.get(uid).removed, true);
  assert.equal(b().sync_choice, 'local');
  assert.ok(fs.existsSync(b().audio_file_path));
  two.editMinutes(b(), 'private now');
  await two.sync();
  assert.equal(v.recordings.get(uid).removed, true);
  two.library.setChoice(b().id, 'sync');
  await two.sync();
  assert.equal(v.recordings.get(uid).removed, false);
});

test('a files folder removed by hand comes back; it never empties the other Macs', { skip: real }, async () => {
  const { v, one, uid, a } = await pair();
  fs.rmSync(path.dirname(a().transcript_path), { recursive: true });
  await one.sync();
  assert.ok(fs.existsSync(a().audio_file_path));
  assert.equal(v.recordings.get(uid).files.length, 3);
});

test('a broken connection mid-way: nothing half shown, and it carries on where it stopped', { skip: real }, async () => {
  const v = pretendVantage();
  const [one, two] = [await makeMac(v), await makeMac(v)];
  const id = one.record();
  one.library.setChoice(id, 'sync');
  let puts = 0;
  v.before = (method) => { if (method === 'PUT' && ++puts === 3) throw new TypeError('fetch failed'); };
  assert.equal((await one.sync()).overall, 'offline');
  assert.equal(v.recordings.size, 0);
  v.before = null;
  const sentBefore = v.calls.filter((c) => c.startsWith('PUT')).length;
  assert.equal((await one.sync()).overall, 'synced');
  assert.ok(new Set(v.calls.filter((c) => c.startsWith('PUT'))).size >= v.calls.filter((c) => c.startsWith('PUT')).length - 1, `${sentBefore}`);
  let gets = 0;
  v.before = (method, route) => { if (route.includes('/files/') && ++gets === 4) throw new TypeError('fetch failed'); };
  await two.sync();
  assert.equal(two.db.prepare('SELECT count(*) AS n FROM Meetings').get().n, 0);
  v.before = null;
  await two.sync();
  assert.equal(two.db.prepare('SELECT count(*) AS n FROM Meetings').get().n, 1);
});

test('a file still being written waits for the next pass', { skip: real }, async () => {
  const v = pretendVantage();
  const mac = await makeMac(v);
  mac.engine.settleMs = 5000;
  const id = mac.record();
  mac.library.setChoice(id, 'sync');
  fs.writeFileSync(mac.row(id).transcript_path, '[]');
  assert.equal((await mac.sync()).meetings[id].state, 'pending');
  assert.equal(v.recordings.size, 0);
});

test('a damaged piece is sent again', { skip: real }, async () => {
  const v = pretendVantage();
  const mac = await makeMac(v);
  const id = mac.record();
  mac.library.setChoice(id, 'sync');
  v.before = (method) => { if (method === 'POST') { v.parts.set([...v.parts.keys()][0], Buffer.from('damaged')); v.before = null; } };
  assert.equal((await mac.sync()).meetings[id].state, 'error');
  assert.equal((await mac.sync()).meetings[id].state, 'synced');
});

test('changing the answer while a long recording is on its way stops it', { skip: real }, async () => {
  const v = pretendVantage();
  const mac = await makeMac(v);
  const id = mac.record();
  mac.library.setChoice(id, 'sync');
  v.before = (method) => { if (method === 'PUT') mac.library.setChoice(id, 'local'); };
  await mac.sync();
  assert.equal(v.recordings.size, 0);
  assert.equal((await mac.sync()).meetings[id].state, 'local');
});

test('only Vantage saying so ends the connection: a restart or a proxy does not', { skip: real }, async () => {
  const v = pretendVantage();
  const mac = await makeMac(v);
  mac.record();
  for (const answer of [() => new Response('Bad gateway', { status: 502 }), () => new Response('<html>', { status: 200 }), () => new Response('no', { status: 401 }), () => new Response('{}', { status: 404 })]) {
    v.before = answer;
    await mac.sync();
    assert.ok(mac.connection);
  }
  v.before = null;
  v.removedTokens.add(mac.connection.token);
  await mac.sync();
  assert.ok(mac.removed);
  assert.equal(mac.connection, null);
  assert.equal(mac.db.prepare('SELECT count(*) AS n FROM Meetings').get().n, 1);
});

test('connected as someone else: nothing chosen for the first account goes to the second', { skip: real }, async () => {
  const { one, a } = await pair();
  one.library.startAfresh();
  assert.deepEqual([a().sync_choice, a().sync_base], [null, null]);
});
