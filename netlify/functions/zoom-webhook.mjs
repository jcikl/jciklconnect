import { createHmac } from 'node:crypto';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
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

async function findMemberByZoomHostEmail(hostEmail) {
  if (!hostEmail) return null;
  const members = db.collection('members');
  const contactMatch = await members.where('contact.email', '==', hostEmail).limit(2).get();
  if (contactMatch.size === 1) return { id: contactMatch.docs[0].id, ...contactMatch.docs[0].data() };
  if (contactMatch.size > 1) return null;

  const legacyMatch = await members.where('email', '==', hostEmail).limit(2).get();
  return legacyMatch.size === 1 ? { id: legacyMatch.docs[0].id, ...legacyMatch.docs[0].data() } : null;
}

async function createBookingForZoomMeeting(meeting) {
  const zoomMeetingId = Number(meeting?.id);
  if (!Number.isSafeInteger(zoomMeetingId) || zoomMeetingId <= 0) return;

  // New webhook records use the Zoom meeting ID as a deterministic key. The
  // legacy lookup prevents duplicate records for meetings created before this rule.
  const bookingRef = db.collection(ZOOM_BOOKINGS).doc(String(zoomMeetingId));
  if ((await bookingRef.get()).exists) return;
  const legacy = await db.collection(ZOOM_BOOKINGS).where('zoomMeetingId', '==', zoomMeetingId).limit(1).get();
  if (!legacy.empty) return;

  const member = await findMemberByZoomHostEmail(normalizeZoomEmail(meeting?.host_email));
  const booking = buildZoomWebhookBooking(meeting, member);
  if (!booking) {
    console.warn('[zoom-webhook] Ignoring meeting.created without a usable schedule', { zoomMeetingId });
    return;
  }

  try {
    await bookingRef.create(booking);
  } catch (error) {
    // Zoom retries deliveries. A concurrent successful request is equivalent to success.
    if (error?.code !== 6 && error?.code !== 'already-exists') throw error;
  }
}

function verifySignature(secret, timestamp, body, signature) {
  const message = `v0:${timestamp}:${body}`;
  const expected = 'v0=' + createHmac('sha256', secret).update(message).digest('hex');
  return expected === signature;
}

export default async (req, context) => {
  let bodyText;
  try {
    bodyText = await req.text();
  } catch {
    return new Response('Failed to read body', { status: 400 });
  }

  // Zoom URL validation challenge (sent when registering the webhook endpoint)
  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    return new Response('Invalid JSON', { status: 400 });
  }

  if (payload.event === 'endpoint.url_validation') {
    try {
      const { plainToken } = payload.payload;
      const secret = process.env.ZOOM_WEBHOOK_SECRET_TOKEN;
      if (!secret) return new Response('ZOOM_WEBHOOK_SECRET_TOKEN not configured', { status: 500 });
      const encryptedToken = createHmac('sha256', secret).update(plainToken).digest('hex');
      return new Response(JSON.stringify({ plainToken, encryptedToken }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (err) {
      return new Response(`Validation error: ${err.message}`, { status: 500 });
    }
  }

  // Verify signature for all other events
  const secret = process.env.ZOOM_WEBHOOK_SECRET_TOKEN;
  if (!secret) {
    console.error('[zoom-webhook] ZOOM_WEBHOOK_SECRET_TOKEN is not configured');
    return new Response('Webhook secret not configured', { status: 500 });
  }
  const timestamp = req.headers.get('x-zm-request-timestamp') ?? '';
  const signature = req.headers.get('x-zm-signature') ?? '';
  if (!verifySignature(secret, timestamp, bodyText, signature)) {
    return new Response('Unauthorized', { status: 401 });
  }

  const { event, payload: eventPayload } = payload;

  const obj = eventPayload?.object;
  const meetingId = obj?.id;
  if (!meetingId) return new Response('OK');

  if (event === 'meeting.created') {
    await createBookingForZoomMeeting(obj);
  }

  if (event === 'meeting.deleted' || event === 'meeting.ended') {
    const snap = await db.collection(ZOOM_BOOKINGS)
      .where('zoomMeetingId', '==', meetingId)
      .where('status', '==', 'confirmed')
      .limit(1).get();
    if (!snap.empty) await snap.docs[0].ref.update({ status: 'cancelled' });
  }

  if (event === 'meeting.recovered') {
    const snap = await db.collection(ZOOM_BOOKINGS)
      .where('zoomMeetingId', '==', meetingId)
      .where('status', '==', 'cancelled')
      .limit(1).get();
    if (!snap.empty) await snap.docs[0].ref.update({ status: 'confirmed' });
  }

  if (event === 'meeting.updated') {
    const snap = await db.collection(ZOOM_BOOKINGS)
      .where('zoomMeetingId', '==', meetingId)
      .limit(1).get();
    if (!snap.empty) {
      const updates = {};
      if (obj.topic) updates.topic = obj.topic;
      if (obj.start_time) updates.startTime = new Date(obj.start_time).toISOString();
      if (obj.duration) updates.duration = obj.duration;
      if (Object.keys(updates).length) await snap.docs[0].ref.update(updates);
    }
  }

  return new Response('OK');
};
