// Sync engine: keeps the meetings the user chose to sync the same on each of
// their Macs, with Vantage in the middle. No Electron imports, so it runs
// under plain `node --test`.
//
// Rules:
//  * Only a meeting whose choice is "sync" ever leaves this Mac. Undecided and
//    "only on this Mac" meetings are never sent, not even their title.
//  * Every Mac has a full copy that works offline. Deleting never travels.
//  * Nothing is overwritten silently: when two Macs changed the same thing, the
//    change that reached Vantage first stays, and the other one is kept in the
//    meeting's folder under "Earlier versions".
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const SYNC_EXTENSIONS = new Set(['.mp3', '.m4a', '.json', '.md', '.txt', '.pdf', '.docx', '.html', '.csv']);
// Working files, screen video, and the untouched original of an imported file stay on the Mac that made them.
const SKIP_NAMES = /^(levels\.bin|catchup\..*|original\..*|\.sync-.*|.*\.(pcm|part|tmp|mp4|webm|mov|wav))$/i;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,150}$/;
const MAX_FILE = 600 * 1024 * 1024;
const SETTLE_MS = 5_000; // a file still being written is left for the next pass
const IDLE_INTERVAL_MS = 60_000;
const BACKOFF_MS = [15_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];
const ARTIFACTS = 'artifacts.json';
// The minutes point at lines of the transcript, so these two always come from the same Mac.
const TOGETHER = ['transcript.json', ARTIFACTS];
export const EARLIER = 'Earlier versions';
export const META_FIELDS = ['title', 'startedAt', 'endedAt', 'client', 'project', 'agenda', 'source', 'recordingMode', 'captureMode', 'ownerName'];

export const sha256Hex = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

export const isSyncableName = (name) => typeof name === 'string' && SAFE_NAME.test(name) && !name.includes('..') && !SKIP_NAMES.test(name)
  && SYNC_EXTENSIONS.has(path.extname(name).toLowerCase());

/** artifacts.json without the parts that are only true on one Mac (paths, database ids). */
export function portableArtifacts(artifacts) {
  const rest = { ...artifacts };
  for (const key of ['transcriptPath', 'artifactsPath', 'dbId', 'meetingId']) delete rest[key];
  return rest;
}
const portableBytes = (artifacts) => Buffer.from(JSON.stringify(portableArtifacts(artifacts), null, 2));
export const artifactsHash = (artifacts) => sha256Hex(portableBytes(artifacts));

/** "https://vantage.example.com/connect-mac#CODE" -> { baseUrl, code } */
export function parseConnectLink(link) {
  let url;
  try {
    url = new URL(String(link ?? '').trim());
  } catch {
    throw new Error('That does not look like a link. Copy the whole link from Vantage.');
  }
  const code = url.hash.replace(/^#/, '').trim();
  if (!/^https?:$/.test(url.protocol) || !/^[A-Za-z0-9_-]{40,64}$/.test(code) || !/\/connect-mac\/?$/.test(url.pathname)) {
    throw new Error('That is not a connect link. In Vantage, open Meetings, then My Macs, and copy the link there.');
  }
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('The link must start with https://.');
  }
  return { baseUrl: `${url.origin}${url.pathname.replace(/\/connect-mac\/?$/, '')}`, code };
}

const sameMeta = (a, b) => META_FIELDS.every((k) => (a?.[k] ?? null) === (b?.[k] ?? null));

/**
 * What to do with one meeting that exists here and in Vantage. `local`, `remote`
 * and `base` (what both had when they last agreed) are { files: {name: sha}, meta }.
 * A file missing on one side is copied to it, never taken as a deletion.
 */
