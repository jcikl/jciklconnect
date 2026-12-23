import { db, hasAdminCredentials } from '../lib/firebaseAdmin.mjs';
import { syncJciMalaysiaProjects } from '../lib/jciMalaysiaProjectSync.mjs';

/** Scheduled separately from the manual background endpoint: Netlify scheduled functions cannot accept URL requests. */
export default async () => {
  if (!hasAdminCredentials) {
    console.error('[jci-malaysia-project-sync] Missing Firebase Admin credentials');
    return new Response(null, { status: 500 });
  }
  try {
    await syncJciMalaysiaProjects({ db, actor: 'scheduler:jci-malaysia-project-sync', mode: 'scheduled' });
    return new Response(null, { status: 204 });
  } catch (error) {
    console.error('[jci-malaysia-project-sync] scheduled run failed', { message: error?.message });
    return new Response(null, { status: 502 });
  }
};

// 00:00 Asia/Kuala_Lumpur = 16:00 UTC on the preceding day.
export const config = { background: true, schedule: '0 16 * * *' };
