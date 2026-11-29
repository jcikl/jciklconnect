import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { buildZoomWebhookBooking, normalizeZoomEmail } from '../lib/zoomWebhook.mjs';

if (!getApps().length) {
  initializeApp({
    credential: cert({
      projectId: process.env.FIREBASE_ADMIN_PROJECT_ID,
      clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_ADMIN_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
}

const db = getFirestore();
const ZOOM_BOOKINGS = 'zoomBookings';

async function requireBoardCaller(req) {
  const authHeader = req.headers.get('authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) return { error: Response.json({ error: 'Unauthorized' }, { status: 401 }) };
  try {
    const decoded = await getAuth().verifyIdToken(authHeader.slice(7));
    const caller = await db.collection('members').doc(decoded.uid).get();
    if (!['BOARD', 'ADMIN', 'SUPER_ADMIN'].includes(caller.data()?.role)) return { error: Response.json({ error: 'Forbidden' }, { status: 403 }) };
    return { uid: decoded.uid };
  } catch {
    return { error: Response.json({ error: 'Unauthorized' }, { status: 401 }) };
  }
}

async function getZoomToken() {
  const credentials = Buffer.from(`${process.env.ZOOM_CLIENT_ID}:${process.env.ZOOM_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${process.env.ZOOM_ACCOUNT_ID}`, {
    method: 'POST', headers: { Authorization: `Basic ${credentials}` },
  });
  if (!res.ok) throw new Error(`Zoom OAuth failed: ${res.status}`);
  return (await res.json()).access_token;
}

async function findMemberByZoomHostEmail(hostEmail) {
  if (!hostEmail) return null;
  const members = db.collection('members');
  const contact = await members.where('contact.email', '==', hostEmail).limit(2).get();
  if (contact.size === 1) return { id: contact.docs[0].id, ...contact.docs[0].data() };
  if (contact.size > 1) return null;
  const legacy = await members.where('email', '==', hostEmail).limit(2).get();
  return legacy.size === 1 ? { id: legacy.docs[0].id, ...legacy.docs[0].data() } : null;
}

async function findExistingBooking(zoomMeetingId) {
  const canonical = db.collection(ZOOM_BOOKINGS).doc(String(zoomMeetingId));
  const canonicalSnap = await canonical.get();
  if (canonicalSnap.exists) return { ref: canonical };
  const legacy = await db.collection(ZOOM_BOOKINGS).where('zoomMeetingId', '==', zoomMeetingId).limit(1).get();
  return legacy.empty ? null : { ref: legacy.docs[0].ref };
}

async function listScheduledMeetings(token) {
  const host = encodeURIComponent(process.env.ZOOM_HOST_USER_ID ?? '');
  if (!host) throw new Error('ZOOM_HOST_USER_ID is not configured');
  const meetings = [];
  let nextPageToken = '';
  do {
    const query = new URLSearchParams({ type: 'scheduled', page_size: '100' });
    if (nextPageToken) query.set('next_page_token', nextPageToken);
    const res = await fetch(`https://api.zoom.us/v2/users/${host}/meetings?${query}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Zoom meeting list failed: ${res.status}`);
    const page = await res.json();
    meetings.push(...(Array.isArray(page.meetings) ? page.meetings : []));
    nextPageToken = page.next_page_token || '';
  } while (nextPageToken);
  return meetings;
}

async function getMeetingDetails(token, meetingId) {
  const res = await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(meetingId)}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Zoom meeting ${meetingId} lookup failed: ${res.status}`);
  return res.json();
}

export default async req => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  const caller = await requireBoardCaller(req);
  if (caller.error) return caller.error;

  try {
    const token = await getZoomToken();
    const meetings = await listScheduledMeetings(token);
    let created = 0;
    let updated = 0;
    let skipped = 0;
    let batch = db.batch();
    let batchSize = 0;

    const commitBatch = async () => {
      if (!batchSize) return;
      await batch.commit();
      batch = db.batch();
      batchSize = 0;
    };

    for (const summary of meetings) {
      const meeting = await getMeetingDetails(token, summary.id);
      const zoomMeetingId = Number(meeting.id);
      const member = await findMemberByZoomHostEmail(normalizeZoomEmail(meeting.host_email));
      const syncedAt = new Date().toISOString();
      const booking = buildZoomWebhookBooking(meeting, member, syncedAt, 'zoom-sync');
      if (!booking || !Number.isSafeInteger(zoomMeetingId)) { skipped += 1; continue; }

      const existing = await findExistingBooking(zoomMeetingId);
      if (existing) {
        batch.update(existing.ref, {
          topic: booking.topic, startTime: booking.startTime, duration: booking.duration,
          zoomJoinUrl: booking.zoomJoinUrl, zoomPassword: booking.zoomPassword,
          zoomHostId: booking.zoomHostId, zoomHostEmail: booking.zoomHostEmail,
          lastSyncedAt: syncedAt,
        });
        updated += 1;
      } else {
        // A real-time webhook can arrive while this historical import is running.
        // Merge makes that harmless instead of failing the entire batch on an
        // already-created deterministic meeting record.
        batch.set(db.collection(ZOOM_BOOKINGS).doc(String(zoomMeetingId)), { ...booking, lastSyncedAt: syncedAt }, { merge: true });
        created += 1;
      }

      batchSize += 1;
      if (batchSize >= 450) await commitBatch();
    }

    await commitBatch();

    return Response.json({ created, updated, skipped, total: meetings.length });
  } catch (error) {
    console.error('[zoom-sync-meetings] failed', error);
    return Response.json({ error: 'Failed to synchronize Zoom meetings' }, { status: 500 });
  }
};