export function mergePlan(local, remote, base) {
  const verdicts = {};
  for (const name of new Set([...Object.keys(local.files), ...Object.keys(remote.files)])) {
    const [l, r, b] = [local.files[name], remote.files[name], base?.files?.[name]];
    if (l === r) verdicts[name] = 'same';
    else if (!r) verdicts[name] = 'send';
    else if (!l) verdicts[name] = 'fetch';
    else if (r === b) verdicts[name] = 'send';
    else if (l === b) verdicts[name] = 'fetch';
    else verdicts[name] = 'conflict';
  }
  const pair = TOGETHER.map((name) => verdicts[name]);
  if (pair.includes('conflict') || (pair.includes('send') && pair.includes('fetch'))) {
    for (const name of TOGETHER) {
      if (verdicts[name] === 'send' && remote.files[name]) verdicts[name] = 'conflict';
    }
  }
  const meta = {};
  for (const k of META_FIELDS) {
    const [l, r, b] = [local.meta[k] ?? null, remote.meta?.[k] ?? null, base?.meta ? base.meta[k] ?? null : undefined];
    meta[k] = l !== r && r === b ? l : r;
  }
  const names = (...kinds) => Object.keys(verdicts).filter((name) => kinds.includes(verdicts[name]));
  return {
    fetch: names('fetch', 'conflict'),
    keepCopy: names('conflict'),
    meta,
    metaChangedHere: !sameMeta(meta, local.meta),
    send: names('send').length > 0 || !sameMeta(meta, remote.meta),
  };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export class SyncEngine {
  /**
   * @param {object} deps
   * @param {object} deps.library  the meetings on this Mac (see library.js)
   * @param {() => {baseUrl:string, token:string, mode:'ask'|'always', alwaysSince?:string}|null} deps.getConnection
   * @param {(status:object) => void} [deps.onStatus]
   * @param {(message:string) => void} [deps.onRemoved]  this Mac was removed in Vantage
   * @param {() => Promise<void>|void} [deps.onReachable]  after Vantage answered
   */
  constructor({ library, getConnection, onStatus = () => {}, onRemoved = () => {}, onReachable = () => {}, fetchImpl = fetch, log = console, now = Date.now, settleMs = SETTLE_MS }) {
    Object.assign(this, { library, getConnection, onStatus, onRemoved, onReachable, fetch: fetchImpl, log, now, settleMs });
    this.hashCache = new Map(); // path -> { size, mtimeMs, sha256, bytes }
    this.sent = new Set(); // "uid/sha/no" already at Vantage but not yet part of a saved meeting
    this.meetings = new Map(); // dbId -> { state, error, tries, nextAt, done, total }
    this.incoming = new Map(); // uid -> { state, error, tries, nextAt }
    this.serverError = null;
    this.serverTries = 0;
    this.serverNextAt = 0;
    this.running = null;
    this.again = false;
    this.timer = null;
    this.stopped = true; // not scheduling until start()
    this.lastSyncedAt = null;
    this.reached = false; // Vantage answered at least once since the app opened
    this.offline = false;
    this.partSize = 4 * 1024 * 1024;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────
  start() {
    this.stopped = false;
    this.schedule(1000);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
  }

  /** Run soon, e.g. after a meeting finished processing or the user made a choice. */
  trigger({ force = false } = {}) {
    if (force) this.forgetBackoff();
    if (this.running) this.again = true;
    else if (!this.stopped) this.schedule(500);
  }

  forgetBackoff() {
    this.serverNextAt = 0;
    for (const m of [...this.meetings.values(), ...this.incoming.values()]) m.nextAt = 0;
  }

  schedule(delayMs) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.runOnce().catch((error) => this.log.error?.('[Sync]', error)).finally(() => this.scheduleNext()), Math.max(0, delayMs));
    this.timer.unref?.();
  }

  scheduleNext() {
    if (this.stopped) return;
    if (this.again) { this.again = false; this.schedule(500); return; }
    const now = this.now();
    let next = now + IDLE_INTERVAL_MS;
    if (this.serverNextAt > now) next = Math.min(next, this.serverNextAt);
    else for (const m of [...this.meetings.values(), ...this.incoming.values()]) {
      if (m.state === 'error' && m.nextAt > now) next = Math.min(next, m.nextAt);
      if (m.state === 'pending') next = Math.min(next, now + this.settleMs + 1000);
    }
    this.schedule(next - now);
  }

  // ── Status ─────────────────────────────────────────────────────────────────
  status() {
    const connection = this.getConnection();
    const counts = { synced: 0, syncing: 0, pending: 0, waiting: 0, error: 0, undecided: 0, local: 0, total: 0 };
    const meetings = {};
    for (const [dbId, m] of this.meetings) {
      counts[m.state] += 1;
      counts.total += 1;
      meetings[dbId] = { state: m.state, error: m.error ?? null };
    }
    const incoming = { total: this.incoming.size, failed: [...this.incoming.values()].filter((m) => m.state === 'error').length };
    let overall = 'off';
    if (connection) {
      if (this.offline) overall = 'offline';
      else if (this.serverError || counts.error > 0 || incoming.failed > 0) overall = 'error';
      else if (counts.syncing + counts.pending + incoming.total > 0 || !this.reached) overall = 'syncing';
      else overall = 'synced';
    }
    return {
      connected: Boolean(connection), mode: connection?.mode ?? null, server: connection?.baseUrl ?? null,
      offline: this.offline, overall, serverError: this.serverError, counts, incoming, meetings, lastSyncedAt: this.lastSyncedAt,
    };
  }

  /** Meetings still on their way to Vantage (for the "quit anyway?" warning). */
  unsentCount() {
    if (!this.getConnection()) return 0;
    let n = 0;
    for (const m of this.meetings.values()) if (m.state === 'syncing' || (!this.offline && (m.state === 'pending' || m.state === 'error'))) n += 1;
    return n;
  }

  emit() {
    try {
      this.onStatus(this.status());
    } catch (error) {
      this.log.warn?.('[Sync] status listener failed:', error.message);
    }
  }

  // ── One pass ───────────────────────────────────────────────────────────────
  runOnce() {
    if (!this.running) this.running = this.pass().finally(() => { this.running = null; });
    return this.running;
  }

  /** "Sync now", with a plain answer. */
  async syncNow() {
    if (!this.getConnection()) return { ok: false, message: 'This Mac is not connected to Vantage.' };
    if (this.running) await this.running;
    this.forgetBackoff();
    await this.runOnce();
    if (this.again) { this.again = false; await this.runOnce(); }
    const { counts, incoming, offline, serverError, connected } = this.status();
    if (!connected) return { ok: false, message: 'This Mac is no longer connected to Vantage.' };
    const left = counts.pending + counts.error + counts.syncing;
    if (offline) return { ok: false, message: `Vantage cannot be reached right now.${left ? ` ${plural(left, 'meeting waits', 'meetings wait')} here and will sync later.` : ' Nothing is waiting to be sent.'}` };
    if (serverError) return { ok: false, message: serverError };
    if (left || incoming.total) return { ok: false, message: `${plural(left + incoming.total, 'meeting is', 'meetings are')} not in step yet. It keeps trying by itself.` };
    const notes = [
      counts.waiting ? `${counts.waiting} still being processed` : '',
      counts.undecided ? `${counts.undecided} waiting for your choice` : '',
      counts.local ? `${counts.local} kept only on this Mac` : '',
    ].filter(Boolean).join(', ');
    return { ok: true, message: `${plural(counts.synced, 'meeting is', 'meetings are')} in step with Vantage.${notes ? ` ${notes[0].toUpperCase()}${notes.slice(1)}.` : ''}` };
  }

  /** False once the user disconnected, or connected somewhere else, while a pass was running. */
  still(connection) {
    return this.getConnection()?.token === connection.token;
  }

  async pass() {
    const connection = this.getConnection();
    if (!connection) {
      this.meetings.clear();
      this.incoming.clear();
      this.serverError = null;
      this.offline = false;
      this.reached = false;
      this.emit();
      return;
    }
    const local = this.library.list();
    const seen = new Set(local.map((m) => m.dbId));
    for (const dbId of [...this.meetings.keys()]) if (!seen.has(dbId)) this.meetings.delete(dbId);

    // Every meeting gets a state before anything is sent, so the list is right at once.
    const chosen = [];
    for (const m of local) {
      const entry = this.meetings.get(m.dbId) ?? { state: 'pending', tries: 0, nextAt: 0 };
      this.meetings.set(m.dbId, entry);
      if (!m.ready) { Object.assign(entry, { state: 'waiting', error: null }); continue; }
      if (!m.choice && connection.mode === 'always' && connection.alwaysSince && m.meta.startedAt >= connection.alwaysSince) {
        this.library.setChoice(m.dbId, 'sync');
        m.choice = 'sync';
      }
      if (m.choice === 'sync') {
        if (['waiting', 'undecided', 'local'].includes(entry.state)) Object.assign(entry, { state: 'pending', error: null, tries: 0, nextAt: 0 });
        chosen.push({ m, entry });
      } else Object.assign(entry, { state: m.choice === 'local' ? 'local' : 'undecided', error: null });
    }
    this.emit();
    if (this.serverNextAt > this.now()) return;

    let remote;
    try {
      const manifest = await this.request(connection, 'GET', '/recordings');
      remote = new Map(manifest.recordings.map((r) => [r.uid, r]));
      if (Number.isInteger(manifest.partSize) && manifest.partSize > 0) this.partSize = manifest.partSize;
      Object.assign(this, { serverError: null, serverTries: 0, offline: false, reached: true });
    } catch (error) {
      this.serverFailed(error, connection);
      this.emit();
      return;
    }
    await Promise.resolve(this.onReachable()).catch((error) => this.log.warn?.('[Sync]', error.message));

    // A meeting taken back ("only on this Mac") is removed from Vantage.
    for (const m of local) {
      if (m.choice !== 'local' || !m.base) continue;
      try {
        const r = remote.get(m.uid);
        if (r && !r.removed) await this.request(connection, 'DELETE', `/recordings/${m.uid}`);
        this.library.setBase(m.dbId, null);
      } catch (error) {
        if (error.status === 404) this.library.setBase(m.dbId, null);
        else if (this.isServerTrouble(error)) { this.serverFailed(error, connection); this.emit(); return; }
        else this.log.warn?.('[Sync] Could not remove a meeting from Vantage:', error.message);
      }
    }

    for (const { m, entry } of chosen) {
      if (!this.still(connection)) return;
      if (entry.nextAt > this.now()) continue;
      const trouble = await this.attempt(connection, entry, () => this.syncMeeting(connection, m, remote.get(m.uid), entry));
      if (trouble) { this.emit(); return; }
    }

    // Meetings from the other Macs.
    const here = new Set(local.map((m) => m.uid));
    const wanted = [...remote.values()].filter((r) => !r.removed && !here.has(r.uid) && !this.library.isForgotten(r.uid));
    const wantedUids = new Set(wanted.map((r) => r.uid));
    for (const uid of [...this.incoming.keys()]) if (!wantedUids.has(uid)) this.incoming.delete(uid);
    for (const r of wanted) if (!this.incoming.has(r.uid)) this.incoming.set(r.uid, { state: 'pending', tries: 0, nextAt: 0 });
    for (const r of wanted) {
      if (!this.still(connection)) return;
      const entry = this.incoming.get(r.uid);
      if (entry.nextAt > this.now()) continue;
      this.emit();
      const trouble = await this.attempt(connection, entry, () => this.download(connection, r));
      if (trouble) break;
      if (entry.state !== 'error') {
        this.incoming.delete(r.uid);
        this.again = true; // the list shows its state straight away
      }
    }
    this.emit();
  }

  /** Runs one meeting's work. True = Vantage itself has a problem, so the pass ends. */
  async attempt(connection, entry, work) {
    try {
      await work();
      Object.assign(entry, { error: null, tries: 0, nextAt: 0 });
      return false;
    } catch (error) {
      if (this.isServerTrouble(error)) {
        entry.state = 'pending';
        this.serverFailed(error, connection);
        return true;
      }
      // Another Mac was quicker, or the meeting was edited just now: look again straight away.
      if (error.code === 'CONFLICT' || error.code === 'CHANGED_HERE') {
        Object.assign(entry, { state: 'pending', error: null });
        this.again = true;
        return false;
      }
      if (error.sha256) for (const key of [...this.sent]) if (key.includes(`/${error.sha256}/`)) this.sent.delete(key);
      entry.tries += 1;
      Object.assign(entry, { state: 'error', error: error.message, nextAt: this.now() + BACKOFF_MS[Math.min(entry.tries - 1, BACKOFF_MS.length - 1)] });
      this.log.warn?.(`[Sync] A meeting failed (try ${entry.tries}):`, error.message);
      return false;
    } finally {
      this.emit();
    }
  }

  isServerTrouble(error) {
    return Boolean(error.network) || error.status === 401 || error.status === 429 || error.status >= 500;
  }

  serverFailed(error, connection) {
    // Only Vantage's own clear answer ends the connection: a proxy or a restart never does.
    if (error.status === 401 && error.code === 'DEVICE_REMOVED') {
      if (this.still(connection)) this.onRemoved(error.message);
      this.meetings.clear();
      this.incoming.clear();
      return;
    }
    this.serverTries += 1;
    // No network is normal (a laptop on the move): it is "offline", not an error.
    this.offline = Boolean(error.network);
    this.serverError = error.network ? null : error.message;
    this.serverNextAt = this.now() + BACKOFF_MS[Math.min(this.serverTries - 1, BACKOFF_MS.length - 1)];
    this.log.warn?.('[Sync] Vantage:', error.message);
  }

  // ── One meeting that is here ───────────────────────────────────────────────
  async syncMeeting(connection, m, remote, entry) {
    if (remote?.removed && m.base) {
      // Taken out of Vantage, there or on another Mac: this copy stays, and is not sent again by itself.
      this.library.setChoice(m.dbId, 'local');
      this.library.setBase(m.dbId, null);
      entry.state = 'local';
      return;
    }
    const files = await this.localFiles(m);
    if (!files) { entry.state = 'pending'; return; } // still being written; the next pass takes it
    const local = { files: Object.fromEntries(files.map((f) => [f.name, f.sha256])), meta: m.meta };

    if (!remote || remote.removed) {
      if (!files.length) throw new Error('The files of this meeting are missing on this Mac.');
      entry.state = 'syncing';
      this.emit();
      await this.push(connection, m, files, m.meta, remote?.rev ?? 0, {}, Boolean(remote));
      entry.state = 'synced';
      return;
    }

    const theirs = { files: Object.fromEntries(remote.files.map((f) => [f.name, f.sha256])), meta: remote.meta };
    const plan = mergePlan(local, theirs, m.base);
    if (!plan.fetch.length && !plan.send && !plan.metaChangedHere) {
      if (m.base?.rev !== remote.rev) this.library.setBase(m.dbId, { rev: remote.rev, ...local });
      entry.state = 'synced';
      return;
    }
    entry.state = 'syncing';
    this.emit();
    if (plan.fetch.length) await this.takeIn(connection, m, remote, files, plan);
    if (plan.metaChangedHere) this.library.applyMeta(m.dbId, plan.meta);
    // what both sides are known to agree on, before this Mac's own changes go out
    this.library.setBase(m.dbId, { rev: remote.rev, ...theirs });
    this.library.changed(m.dbId);
    if (plan.send) {
      const now = await this.localFiles(m, { settled: true });
      await this.push(connection, m, now, plan.meta, remote.rev, theirs.files, false);
    }
    this.lastSyncedAt = new Date(this.now()).toISOString();
    entry.state = 'synced';
  }

  /** Brings another Mac's changes into a meeting that is already here. */
  async takeIn(connection, m, remote, files, plan) {
    await fsp.mkdir(m.folder, { recursive: true });
    const staging = path.join(m.folder, `.sync-${m.uid}`);
    const byName = new Map(files.map((f) => [f.name, f]));
    try {
      await fsp.mkdir(staging, { recursive: true });
      for (const name of plan.fetch) await this.fetchFile(connection, remote.uid, remote.files.find((f) => f.name === name), staging);
      // Everything has arrived. If the meeting was edited meanwhile, start over with the new state.
      for (const name of plan.fetch) {
        const had = byName.get(name);
        const stat = await fsp.stat(path.join(m.folder, name)).catch(() => null);
        if (had ? !stat || stat.size !== had.diskSize || stat.mtimeMs !== had.mtimeMs : stat) throw Object.assign(new Error('This meeting was changed just now.'), { code: 'CHANGED_HERE' });
      }
      if (!this.library.isReady(m.dbId)) throw Object.assign(new Error('This meeting is being worked on.'), { code: 'CHANGED_HERE' });
      for (const name of plan.keepCopy) await this.keepEarlier(m.folder, name);
      for (const name of plan.fetch) {
        const staged = path.join(staging, name);
        if (name === ARTIFACTS) await this.library.writeArtifacts(m, JSON.parse(await fsp.readFile(staged, 'utf8')), byName.get(name)?.sha256 ?? null);
        else await fsp.rename(staged, path.join(m.folder, name));
      }
      this.library.filesReplaced(m.dbId, m.folder, plan.fetch);
    } finally {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  async keepEarlier(folder, name) {
    const dir = path.join(folder, EARLIER);
    await fsp.mkdir(dir, { recursive: true });
    const stamp = new Date(this.now()).toISOString().slice(0, 19).replace(/:/g, '-');
    const ext = path.extname(name);
    await fsp.copyFile(path.join(folder, name), path.join(dir, `${path.basename(name, ext)} ${stamp}${ext}`));
  }

  /** A whole meeting that another Mac sent. It appears here only once all of it has arrived. */
  async download(connection, remote) {
    const staging = this.library.stagingFolder(remote.uid);
    await fsp.mkdir(staging, { recursive: true });
    for (const f of remote.files) await this.fetchFile(connection, remote.uid, f, staging);
    if (!this.still(connection)) return;
    await this.library.importMeeting({
      uid: remote.uid, meta: remote.meta, staging, files: remote.files.map((f) => f.name),
      base: { rev: remote.rev, files: Object.fromEntries(remote.files.map((f) => [f.name, f.sha256])), meta: remote.meta },
    });
    this.lastSyncedAt = new Date(this.now()).toISOString();
  }

  async fetchFile(connection, uid, file, folder) {
    // The server checks names too, but a name decides where this Mac writes: check it here as well.
    if (!isSyncableName(file?.name) || !/^[0-9a-f]{64}$/.test(file.sha256) || !(file.parts >= 1 && file.parts <= 200)) throw new Error('Vantage sent a file this app does not accept.');
    const target = path.join(folder, file.name);
    if (await this.hashFile(target).catch(() => null) === file.sha256) return; // arrived before the last interruption
    const partial = `${target}.part`;
    const handle = await fsp.open(partial, 'w');
    const hash = crypto.createHash('sha256');
    try {
      for (let no = 0; no < file.parts; no += 1) {
        const bytes = await this.request(connection, 'GET', `/recordings/${uid}/files/${encodeURIComponent(file.name)}/${no}`, { raw: true, timeoutMs: 180_000 });
        hash.update(bytes);
        await handle.write(bytes);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (hash.digest('hex') !== file.sha256) {
      await fsp.rm(partial, { force: true });
      throw new Error('A file arrived damaged. It will be fetched again.');
    }
    await fsp.rename(partial, target);
  }

  async hashFile(file) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  }

  /** The files of a meeting that sync, or null while one is still being written. */
  async localFiles(m, { settled = false } = {}) {
    if (!m.folder) return [];
    const entries = await fsp.readdir(m.folder, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return []; // folder removed by hand: it comes back from Vantage
      throw error;
    });
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || !isSyncableName(entry.name)) continue;
      const full = path.join(m.folder, entry.name);
      const stat = await fsp.stat(full);
      if (stat.size > MAX_FILE) continue;
      if (!settled && this.now() - stat.mtimeMs < this.settleMs) return null;
      let cached = this.hashCache.get(full);
      if (!cached || cached.diskSize !== stat.size || cached.mtimeMs !== stat.mtimeMs) {
        cached = { diskSize: stat.size, mtimeMs: stat.mtimeMs, size: stat.size, sha256: null, bytes: null };
        if (entry.name === ARTIFACTS) {
          let parsed;
          try { parsed = JSON.parse(await fsp.readFile(full, 'utf8')); } catch { return null; } // half written
          cached.bytes = portableBytes(parsed);
          cached.size = cached.bytes.length;
          cached.sha256 = sha256Hex(cached.bytes);
        } else cached.sha256 = await this.hashFile(full);
        this.hashCache.set(full, cached);
      }
      files.push({ name: entry.name, path: full, ...cached });
    }
    return files;
  }

  async push(connection, m, files, meta, baseRev, theirs, restore) {
    const known = new Set(Object.values(theirs));
    const listed = files.map((f) => ({ name: f.name, sha256: f.sha256, size: f.size, parts: Math.max(1, Math.ceil(f.size / this.partSize)) }));
    for (const [i, f] of files.entries()) {
      if (known.has(f.sha256)) continue;
      const handle = f.bytes ? null : await fsp.open(f.path, 'r');
      try {
        for (let no = 0; no < listed[i].parts; no += 1) {
          const key = `${m.uid}/${f.sha256}/${no}`;
          if (this.sent.has(key)) continue; // sent before the last interruption
          const length = Math.min(this.partSize, f.size - no * this.partSize);
          let body;
          if (f.bytes) body = f.bytes.subarray(no * this.partSize, no * this.partSize + length);
          else {
            body = Buffer.alloc(Math.max(0, length));
            const { bytesRead } = await handle.read(body, 0, body.length, no * this.partSize);
            if (bytesRead !== body.length) throw Object.assign(new Error('This meeting was changed just now.'), { code: 'CHANGED_HERE' });
          }
          if (!this.still(connection)) throw Object.assign(new Error('Disconnected.'), { network: true });
          // the choice may have changed while a long recording was on its way
          if (this.library.choiceOf(m.dbId) !== 'sync') throw Object.assign(new Error('This meeting stays on this Mac.'), { code: 'CHANGED_HERE' });
          await this.request(connection, 'PUT', `/recordings/${m.uid}/parts/${f.sha256}/${no}`, { body, headers: { 'content-type': 'application/octet-stream' }, timeoutMs: 180_000 });
          this.sent.add(key);
        }
      } finally {
        await handle?.close();
      }
    }
    if (this.library.choiceOf(m.dbId) !== 'sync') throw Object.assign(new Error('This meeting stays on this Mac.'), { code: 'CHANGED_HERE' });
    const saved = await this.request(connection, 'POST', `/recordings/${m.uid}`, {
      body: JSON.stringify({ baseRev, meta, files: listed, ...(restore ? { restore: true } : {}) }), headers: { 'content-type': 'application/json' }, timeoutMs: 180_000,
    });
    for (const key of [...this.sent]) if (key.startsWith(`${m.uid}/`)) this.sent.delete(key);
    this.library.setBase(m.dbId, { rev: saved.rev, files: Object.fromEntries(listed.map((f) => [f.name, f.sha256])), meta });
    this.lastSyncedAt = new Date(this.now()).toISOString();
  }

  // ── Talking to Vantage ─────────────────────────────────────────────────────
  async request(connection, method, route, { body, headers = {}, timeoutMs = 30_000, raw = false } = {}) {
    let response;
    let bytes;
    try {
      response = await this.fetch(`${connection.baseUrl}/api/recorder${route}`, {
        method, headers: { authorization: `Bearer ${connection.token}`, ...headers }, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      });
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (cause) {
      throw Object.assign(new Error(cause?.name === 'TimeoutError' ? 'Vantage took too long to answer.' : `Network error: ${cause?.message ?? cause}`), { network: true });
    }
    if (response.ok && raw) return bytes;
    let json = null;
    try { json = JSON.parse(bytes.toString('utf8')); } catch { /* not from Vantage itself */ }
    if (response.ok && json) return json;
    throw Object.assign(new Error(json?.error?.message || `Vantage answered ${response.status}.`), {
      status: response.status, code: json?.error?.code ?? null, sha256: json?.error?.details?.sha256 ?? null,
      // A proxy answers these while Vantage restarts: treat like no network.
      network: [502, 503, 504].includes(response.status) || (response.ok && !json),
    });
  }
}

/** Exchange a one-time link for this Mac's own key. */
export async function connectMac(link, deviceName, { fetchImpl = fetch } = {}) {
  const { baseUrl, code } = parseConnectLink(link);
  let response;
  try {
    response = await fetchImpl(`${baseUrl}/api/recorder/connect`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: String(deviceName ?? '').slice(0, 80) }),
      redirect: 'error', signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error(`${new URL(baseUrl).host} could not be reached. Check the internet connection and try again.`);
  }
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.token) throw new Error(json.error?.message || `Vantage answered ${response.status}.`);
  return { baseUrl, token: json.token, account: json.account ?? null, deviceId: json.device?.id ?? null, deviceName: json.device?.name ?? deviceName };
}
