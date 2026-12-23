import { auth, db, hasAdminCredentials } from '../lib/firebaseAdmin.mjs';
import { Timestamp } from 'firebase-admin/firestore';

const ALLOWED_ROLES = new Set(['BOARD', 'ADMIN', 'SUPER_ADMIN']);
const ACTIVE_STATUSES = new Set(['queued', 'running']);

async function requireProjectManager(req) {
  const header = req.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) return null;
  try {
    const decoded = await auth.verifyIdToken(header.slice(7));
    const member = await db.collection('members').doc(decoded.uid).get();
    return ALLOWED_ROLES.has(member.data()?.role) ? decoded.uid : null;
  } catch { return null; }
}

/** Requests cooperative cancellation; the running background job checks this status before further work. */
export default async req => {
  if (!hasAdminCredentials) return Response.json({ error: 'Missing Firebase Admin credentials' }, { status: 500 });
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  const actor = await requireProjectManager(req);
  if (!actor) return Response.json({ error: 'Forbidden' }, { status: 403 });
  const { runId } = await req.json().catch(() => ({}));
  if (typeof runId !== 'string' || !runId.trim()) return Response.json({ error: 'A sync run is required' }, { status: 400 });

  const runRef = db.collection('jciMalaysiaProjectSyncRuns').doc(runId.trim());
  const run = await runRef.get();
  if (!run.exists || run.data()?.source !== 'jci-malaysia-roadmap') return Response.json({ error: 'Sync run not found' }, { status: 404 });
  if (!ACTIVE_STATUSES.has(run.data()?.status)) return Response.json({ error: 'This sync run has already finished' }, { status: 409 });

  const stoppedAt = new Date().toISOString();
  await runRef.update({
    status: 'cancelled', phase: 'finalizing', completedAt: stoppedAt, updatedAt: stoppedAt,
    cancelledBy: actor, errorCode: 'cancelled', errorSummary: 'Stopped by a board or administrator.',
  });
  await db.collection('auditLog').add({
    action: 'jci_malaysia_project_sync_cancelled', targetCollection: 'jciMalaysiaProjectSyncRuns', targetId: runRef.id,
    performedBy: actor, createdAt: Timestamp.now(), metadata: { source: 'jci-malaysia-roadmap' },
  });
  return Response.json({ runId: runRef.id, status: 'cancelled' });
};
