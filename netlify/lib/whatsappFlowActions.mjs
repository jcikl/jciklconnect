import { applyMemberUpdates, buildMemberCard, shouldHaveCard } from '../../utils/memberCard.mjs';
import {
  businessProfileUpdates, cancelZoomMeeting, createZoomMeeting, personalProfileUpdates,
  sendYCloudMessage, updateZoomMeeting, validateZoomInput, writeCommandAudit,
} from './whatsappAutomation.mjs';

function memberName(member) {
  return typeof member?.general?.name === 'string' && member.general.name.trim()
    ? member.general.name.trim()
    : typeof member?.name === 'string' && member.name.trim() ? member.name.trim() : 'JCI KL member';
}

function memberEmail(member) {
  return typeof member?.contact?.email === 'string' ? member.contact.email : typeof member?.email === 'string' ? member.email : '';
}

async function requireMember(db, memberId) {
  const snap = await db.collection('members').doc(memberId).get();
  const member = snap.data();
  if (!snap.exists || member?.deletedAt || member?.role === 'INACTIVE') throw new Error('Member is no longer eligible');
  return member;
}

async function ownBooking(db, memberId, bookingId) {
  const snap = await db.collection('zoomBookings').doc(String(bookingId)).get();
  const booking = snap.data();
  if (!snap.exists || booking?.createdByMemberId !== memberId) throw new Error('Booking unavailable');
  return { ref: snap.ref, booking };
}

