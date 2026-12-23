/** Starts the administrator-authorized JCI Malaysia Roadmap project sync. */
import { getAuth } from 'firebase/auth';
import { isDevMode } from '../utils/devMode';
import { errorLoggingService } from './errorLoggingService';

export interface JciMalaysiaProjectSyncResult { runId?: string; source?: number; created?: number; updated?: number; unchanged?: number; failed?: number; }
export type JciMalaysiaProjectSyncStatus = 'queued' | 'running' | 'completed' | 'completed_with_errors' | 'failed' | 'cancelled';
export type JciMalaysiaProjectSyncPhase = 'queued' | 'loading_list' | 'loading_details' | 'loading_media' | 'comparing' | 'applying' | 'finalizing';

export interface JciMalaysiaProjectSyncRun {
  id: string;
  source: 'jci-malaysia-roadmap';
  mode: 'manual' | 'scheduled' | 'retry';
  actor: string;
  status: JciMalaysiaProjectSyncStatus;
  phase: JciMalaysiaProjectSyncPhase;
  total: number;
  processed: number;
  progressPercent: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  retryOf?: string;
  errorCode?: string;
  errorSummary?: string;
}
/** Client gateway for the scheduled/server-side JCI Malaysia Roadmap project sync. */
export class JciMalaysiaProjectSyncService {
  static async start(retryRunId?: string): Promise<JciMalaysiaProjectSyncResult> {
    if (isDevMode()) return { runId: 'mock-jci-project-sync', source: 2, created: 1, updated: 1, unchanged: 0, failed: 0 };
    try {
      const token = await getAuth().currentUser?.getIdToken(); if (!token) throw new Error('Not signed in');
      const response = await fetch('/.netlify/functions/jci-malaysia-project-sync-background', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(retryRunId ? { retryRunId } : {}),
      });
      const body = await response.json().catch(() => ({})); if (!response.ok) throw new Error(body?.error || `Sync failed (${response.status})`);
      return body as JciMalaysiaProjectSyncResult;
    } catch (error) { errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'JciMalaysiaProjectSyncService.start' }); throw error; }
  }

  static async cancel(runId: string): Promise<void> {
    if (isDevMode()) return;
    try {
      const token = await getAuth().currentUser?.getIdToken(); if (!token) throw new Error('Not signed in');
      const response = await fetch('/.netlify/functions/jci-malaysia-project-sync-cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ runId }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.error || `Could not stop sync (${response.status})`);
    } catch (error) { errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'JciMalaysiaProjectSyncService.cancel' }); throw error; }
  }
}
