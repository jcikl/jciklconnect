import { auth, db, hasAdminCredentials } from '../lib/firebaseAdmin.mjs';
import { syncJciMalaysiaProjects } from '../lib/jciMalaysiaProjectSync.mjs';

const ALLOWED_ROLES = new Set(['BOARD', 'ADMIN', 'SUPER_ADMIN']);
async function requireProjectManager(req) {
  const header = req.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) return null;
  try { const decoded = await auth.verifyIdToken(header.slice(7)); const member = await db.collection('members').doc(decoded.uid).get(); return ALLOWED_ROLES.has(member.data()?.role) ? decoded.uid : null; } catch { return null; }
}
export default async (req, context) => {
  if (!hasAdminCredentials) return Response.json({ error: 'Missing Firebase Admin credentials' }, { status: 500 });
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  const actor = await requireProjectManager(req);
  if (!actor) return Response.json({ error: 'Forbidden' }, { status: 403 });
  let retryRunId;
  try {
    const body = await req.json().catch(() => ({}));
    retryRunId = typeof body?.retryRunId === 'string' && body.retryRunId.trim() ? body.retryRunId.trim() : undefined;
  } catch {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }
  try { return Response.json(await syncJciMalaysiaProjects({ db, actor, mode: 'manual', retryRunId }), { status: 202 }); }
  catch (error) { console.error('[jci-malaysia-project-sync] failed', { message: error?.message }); return Response.json({ error: 'JCI Malaysia project sync failed' }, { status: 502 }); }
};
export const config = { background: true };
