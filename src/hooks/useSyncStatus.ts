import { useEffect, useState } from 'react';
import type { SyncStatus } from '../types/meeting';

const OFF: SyncStatus = {
  connected: false,
  mode: null,
  server: null,
  overall: 'off',
  offline: false,
  serverError: null,
  counts: { synced: 0, syncing: 0, pending: 0, waiting: 0, error: 0, undecided: 0, local: 0, total: 0 },
  incoming: { total: 0, failed: 0 },
  meetings: {},
  lastSyncedAt: null,
};

/** Live sync status from the main process (one subscription per component). */
export function useSyncStatus(): SyncStatus {
  const [status, setStatus] = useState<SyncStatus>(OFF);
  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.getSyncStatus) return undefined;
    let alive = true;
    void api.getSyncStatus().then((r) => { if (alive) setStatus(r.status); }).catch(() => {});
    const off = api.onSyncStatus((next) => setStatus(next));
    return () => {
      alive = false;
      off();
    };
  }, []);
  return status;
}
