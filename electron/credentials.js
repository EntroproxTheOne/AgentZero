// User-editable credentials, encrypted at rest with Electron safeStorage
// (macOS Keychain / Windows DPAPI). Secrets never leave the main process:
// the renderer only ever sees a masked status.
import { app, safeStorage } from 'electron';
import fs from 'fs';
import path from 'path';

// All AI processing is pinned to Vertex AI in Mumbai. Not user-editable.
export const VERTEX_LOCATION = 'asia-south1';

let cache = null;
const listeners = new Set();

// The keys come from Vantage once this Mac is connected, and are kept here like
// the rest: no installer carries a key. Order of use: Settings > Vantage > .env (dev only).
const KEY_NAMES = ['geminiApiKey', 'gcpProjectId', 'sarvamApiKey'];
const readServerKeys = () => readStore().serverKeys ?? {};
export const hasServerKeys = () => KEY_NAMES.every((name) => readServerKeys()[name]);

/** What Vantage answered. A blank never erases a key that works; null (this Mac was removed) erases all. */
export function saveServerKeys(keys) {
  const next = { ...readStore() };
  if (!keys) delete next.serverKeys;
  else {
    const merged = { ...readServerKeys() };
    for (const name of KEY_NAMES) if (typeof keys[name] === 'string' && keys[name].trim()) merged[name] = keys[name].trim();
    if (JSON.stringify(merged) === JSON.stringify(readServerKeys())) return;
    next.serverKeys = merged;
  }
  writeStore(next);
}

function sourceOf(storeValue, serverValue, envValue) {
  if (storeValue) return 'settings';
  if (serverValue) return 'vantage';
  if (envValue) return 'environment';
  return null;
}

function storePath() {
  return path.join(app.getPath('userData'), 'credentials.bin');
}

function readStore() {
  if (cache) return cache;
  cache = {};
  try {
    const file = storePath();
    if (fs.existsSync(file) && safeStorage.isEncryptionAvailable()) {
      cache = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
    }
  } catch (error) {
    console.error('[Credentials] Could not read stored credentials:', error.message);
    cache = {};
  }
  return cache;
}

function writeStore(next) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure storage is not available on this machine.');
  }
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  fs.writeFileSync(storePath(), safeStorage.encryptString(JSON.stringify(next)), { mode: 0o600 });
  cache = next;
  for (const listener of listeners) listener();
}

export function onCredentialsChanged(listener) {
  listeners.add(listener);
}

function parseServiceAccount(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Service account key must be the JSON file downloaded from Google Cloud.');
  }
  if (parsed?.type !== 'service_account' || !parsed.client_email || !parsed.private_key) {
    throw new Error('That JSON is not a service account key (needs type, client_email and private_key).');
  }
  return parsed;
}

/** Dev fallback: GOOGLE_APPLICATION_CREDENTIALS pointing at a key file. */
function serviceAccountFromEnv() {
  const file = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!file) return null;
  try {
    return parseServiceAccount(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.warn('[Credentials] GOOGLE_APPLICATION_CREDENTIALS ignored:', error.message);
    return null;
  }
}

export function getVertexConfig() {
  const store = readStore();
  const serviceAccount = store.serviceAccountJson
    ? parseServiceAccount(store.serviceAccountJson)
    : serviceAccountFromEnv();
  const given = readServerKeys();
  const project = (store.gcpProjectId || given.gcpProjectId || process.env.GEMINI_PROJECT || serviceAccount?.project_id || '').trim();
  // A Vertex API key is used only against the Mumbai regional endpoint of this project.
  const apiKey = (store.geminiApiKey || given.geminiApiKey || process.env.GEMINI_API_KEY || '').trim();
  return { project, location: VERTEX_LOCATION, serviceAccount, apiKey };
}

export function getSarvamApiKey() {
  return (readStore().sarvamApiKey || readServerKeys().sarvamApiKey || process.env.SARVAM_API_KEY || '').trim();
}

export function getCredentialsStatus() {
  const store = readStore();
  let serviceAccountEmail = null;
  let serviceAccountSource = null;
  try {
    const { serviceAccount } = getVertexConfig();
    serviceAccountEmail = serviceAccount?.client_email ?? null;
    serviceAccountSource = store.serviceAccountJson ? 'settings' : serviceAccount ? 'environment' : null;
  } catch {
    serviceAccountSource = 'invalid';
  }
  const sarvamKey = getSarvamApiKey();
  const given = readServerKeys();
  const geminiKey = getVertexConfig().apiKey;
  return {
    geminiKeySet: Boolean(geminiKey),
    geminiKeyHint: geminiKey ? `…${geminiKey.slice(-4)}` : null,
    geminiKeySource: sourceOf(store.geminiApiKey, given.geminiApiKey, process.env.GEMINI_API_KEY),
    sarvamKeySource: sourceOf(store.sarvamApiKey, given.sarvamApiKey, process.env.SARVAM_API_KEY),
    keysFromVantage: Object.keys(given).length > 0,
    location: VERTEX_LOCATION,
    gcpProjectId: getVertexConfig().project || null,
    serviceAccountEmail,
    serviceAccountSource,
    sarvamKeySet: Boolean(sarvamKey),
    sarvamKeyHint: sarvamKey ? `…${sarvamKey.slice(-4)}` : null,
    secureStorageAvailable: safeStorage.isEncryptionAvailable(),
  };
}

/**
 * Patch semantics: undefined = leave unchanged, '' = clear, value = set.
 */
export function updateCredentials({ gcpProjectId, serviceAccountJson, sarvamApiKey, geminiApiKey } = {}) {
  const next = { ...readStore() };
  if (typeof serviceAccountJson === 'string') {
    if (serviceAccountJson.trim()) {
      const parsed = parseServiceAccount(serviceAccountJson.trim());
      next.serviceAccountJson = serviceAccountJson.trim();
      if (!next.gcpProjectId && parsed.project_id) next.gcpProjectId = parsed.project_id;
    } else {
      delete next.serviceAccountJson;
    }
  }
  if (typeof gcpProjectId === 'string') {
    if (gcpProjectId.trim()) next.gcpProjectId = gcpProjectId.trim();
    else delete next.gcpProjectId;
  }
  if (typeof geminiApiKey === 'string') {
    if (geminiApiKey.trim()) next.geminiApiKey = geminiApiKey.trim();
    else delete next.geminiApiKey;
  }
  if (typeof sarvamApiKey === 'string') {
    if (sarvamApiKey.trim()) next.sarvamApiKey = sarvamApiKey.trim();
    else delete next.sarvamApiKey;
  }
  writeStore(next);
  return getCredentialsStatus();
}


// ── Connection to Vantage ────────────────────────────────────────────────────
// This Mac's own key for Vantage is a secret: kept here, encrypted, never sent to the renderer.
export function getSyncConnection() {
  const link = readStore().vantage;
  return link?.baseUrl && link?.token ? { ...link } : null;
}

export function setSyncConnection(connection) {
  const next = { ...readStore() };
  if (connection) {
    next.vantage = {
      baseUrl: connection.baseUrl,
      token: connection.token,
      deviceId: connection.deviceId ?? null,
      deviceName: connection.deviceName ?? null,
      connectedAt: connection.connectedAt ?? new Date().toISOString(),
      mode: connection.mode, // 'ask' after each meeting, or 'always' for those after alwaysSince
      alwaysSince: connection.alwaysSince ?? null,
    };
  } else {
    delete next.vantage;
  }
  writeStore(next);
}
