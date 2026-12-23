import { useCallback, useEffect, useMemo, useState } from 'react';
import { collection, limit, onSnapshot, orderBy, query } from 'firebase/firestore';
import { db } from '../config/firebase';
import {
  JciMalaysiaProjectSyncRun,
  JciMalaysiaProjectSyncService,
} from '../services/jciMalaysiaProjectSyncService';

const RUNS_COLLECTION = 'jciMalaysiaProjectSyncRuns';
const ACTIVE_STATUSES = new Set(['queued', 'running']);

/** Subscribes to durable JCI Malaysia project-sync runs, so state survives page refreshes. */
export function useJciMalaysiaProjectSync(enabled: boolean) {
  const [runs, setRuns] = useState<JciMalaysiaProjectSyncRun[]>([]);
  const [loading, setLoading] = useState(enabled);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      setRuns([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const runQuery = query(collection(db, RUNS_COLLECTION), orderBy('startedAt', 'desc'), limit(10));
    return onSnapshot(runQuery, snapshot => {
      setRuns(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as JciMalaysiaProjectSyncRun)));
      setLoading(false);
      setError(null);
    }, () => {
      setLoading(false);
      setError('Could not load JCI Malaysia sync status.');
    });
  }, [enabled]);

  const start = useCallback(async (retryRunId?: string) => {
    setStarting(true);
    try {
      await JciMalaysiaProjectSyncService.start(retryRunId);
    } finally {
      setStarting(false);
    }
  }, []);

  const cancel = useCallback(async (runId: string) => {
    setStarting(true);
    try {
      await JciMalaysiaProjectSyncService.cancel(runId);
    } finally {
      setStarting(false);
    }
  }, []);

  const activeRun = useMemo(() => runs.find(run => ACTIVE_STATUSES.has(run.status)) ?? null, [runs]);
  return { runs, latestRun: runs[0] ?? null, activeRun, loading, starting, error, start, cancel };
}
