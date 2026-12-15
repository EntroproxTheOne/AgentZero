import { useEffect, useRef, useState } from 'react';
import { Cloud, Laptop } from 'lucide-react';
import type { SyncNowResult, SyncStatus } from '../types/meeting';
import { useSyncStatus } from '../hooks/useSyncStatus';

const choose = (dbIds: number[], choice: 'sync' | 'local') => window.electronAPI.chooseSync({ dbIds, choice });

/** In the meeting list: where this meeting is, in words. Nothing when this Mac is not connected. */
export function MeetingSyncChip({ status, dbId }: { status: SyncStatus; dbId: number }) {
  const entry = status.connected ? status.meetings[dbId] : undefined;
  if (!entry || entry.state === 'waiting') return null;
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  if (entry.state === 'undecided') {
    return (
      <span className="meeting-chip" onClick={stop}>
        Sync this meeting?
        <button type="button" className="mc-inline-btn sync-choice-btn" onClick={() => void choose([dbId], 'sync')}>Yes</button>
        <button type="button" className="mc-inline-btn sync-choice-btn" onClick={() => void choose([dbId], 'local')}>Keep on this Mac</button>
      </span>
    );
  }
  if (entry.state === 'local') return <span className="meeting-chip meeting-chip-muted"><Laptop size={12} /> Only on this Mac</span>;
  if (entry.state === 'error') {
    return (
      <span className="meeting-chip meeting-chip-error" title={entry.error ?? ''} onClick={stop}>
        Not synced
        <button type="button" className="mc-inline-btn" onClick={() => void window.electronAPI.syncNow()}>Try now</button>
      </span>
    );
  }
  const text = entry.state === 'synced' ? 'Synced' : status.offline ? 'Syncs when online' : 'Syncing';
  return <span className="meeting-chip meeting-chip-muted"><span className={`sync-dot sync-dot-${entry.state === 'pending' && status.offline ? 'idle' : entry.state}`} /> {text}</span>;
}

/** On the meeting itself: the question after it ends, and later a way to change the answer. */
export function MeetingSyncBar({ dbId }: { dbId: number }) {
  const status = useSyncStatus();
  const [error, setError] = useState('');
  const entry = status.connected ? status.meetings[dbId] : undefined;
  if (!entry) return null;
  const answer = async (choice: 'sync' | 'local') => {
    setError('');
    const res = await choose([dbId], choice).catch((e: Error) => ({ success: false as const, error: e.message }));
    if (!res.success) setError(res.error);
  };
  const takeBack = () => {
    if (window.confirm('Keep this meeting only on this Mac? It is removed from Vantage. Other Macs that already have it keep their copy, and anything already saved to a client stays there.')) void answer('local');
  };
  let body: React.ReactNode;
  if (entry.state === 'undecided') {
    body = (
      <>
        <span className="sync-bar-text"><strong>Sync this meeting?</strong> Yes puts it in Vantage, on your other Macs and on your phone. Otherwise it never leaves this Mac.</span>
        <button type="button" className="setting-save-btn" onClick={() => void answer('sync')}><Cloud size={14} /> Yes, sync it</button>
        <button type="button" className="setting-secondary-btn" onClick={() => void answer('local')}>Keep on this Mac</button>
      </>
    );
  } else if (entry.state === 'local') {
    body = <><Laptop size={14} /><span className="sync-bar-text">Only on this Mac.</span><button type="button" className="setting-link-btn" onClick={() => void answer('sync')}>Sync it</button></>;
  } else if (entry.state === 'waiting') {
    body = <span className="sync-bar-text">You can choose whether to sync this meeting once its record is ready.</span>;
  } else {
    const text = entry.state === 'synced' ? 'In step with Vantage and your other Macs.'
      : entry.state === 'error' ? `Not synced yet: ${entry.error ?? 'something went wrong.'} It keeps trying by itself.`
        : status.offline ? 'Syncs when Vantage can be reached.' : 'Syncing.';
    body = <><span className={`sync-dot sync-dot-${entry.state}`} /><span className="sync-bar-text">{text}</span><button type="button" className="setting-link-btn" onClick={takeBack}>Keep only on this Mac</button></>;
  }
  return <div className={`sync-bar ${entry.state === 'undecided' ? 'sync-bar-ask' : ''}`}>{body}{error && <span className="sync-settings-error">{error}</span>}</div>;
}

function summaryOf(status: SyncStatus): { look: string; text: string; title: string } {
  const { counts, incoming } = status;
  const left = counts.syncing + counts.pending + incoming.total;
  switch (status.overall) {
    case 'syncing':
      return { look: 'syncing', text: left ? `Syncing ${left}` : 'Checking', title: `${left} ${left === 1 ? 'meeting' : 'meetings'} on the way. Click to check now.` };
    case 'offline':
      return { look: 'idle', text: 'Offline', title: 'Vantage cannot be reached. Everything works as normal and syncs later. Click to try now.' };
    case 'error':
      return { look: 'error', text: 'Sync problem', title: `${status.serverError ?? 'Some meetings are not in step yet.'} It keeps trying by itself. Click to try now.` };
    default:
      if (counts.undecided) return { look: 'idle', text: `${counts.undecided} to choose`, title: `${counts.undecided === 1 ? 'One meeting waits' : `${counts.undecided} meetings wait`} for you to say whether to sync. Everything else is in step.` };
      return { look: 'synced', text: 'Synced', title: `${status.lastSyncedAt ? `Last change ${new Date(status.lastSyncedAt).toLocaleString()}. ` : ''}Click to check now.` };
  }
}

/** The title-bar indicator. Clicking it syncs now; the answer is in the tooltip. */
export function SyncSummary({ status }: { status: SyncStatus }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncNowResult | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (!status.connected) return null;
  const check = async () => {
    if (busy) return;
    setBusy(true);
    setResult(null);
    const answer = await window.electronAPI.syncNow().catch((error: Error) => ({ ok: false, message: error.message }));
    setResult(answer);
    setBusy(false);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setResult(null), 6000);
  };
  const base = summaryOf(status);
  const look = busy ? 'syncing' : result ? (result.ok ? 'synced' : base.look) : base.look;
  const text = busy ? 'Checking' : result ? (result.ok ? 'All in step' : 'Not in step yet') : base.text;
  const title = result ? result.message : base.title;
  return (
    <button type="button" className={`sync-summary sync-summary-${look}`} title={title} aria-label={`${text}. ${title}`} onClick={() => void check()}>
      <span className={`sync-dot sync-dot-${look}`} />
      <span>{text}</span>
    </button>
  );
}
