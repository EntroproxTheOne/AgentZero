import { useEffect, useState } from 'react';
import { CloudUpload, RefreshCw } from 'lucide-react';
import type { SyncDevice, SyncMode, SyncNowResult } from '../types/meeting';
import { useSyncStatus } from '../hooks/useSyncStatus';
import { SyncSummary } from './SyncDot';

const MODES: { value: SyncMode; title: string; sub: string }[] = [
  { value: 'ask', title: 'Ask me after each meeting', sub: 'Nothing leaves this Mac until you say yes to that meeting.' },
  { value: 'always', title: 'Always sync', sub: 'Every new meeting syncs by itself. You can still keep one on this Mac afterwards.' },
];

function ModeChoice({ value, onChange }: { value: SyncMode | null; onChange: (mode: SyncMode) => void }) {
  return (
    <fieldset className="sync-modes">
      <legend className="setting-label">New meetings</legend>
      {MODES.map((m) => (
        <label key={m.value} className="sync-mode">
          <input type="radio" name="sync-mode" checked={value === m.value} onChange={() => onChange(m.value)} />
          <span><span className="settings-toggle-title">{m.title}</span><span className="settings-toggle-sub">{m.sub}</span></span>
        </label>
      ))}
    </fieldset>
  );
}

/** Settings card: connect this Mac to Vantage, choose what syncs, and see where things stand. */
export default function SyncSettings() {
  const status = useSyncStatus();
  const [device, setDevice] = useState<SyncDevice | null>(null);
  const [link, setLink] = useState('');
  const [mode, setMode] = useState<SyncMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<SyncNowResult | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    void window.electronAPI?.getSyncStatus().then((r) => setDevice(r.device)).catch(() => {});
  }, [status.connected]);

  const connect = async () => {
    if (!link.trim() || !mode) return;
    setBusy(true);
    setMessage(null);
    const res = await window.electronAPI.connectSync({ link: link.trim(), mode }).catch((error: Error) => ({ success: false as const, error: error.message }));
    setBusy(false);
    if (res.success) {
      setDevice(res.value);
      setLink('');
      setMessage({ kind: 'ok', text: 'Connected. Meetings from your other Macs arrive here now.' });
    } else setMessage({ kind: 'error', text: res.error });
  };
  const disconnect = async () => {
    if (!window.confirm('Disconnect this Mac from Vantage? It keeps all its meetings and goes on recording and writing minutes. What is already in Vantage stays there.')) return;
    await window.electronAPI.disconnectSync();
    setDevice(null);
    setResult(null);
    setMode(null);
    setMessage({ kind: 'ok', text: 'Disconnected. Everything on this Mac still works.' });
  };
  const syncNow = async () => {
    setChecking(true);
    setResult(null);
    setResult(await window.electronAPI.syncNow().catch((error: Error) => ({ ok: false, message: error.message })));
    setChecking(false);
  };
  const changeMode = async (next: SyncMode) => {
    const res = await window.electronAPI.setSyncMode({ mode: next });
    if (res.success) setDevice(res.value);
    else setMessage({ kind: 'error', text: res.error });
  };

  const { counts } = status;
  const undecided = Object.entries(status.meetings).filter(([, m]) => m.state === 'undecided').map(([id]) => Number(id));
  const syncOlder = async () => {
    if (window.confirm(`Sync ${undecided.length === 1 ? 'this 1 meeting' : `all ${undecided.length} of these meetings`}? They go to Vantage, your other Macs and your phone.`)) await window.electronAPI.chooseSync({ dbIds: undecided, choice: 'sync' });
  };

  return (
    <div className="settings-card">
      <div className="settings-card-header">
        <CloudUpload size={18} className="settings-card-icon" />
        <h4 className="settings-card-title">Vantage</h4>
        {status.connected && <span className="settings-card-header-end"><SyncSummary status={status} /></span>}
      </div>
      <div className="settings-card-body">
        {!status.connected ? (
          <>
            {status.removedNotice && <p className="sync-result sync-result-no">{status.removedNotice}</p>}
            <p className="settings-toggle-sub">
              Connect this Mac to have the meetings you choose on all your Macs and on your phone. Connecting also sets up transcription and minutes, so there are no keys to type.
              Everything keeps working on this Mac without it. Screen video is never synced.
            </p>
            <ModeChoice value={mode} onChange={setMode} />
            <div className="setting-row">
              <label className="setting-label" htmlFor="sync-link">Link from Vantage</label>
              <div className="settings-inline">
                <input id="sync-link" type="text" className="setting-input" placeholder="https://…/connect-mac#…" value={link} onChange={(e) => setLink(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void connect(); }} autoComplete="off" spellCheck={false} />
                <button className="setting-save-btn" onClick={() => void connect()} disabled={busy || !link.trim() || !mode}>{busy ? 'Connecting' : 'Connect'}</button>
              </div>
              <span className="settings-toggle-sub">In Vantage, open Meetings, then My Macs, and press Connect my Mac. The link works once.{link.trim() && !mode ? ' Choose how new meetings are handled above first.' : ''}</span>
            </div>
          </>
        ) : (
          <>
            <dl className="settings-facts">
              <div><dt>In step</dt><dd>{counts.synced} {counts.synced === 1 ? 'meeting' : 'meetings'}</dd></div>
              <div><dt>On the way</dt><dd>{counts.pending + counts.error + counts.syncing + status.incoming.total}</dd></div>
              <div><dt>Only on this Mac</dt><dd>{counts.local}</dd></div>
              <div><dt>Connected to</dt><dd>{device?.server ?? status.server}</dd></div>
              {device?.deviceName && <div><dt>This Mac</dt><dd>{device.deviceName}</dd></div>}
            </dl>
            <ModeChoice value={device?.mode ?? status.mode} onChange={(next) => void changeMode(next)} />
            {undecided.length > 0 && (
              <div className="settings-inline sync-older">
                <span className="settings-toggle-sub">{undecided.length === 1 ? '1 meeting is' : `${undecided.length} meetings are`} waiting for your choice. Answer on each one in the list, or sync them together.</span>
                <button className="setting-secondary-btn" onClick={() => void syncOlder()}>Sync {undecided.length === 1 ? 'it' : 'them all'}</button>
              </div>
            )}
            <div className="settings-actions-row">
              <button className="setting-save-btn" onClick={() => void syncNow()} disabled={checking}><RefreshCw size={14} className={checking ? 'spin' : undefined} /> {checking ? 'Syncing' : 'Sync now'}</button>
              <button className="setting-secondary-btn" onClick={() => void disconnect()}>Disconnect</button>
            </div>
            {result && <div className={`sync-result ${result.ok ? 'sync-result-ok' : 'sync-result-no'}`} role="status">{result.message}</div>}
          </>
        )}
        {message && <span className={message.kind === 'ok' ? 'settings-provider-saved' : 'settings-toggle-sub sync-settings-error'}>{message.text}</span>}
      </div>
    </div>
  );
}