export async function executeFlowAction({ db, memberId, phone, flowKey, action, payload, sessionNonce }) {
  // Flow providers may retry a completed data exchange. Reserve the signed
  // session/action before calling Zoom so a retry cannot create a second meeting.
  if (sessionNonce) {
    const sessionRef = db.collection('whatsappFlowSessions').doc(`${sessionNonce}_${String(action).replace(/[^a-z0-9._-]/gi, '_')}`);
    const reservation = await db.runTransaction(async transaction => {
      const current = await transaction.get(sessionRef);
      if (current.exists) return current.data();
      transaction.create(sessionRef, { memberId, flowKey, action, status: 'processing', createdAt: new Date().toISOString() });
      return null;
    });
    if (reservation?.status === 'completed') return reservation.result;
    if (reservation?.status === 'processing') throw new Error('This request is already being processed');
    if (reservation?.status === 'failed') throw new Error('This request could not be completed. Please start a new command.');
    try {
      const result = await executeFlowAction({ db, memberId, phone, flowKey, action, payload });
      await sessionRef.update({ status: 'completed', completedAt: new Date().toISOString(), result });
      return result;
    } catch (error) {
      await sessionRef.update({ status: 'failed', failedAt: new Date().toISOString() });
      throw error;
    }
  }
  const member = await requireMember(db, memberId);
  if (action === 'zoom.create' && ['zoom-create-v1', 'zoom-manage-v1'].includes(flowKey)) {
    const input = validateZoomInput(payload);
    if (!input) throw new Error('Invalid meeting details');
    const zoom = await createZoomMeeting(input);
    const id = String(zoom.id);
    await db.collection('zoomBookings').doc(id).set({
      memberId, createdByMemberId: memberId, memberName: memberName(member), memberEmail: memberEmail(member),
      topic: input.topic, startTime: input.startTime, duration: input.duration, zoomMeetingId: zoom.id,
      zoomJoinUrl: zoom.join_url ?? `https://zoom.us/j/${zoom.id}`, zoomPassword: zoom.password ?? '',
      status: 'confirmed', source: 'whatsapp-flow', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }, { merge: true });
    await writeCommandAudit(db, { memberId, command: '/zoom', outcome: 'created' });
    return { type: 'zoom', message: 'Your Zoom meeting is confirmed.', joinUrl: zoom.join_url ?? null };
  }

  if (action === 'zoom.update' && ['zoom-create-v1', 'zoom-manage-v1'].includes(flowKey)) {
    const input = validateZoomInput(payload);
    if (!input) throw new Error('Invalid meeting details');
    const { ref, booking } = await ownBooking(db, memberId, payload?.bookingId);
    if (booking.status !== 'confirmed') throw new Error('Meeting cannot be updated');
    await updateZoomMeeting(booking.zoomMeetingId, input);
    await ref.update({ ...input, updatedAt: new Date().toISOString(), updatedVia: 'whatsapp-flow' });
    await writeCommandAudit(db, { memberId, command: '/zoom', outcome: 'updated' });
    return { type: 'zoom', message: 'Your Zoom meeting was updated.' };
  }

  if (action === 'zoom.cancel' && ['zoom-create-v1', 'zoom-manage-v1'].includes(flowKey)) {
    if (payload?.confirmed !== true) throw new Error('Cancellation was not confirmed');
    const { ref, booking } = await ownBooking(db, memberId, payload?.bookingId);
    if (booking.status !== 'confirmed') throw new Error('Meeting cannot be cancelled');
    await cancelZoomMeeting(booking.zoomMeetingId);
    await ref.update({ status: 'cancelled', cancelledAt: new Date().toISOString(), cancelledVia: 'whatsapp-flow' });
    await writeCommandAudit(db, { memberId, command: '/zoom', outcome: 'cancelled' });
    return { type: 'zoom', message: 'Your Zoom meeting was cancelled.' };
  }

  if (action === 'profile.personal' && ['profile-entry-v1', 'profile-personal-v1'].includes(flowKey)) {
    const updates = personalProfileUpdates(payload);
    if (!Object.keys(updates).length) throw new Error('No permitted profile changes');
    await db.collection('members').doc(memberId).update({ ...updates, updatedAt: new Date().toISOString(), updatedBy: memberId, updatedVia: 'whatsapp-flow' });
    const after = applyMemberUpdates(member, updates);
    if (shouldHaveCard(after)) await db.collection('memberCards').doc(memberId).set(buildMemberCard(after), { merge: true });
    await writeCommandAudit(db, { memberId, command: '/profile', outcome: 'personal_updated' });
    return { type: 'profile', message: 'Your personal profile was updated.' };
  }

  if (action === 'profile.business' && ['profile-entry-v1', 'profile-business-v1'].includes(flowKey)) {
    const updates = businessProfileUpdates(payload);
    if (!Object.keys(updates).length) throw new Error('No permitted business changes');
    await db.collection('members').doc(memberId).update({ ...updates, updatedAt: new Date().toISOString(), updatedBy: memberId, updatedVia: 'whatsapp-flow' });
    // Keep the existing public member-card projection aligned using its shared pure mapper.
    // No public identity, sharing or role fields are accepted from the Flow payload.
    const after = applyMemberUpdates(member, updates);
    if (shouldHaveCard(after)) await db.collection('memberCards').doc(memberId).set(buildMemberCard(after), { merge: true });
    await writeCommandAudit(db, { memberId, command: '/profile', outcome: 'business_updated' });
    return { type: 'profile', message: 'Your business profile was updated and will be reflected in Business Connect shortly.' };
  }

  if (action === 'event.search' && flowKey === 'event-search-v1') {
    const keyword = typeof payload?.keyword === 'string' ? payload.keyword.trim().toLowerCase().slice(0, 80) : '';
    const now = new Date().toISOString().slice(0, 10);
    const snap = await db.collection('projects').where('status', 'in', ['Approved', 'Planning', 'Active', 'Upcoming']).limit(100).get();
    const events = snap.docs.map(doc => ({ id: doc.id, ...doc.data() })).filter(event => {
      const date = event.startDate ?? event.eventStartDate ?? event.date ?? event.proposedDate ?? '';
      const haystack = `${event.title ?? ''} ${event.name ?? ''} ${event.category ?? ''}`.toLowerCase();
      return date >= now && (!keyword || haystack.includes(keyword));
    }).slice(0, 10);
    await sendEventCarousel({ phone, events });
    await writeCommandAudit(db, { memberId, command: '/event', outcome: `results_${events.length}` });
    return { type: 'event', message: events.length ? 'Matching events were sent to this chat.' : 'No active events match your search.' };
  }
  throw new Error('Unsupported Flow action');
}

