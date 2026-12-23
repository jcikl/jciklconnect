import React from 'react';
import { AlertTriangle, CheckCircle2, Clock, RefreshCw, RotateCcw, Square } from 'lucide-react';
import { Badge, Button, Card, ProgressBar } from '../../ui/Common';
import type { JciMalaysiaProjectSyncRun } from '../../../services/jciMalaysiaProjectSyncService';

interface ProjectsSyncStatusPanelProps {
  latestRun: JciMalaysiaProjectSyncRun | null;
  runs: JciMalaysiaProjectSyncRun[];
  loading: boolean;
  error: string | null;
  starting: boolean;
  onStart: () => void;
  onRetry: (runId: string) => void;
  onCancel: (runId: string) => void;
}

const phaseLabels: Record<JciMalaysiaProjectSyncRun['phase'], string> = {
  queued: 'Queued',
  loading_list: 'Loading activity list',
  loading_details: 'Loading activity details',
  loading_media: 'Loading public media',
  comparing: 'Comparing local records',
  applying: 'Applying updates',
  finalizing: 'Finalizing run',
};

const statusVariant = (status: JciMalaysiaProjectSyncRun['status']) => {
  if (status === 'completed') return 'success' as const;
  if (status === 'completed_with_errors') return 'warning' as const;
  if (status === 'failed') return 'error' as const;
  if (status === 'cancelled') return 'neutral' as const;
  return 'info' as const;
};

const statusLabel = (status: JciMalaysiaProjectSyncRun['status']) => ({
  queued: 'Queued', running: 'In progress', completed: 'Completed',
  completed_with_errors: 'Completed with errors', failed: 'Failed', cancelled: 'Stopped',
}[status]);

function displayDate(value?: string) {
  if (!value) return 'Not available';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Not available';
  return new Intl.DateTimeFormat('en-MY', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kuala_Lumpur' }).format(date);
}

/** Board/admin-only durable run status for the JCI Malaysia project importer. */
export const ProjectsSyncStatusPanel: React.FC<ProjectsSyncStatusPanelProps> = ({ latestRun, runs, loading, error, starting, onStart, onRetry, onCancel }) => {
  const active = latestRun?.status === 'queued' || latestRun?.status === 'running';
  const retryable = latestRun && (latestRun.status === 'failed' || latestRun.status === 'completed_with_errors') && latestRun.failed > 0;

  return (
    <Card
      className="mb-4"
      title="JCI Malaysia Roadmap sync"
      description="Live progress and recent results persist after refresh. External fields overwrite local values."
      action={<Button size="sm" variant="outline" onClick={onStart} disabled={loading || starting || active} isLoading={starting}><RefreshCw size={15} className="mr-1.5" />Sync now</Button>}
    >
      {error ? (
        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800"><AlertTriangle size={16} className="mt-0.5 shrink-0" />{error} Check the deployed Firestore rules, then refresh.</div>
      ) : loading ? (
        <div className="flex items-center gap-2 text-sm text-slate-500"><RefreshCw size={16} className="animate-spin" />Loading saved sync status…</div>
      ) : !latestRun ? (
        <div className="flex items-center gap-2 text-sm text-slate-500"><Clock size={16} />No sync has run yet.</div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Badge variant={statusVariant(latestRun.status)}>{statusLabel(latestRun.status)}</Badge>
              <span className="text-sm font-medium text-slate-700">{phaseLabels[latestRun.phase]}</span>
            </div>
            <span className="text-xs text-slate-500">Started {displayDate(latestRun.startedAt)}</span>
          </div>

          {active && <>
            <ProgressBar progress={latestRun.progressPercent ?? 0} label={latestRun.total ? `${latestRun.processed ?? 0} of ${latestRun.total} activities` : 'Preparing sync'} />
            <Button size="sm" variant="danger" disabled={starting} onClick={() => onCancel(latestRun.id)}><Square size={14} className="mr-1.5" />Stop this run</Button>
          </>}

          {!active && (
            <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
              <div className="rounded-lg bg-emerald-50 px-3 py-2 text-emerald-800"><strong>{latestRun.created}</strong> created</div>
              <div className="rounded-lg bg-sky-50 px-3 py-2 text-sky-800"><strong>{latestRun.updated}</strong> updated</div>
              <div className="rounded-lg bg-slate-100 px-3 py-2 text-slate-700"><strong>{latestRun.unchanged}</strong> unchanged</div>
              <div className="rounded-lg bg-slate-100 px-3 py-2 text-slate-700"><strong>{latestRun.skipped}</strong> skipped</div>
              <div className={`rounded-lg px-3 py-2 ${latestRun.failed ? 'bg-red-50 text-red-800' : 'bg-slate-100 text-slate-700'}`}><strong>{latestRun.failed}</strong> failed</div>
            </div>
          )}

          {latestRun.errorSummary && <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"><AlertTriangle size={16} className="mt-0.5 shrink-0" />{latestRun.errorSummary}</div>}

          {retryable && <Button size="sm" variant="outline" disabled={starting || active} onClick={() => onRetry(latestRun.id)}><RotateCcw size={15} className="mr-1.5" />Retry failed activities</Button>}
        </div>
      )}

      {runs.length > 1 && (
        <div className="mt-4 border-t border-slate-100 pt-3">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Recent runs</p>
          <div className="space-y-1.5">
            {runs.slice(1, 5).map(run => <div key={run.id} className="flex items-center justify-between gap-3 text-xs text-slate-600"><span className="truncate">{displayDate(run.startedAt)}</span><span>{run.created} created · {run.updated} updated · {run.failed} failed</span><Badge variant={statusVariant(run.status)}>{statusLabel(run.status)}</Badge>{(run.status === 'queued' || run.status === 'running') && <button type="button" className="text-red-600 hover:underline disabled:opacity-50" disabled={starting} onClick={() => onCancel(run.id)}>Stop</button>}</div>)}
          </div>
        </div>
      )}
      {latestRun?.status === 'completed' && <div className="mt-3 flex items-center gap-1.5 text-xs text-emerald-700"><CheckCircle2 size={14} />Finished {displayDate(latestRun.completedAt)}</div>}
    </Card>
  );
};
