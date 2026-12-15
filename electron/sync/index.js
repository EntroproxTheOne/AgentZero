// Electron side of sync: the connection to Vantage and the keys it gives this
// Mac, both in the encrypted credential store. The sync itself is engine.js;
// the meetings on this Mac are library.js.
import os from 'node:os';
import { getDB } from '../db.js';
import { getSyncConnection, hasServerKeys, saveServerKeys, setSyncConnection } from '../credentials.js';
import { syncMeetingItems } from '../ai/extraction.js';
import { saveClient } from '../workspace.js';
import { connectMac, SyncEngine } from './engine.js';
import { createLibrary } from './library.js';

const KEYS_EVERY_MS = 6 * 60 * 60_000;
let engine = null;
let library = null;
let keysAt = 0;
let removedNotice = null;

/** Keys changed in Vantage reach this Mac by themselves. They stay here if Vantage goes away. */
async function refreshKeys() {
  const connection = getSyncConnection();
  if (!connection || (hasServerKeys() && Date.now() - keysAt < KEYS_EVERY_MS)) return;
  saveServerKeys(await engine.request(connection, 'GET', '/keys'));
  keysAt = Date.now();
}

/** `emit(channel, payload)` sends to the window; `isLive(dbId)` is true while recording. */
export function initSync({ emit, isLive, recordingsDir }) {
  library = createLibrary({
    getDB, isLive, recordingsDir, saveClient, syncItems: syncMeetingItems,
    onChanged: (dbId) => {
      emit('sync-meetings-changed', { dbId });
      emit('meeting-artifacts-updated', { dbId, meetingId: null, payload: null });
    },
  });
  engine = new SyncEngine({
    library,
    getConnection: getSyncConnection,
    onStatus: (status) => emit('sync-status', { ...status, removedNotice }),
    onReachable: refreshKeys,
    onRemoved: () => {
      // Cut off in Vantage (a lost or sold Mac): the keys it was given go too. The meetings stay.
      setSyncConnection(null);
      saveServerKeys(null);
      removedNotice = 'This Mac was removed in Vantage, so it no longer syncs and its transcription keys are gone. Your meetings are still here. To use it again, connect it with a new link.';
    },
  });
  engine.start();
}

export const syncStatus = () => ({ ...engine.status(), removedNotice });

export function syncDevice() {
  const connection = getSyncConnection();
  return connection ? { server: connection.baseUrl, deviceName: connection.deviceName, connectedAt: connection.connectedAt, mode: connection.mode } : null;
}

const checkMode = (mode) => {
  if (mode !== 'ask' && mode !== 'always') throw new Error('Choose how new meetings are handled first.');
  return mode;
};

/** "ask" after each meeting, or "always" for meetings from now on. Older meetings are never included by this. */
export function setSyncMode(mode) {
  const connection = getSyncConnection();
  if (!connection) throw new Error('This Mac is not connected to Vantage.');
  setSyncConnection({ ...connection, mode: checkMode(mode), alwaysSince: mode === 'always' ? new Date().toISOString() : null });
  engine.trigger();
  return syncDevice();
}

export async function connectSync({ link, mode }) {
  checkMode(mode);
  const connection = await connectMac(link, os.hostname().replace(/\.local$/, ''));
  const before = getDB().prepare('SELECT sync_account FROM AppSettings WHERE id = 1').get()?.sync_account ?? null;
  const account = `${connection.baseUrl} ${connection.account ?? ''}`;
  if (before && before !== account) library.startAfresh();
  getDB().prepare('UPDATE AppSettings SET sync_account = ? WHERE id = 1').run(account);
  setSyncConnection({ ...connection, mode, alwaysSince: mode === 'always' ? new Date().toISOString() : null });
  removedNotice = null;
  keysAt = 0;
  await refreshKeys().catch((error) => console.warn('[Sync] Keys not received yet:', error.message));
  engine.trigger({ force: true });
  return syncDevice();
}

/** Stops syncing on this Mac. Its meetings and its transcription keys stay, so it keeps working. */
export async function disconnectSync() {
  const connection = getSyncConnection();
  setSyncConnection(null);
  engine.trigger({ force: true });
  if (connection) await engine.request(connection, 'DELETE', '/device', { timeoutMs: 8000 }).catch(() => {});
}

/** The user's yes or no for some meetings: 'sync' or 'local' (only on this Mac). */
export function chooseSync(dbIds, choice) {
  if (choice !== 'sync' && choice !== 'local') throw new Error('Unknown choice.');
  for (const dbId of dbIds) library.setChoice(Number(dbId), choice);
  engine.trigger({ force: true });
  return true;
}

/** Deleted here: it must not come back from Vantage by itself. */
export const forgetMeeting = (uid) => library.forget(uid);
export const syncNow = () => { keysAt = 0; return engine.syncNow(); };
export const unsentMeetings = () => (engine ? engine.unsentCount() : 0);
export const syncSoon = () => engine?.trigger();
