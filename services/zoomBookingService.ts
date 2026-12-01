import { collection, updateDoc, doc, query, where, getDocs, orderBy, setDoc, writeBatch, onSnapshot } from 'firebase/firestore';
import { getAuth } from 'firebase/auth';
import { db } from '../config/firebase';
import { COLLECTIONS } from '../config/constants';
import { isDevMode } from '../utils/devMode';
import type { ZoomBooking, ZoomBookingCreateInput } from '../types/zoomBooking';

const COL = COLLECTIONS.ZOOM_BOOKINGS;

const MOCK_BOOKINGS: ZoomBooking[] = [
  {
    id: 'mock-1',
    memberId: 'mock-member',
    memberName: 'Test Member',
    memberEmail: 'test@jcikl.cc',
    topic: 'Mentor Session',
    startTime: new Date(Date.now() + 86400000).toISOString(),
    duration: 60,
    zoomMeetingId: 123456789,
    zoomJoinUrl: 'https://zoom.us/j/123456789',
    zoomPassword: 'abc123',
    status: 'confirmed',
    createdAt: new Date().toISOString(),
  },
];

async function getIdToken(): Promise<string> {
  const token = await getAuth().currentUser?.getIdToken();
  if (!token) throw new Error('Not authenticated');
  return token;
}

export class ZoomBookingService {
  static async createBooking(
    input: ZoomBookingCreateInput,
    member: { id: string; name: string; email: string }
  ): Promise<ZoomBooking> {
    if (isDevMode()) {
      const mock: ZoomBooking = {
        id: `mock-${Date.now()}`,
        memberId: member.id,
        memberName: member.name,
        memberEmail: member.email,
        ...input,
        zoomMeetingId: Math.floor(Math.random() * 1e9),
        zoomJoinUrl: 'https://zoom.us/j/mock',
        zoomPassword: 'devmode',
        status: 'confirmed',
        createdAt: new Date().toISOString(),
      };
      return mock;
    }

    const token = await getIdToken();

    const res = await fetch('/.netlify/functions/zoom-create-meeting', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        topic: input.topic,
        startTime: input.startTime,
        duration: input.duration,
      }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to create Zoom meeting');
    }

    const zoom = await res.json();

    const docData = {
      memberId: member.id,
      createdByMemberId: member.id,
      memberName: member.name,
      memberEmail: member.email,
      topic: input.topic,
      startTime: input.startTime,
      duration: input.duration,
      zoomMeetingId: zoom.meetingId,
      zoomJoinUrl: zoom.joinUrl,
      zoomPassword: zoom.password,
      status: 'confirmed' as const,
      createdAt: new Date().toISOString(),
    };

    // The Zoom webhook uses this same deterministic ID. It makes the app
    // write and a near-simultaneous meeting.created event converge on one record.
    const ref = doc(db, COL, String(zoom.meetingId));
    await setDoc(ref, docData, { merge: true });
    return { id: ref.id, ...docData };
  }

  static async updateBooking(
    existing: ZoomBooking,
    input: ZoomBookingCreateInput,
    member: { id: string; name: string; email: string }
  ): Promise<ZoomBooking> {
    if (isDevMode()) {
      return { ...existing, ...input };
    }

    const token = await getIdToken();

    // Cancel old Zoom meeting (best-effort, don't block on failure)
    await fetch('/.netlify/functions/zoom-cancel-meeting', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ meetingId: existing.zoomMeetingId }),
    }).catch(() => {});

    // Create new Zoom meeting
    const res = await fetch('/.netlify/functions/zoom-create-meeting', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ topic: input.topic, startTime: input.startTime, duration: input.duration }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to reschedule Zoom meeting');
    }

    const zoom = await res.json();

    const replacement: ZoomBooking = {
      id: String(zoom.meetingId),
      memberId: member.id,
      memberName: member.name,
      memberEmail: member.email,
      topic: input.topic,
      startTime: input.startTime,
      duration: input.duration,
      zoomMeetingId: zoom.meetingId,
      zoomJoinUrl: zoom.joinUrl,
      zoomPassword: zoom.password,
      status: 'confirmed',
      createdAt: new Date().toISOString(),
    };

    // A reschedule has a different Zoom meeting ID. Keep the prior record for
    // audit/history and add the replacement atomically, so its webhook cannot
    // create a duplicate booking while this write is in flight.
    const batch = writeBatch(db);
    batch.update(doc(db, COL, existing.id), { status: 'cancelled' });
    batch.set(doc(db, COL, replacement.id), replacement, { merge: true });
    await batch.commit();
    return replacement;
  }

  static async cancelBooking(booking: ZoomBooking): Promise<void> {
    if (isDevMode()) return;

    const token = await getIdToken();

    await fetch('/.netlify/functions/zoom-cancel-meeting', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ meetingId: booking.zoomMeetingId }),
    });

    await updateDoc(doc(db, COL, booking.id), { status: 'cancelled' });
  }

  static async getMyBookings(memberId: string): Promise<ZoomBooking[]> {
    if (isDevMode()) return MOCK_BOOKINGS;

    const q = query(collection(db, COL), where('memberId', '==', memberId));
    const snap = await getDocs(q);
    return snap.docs
      .map(d => ({ id: d.id, ...d.data() } as ZoomBooking))
      .sort((a, b) => b.startTime.localeCompare(a.startTime));
  }

  static async getAllBookings(): Promise<ZoomBooking[]> {
    if (isDevMode()) return MOCK_BOOKINGS;

    const q = query(collection(db, COL), orderBy('startTime', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() } as ZoomBooking));
  }

  static subscribeToAllBookings(
    onBookings: (bookings: ZoomBooking[]) => void,
    onError: () => void,
  ): () => void {
    if (isDevMode()) {
      onBookings(MOCK_BOOKINGS);
      return () => {};
    }

    const q = query(collection(db, COL), orderBy('startTime', 'desc'));
    return onSnapshot(
      q,
      snapshot => onBookings(snapshot.docs.map(d => ({ id: d.id, ...d.data() } as ZoomBooking))),
      onError,
    );
  }

  static async syncExistingMeetings(): Promise<{ created: number; updated: number; skipped: number; total: number }> {
    if (isDevMode()) return { created: 0, updated: 1, skipped: 0, total: 1 };
    const token = await getIdToken();
    const res = await fetch('/.netlify/functions/zoom-sync-meetings', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error('Failed to synchronize Zoom meetings');
    return res.json();
  }
}