export async function getFlowData({ db, token, flowToken, action, screen, data }) {
  const member = await requireMember(db, token.memberId);
  if (action === 'INIT') {
    if (['zoom-create-v1', 'zoom-manage-v1'].includes(token.flowKey)) {
      const bookings = await db.collection('zoomBookings').where('createdByMemberId', '==', token.memberId).where('status', '==', 'confirmed').limit(25).get();
      return { screen: 'WELCOME', data: { member_name: memberName(member), duration_options: [30, 45, 60, 90, 120], meetings: bookings.docs.map(doc => ({ id: doc.id, title: doc.data().topic, description: doc.data().startTime })) } };
    }
    if (token.flowKey === 'profile-entry-v1') return { screen: 'WELCOME', data: { member_name: memberName(member), profile_options: ['personal', 'business'] } };
    if (token.flowKey === 'profile-personal-v1') return { screen: 'WELCOME', data: { englishName: member.general?.englishName ?? '', phone: member.contact?.phone ?? '', address: member.contact?.address ?? '', bio: member.others?.bio ?? '', hobbies: member.others?.hobbies ?? [], skills: member.skills ?? [] } };
    if (token.flowKey === 'profile-business-v1') return { screen: 'WELCOME', data: { companyName: member.business?.companyName ?? '', website: member.business?.companyWebsite ?? '', industry: member.business?.industry ?? '', companyDescription: member.business?.companyDescription ?? '', openToInternationalBusiness: Boolean(member.acceptInternationalBusiness) } };
    return { screen: 'WELCOME', data: {} };
  }
  if (action === 'data_exchange' && screen === 'COMPLETE') {
    const result = await executeFlowAction({ db, memberId: token.memberId, phone: token.phone, flowKey: token.flowKey, action: data?.operation, payload: data, sessionNonce: token.nonce });
    return { screen: 'SUCCESS', data: { extension_message_response: { params: { flow_token: flowToken, result: result.message, join_url: result.joinUrl ?? '' } } } };
  }
  return { screen: screen || 'WELCOME', data: {} };
}

export async function sendEventCarousel({ phone, events }) {
  if (!events.length) return sendYCloudMessage({ to: phone, type: 'text', text: { body: 'No active events match your search.' } });
  if (events.length === 1) {
    const event = events[0];
    const url = event.roadmapUrl || (event.roadmapId ? `https://jcimalaysia.cc/roadmap/event-details-public.php?eventid=${encodeURIComponent(event.roadmapId)}` : null);
    return sendYCloudMessage({ to: phone, type: 'text', text: { body: url ? `${event.title ?? event.name}\nRegister: ${url}` : `${event.title ?? event.name}\nRegistration link unavailable.` } });
  }
  // YCloud carousel cards must all use public image headers. Fall back to a
  // text result when one cannot safely meet that requirement.
  if (events.some(event => !event.logoUrl)) {
    const lines = events.slice(0, 10).map(event => {
      const url = event.roadmapUrl || (event.roadmapId ? `https://jcimalaysia.cc/roadmap/event-details-public.php?eventid=${encodeURIComponent(event.roadmapId)}` : '');
      return `${event.title ?? event.name ?? 'JCI event'}${url ? `\nRegister: ${url}` : ''}`;
    });
    return sendYCloudMessage({ to: phone, type: 'text', text: { body: lines.join('\n\n') } });
  }
  const cards = events.slice(0, 10).map((event, index) => {
    const url = event.roadmapUrl || (event.roadmapId ? `https://jcimalaysia.cc/roadmap/event-details-public.php?eventid=${encodeURIComponent(event.roadmapId)}` : 'https://jcimalaysia.cc/roadmap/');
    return { card_index: index, type: 'cta_url', header: { type: 'image', image: { link: event.logoUrl } }, body: { text: `${event.title ?? event.name ?? 'JCI event'}\n${event.startDate ?? event.eventStartDate ?? event.date ?? ''}`.slice(0, 160) }, action: { name: 'cta_url', parameters: { display_text: 'Register', url } } };
  });
  return sendYCloudMessage({ to: phone, type: 'interactive', interactive: { type: 'carousel', body: { text: 'Active JCI events' }, action: { cards } } });
}
