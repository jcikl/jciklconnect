/** Starts the administrator-authorized JCI Malaysia Roadmap project sync. */
import { getAuth } from 'firebase/auth';
import { isDevMode } from '../utils/devMode';
import { errorLoggingService } from './errorLoggingService';
import { ProjectsService } from './projectsService';

export interface JciMalaysiaProjectSyncResult { runId?: string; source?: number; created?: number; updated?: number; unchanged?: number; failed?: number; }
/** Client gateway for the scheduled/server-side JCI Malaysia Roadmap project sync. */
export class JciMalaysiaProjectSyncService {
  static async start(): Promise<JciMalaysiaProjectSyncResult> {
    if (isDevMode()) return { runId: 'mock-jci-project-sync', source: 2, created: 1, updated: 1, unchanged: 0, failed: 0 };
    try {
      const token = await getAuth().currentUser?.getIdToken(); if (!token) throw new Error('Not signed in');
      const response = await fetch('/.netlify/functions/jci-malaysia-project-sync-background', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const body = await response.json().catch(() => ({})); if (!response.ok) throw new Error(body?.error || `Sync failed (${response.status})`);
      ProjectsService.invalidateProjectsCache(); return body as JciMalaysiaProjectSyncResult;
    } catch (error) { errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'JciMalaysiaProjectSyncService.start' }); throw error; }
  }
}
