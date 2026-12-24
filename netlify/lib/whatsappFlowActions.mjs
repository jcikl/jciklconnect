import { applyMemberUpdates, buildMemberCard, shouldHaveCard } from '../../utils/memberCard.mjs';
import { FieldValue } from 'firebase-admin/firestore';
import { getLiveOffers, todayIso } from '../../utils/specialOffers.mjs';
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

function personalSummary(member) {
  const general = member?.general ?? {};
  const contact = member?.contact ?? {};
  const idNumber = typeof general.idNumber === 'string' ? general.idNumber.trim() : '';
  const maskedIdNumber = idNumber.length > 4 ? `${'*'.repeat(Math.max(0, idNumber.length - 4))}${idNumber.slice(-4)}` : idNumber || 'Not set';
  return [
    `**Full name:** ${general.fullName || general.name || member?.name || 'Not set'}`,
    `**NRIC:** ${maskedIdNumber}`,
    `**Birth date:** ${general.dob || 'Not set'}`,
    `**Nationality:** ${general.nationality || 'Not set'}`,
    `**Birth place:** ${general.birthPlace || 'Not set'}`,
    `**Gender:** ${general.gender || 'Not set'}`,
    `**Ethnicity:** ${general.ethnicity || 'Not set'}`,
    `**Introducer:** ${general.introducer || member?.introducer || 'Not set'}`,
    `**English name:** ${general.englishName || 'Not set'}`,
    `**Mobile:** ${contact.phone || 'Not set'}`,
    `**Address:** ${contact.address || 'Not set'}`,
  ].join('\n');
}

function businessSummary(member) {
  const business = member?.business ?? {};
  const offers = getLiveOffers(member, todayIso());
  const list = value => Array.isArray(value) && value.length ? value.join(', ') : 'Not set';
  return [
    '**Business Connect preview (current)**',
    `**Owner:** ${memberName(member)}`,
    `**Profile photo:** ${member?.general?.avatarUrl ? 'Available' : 'Not set'}`,
    `**Public listing:** ${member?.privacy?.shareCardInternationally === true ? 'Visible' : 'Hidden'}`,
    `**Company:** ${business.companyName || 'Not set'}`,
    `**Position:** ${business.departmentAndPosition || business.position || 'Not set'}`,
    `**Management level:** ${business.levelOfManagement || 'Not set'}`,
    `**Industry:** ${business.industry || 'Not set'}`,
    `**Website:** ${business.companyWebsite || 'Not set'}`,
    `**Logo:** ${business.companyLogoUrl ? 'Available' : 'Not set'}`,
    `**Categories:** ${list(business.businessCategory)}`,
    `**Products & services:** ${list(business.productsAndServices)}`,
    `**What I have:** ${business.whatIHave || 'Not set'}`,
    `**What I need:** ${business.whatINeed || 'Not set'}`,
    `**International business:** ${business.acceptInternationalBusiness || 'Not set'}`,
    `**Live offers:** ${offers.length ? offers.map(offer => offer.description).join('; ') : 'None'}`,
  ].join('\n');
}

/**
 * Mirrors the public listing fields read by business-connect.html. The member
 * document is committed first; this is its post-write projection.
 */
async function syncPublicBusinessListing(db, memberId, member) {
  const business = member?.business ?? {};
  const listingRef = db.collection('publicBusinessListings').doc(memberId);
  if (member?.privacy?.shareCardInternationally !== true || !String(business.companyName ?? '').trim()) {
    await listingRef.delete();
    return;
  }
  const offer = getLiveOffers(member, todayIso())[0];
  await listingRef.set({
    memberId,
    ownerName: memberName(member),
    avatarUrl: member.general?.avatarUrl ?? '',
    companyName: business.companyName,
    industry: business.industry ?? 'Other',
    description: business.companyDescription ?? business.introduction ?? '',
    website: business.companyWebsite ?? '',
    offer: offer?.description ?? '',
    offerTerms: offer?.terms ?? '',
    offerExpiry: offer?.expiryDate ?? '',
    logo: business.companyLogoUrl ?? '',
    businessCategory: Array.isArray(business.businessCategory) ? business.businessCategory.join(', ') : '',
    acceptsInternationalBusiness: business.acceptInternationalBusiness ?? 'No',
    whatIHave: business.whatIHave ?? '',
    whatINeed: business.whatINeed ?? '',
    productsAndServices: Array.isArray(business.productsAndServices) ? business.productsAndServices : [],
    levelOfManagement: business.levelOfManagement ?? '',
    departmentAndPosition: business.departmentAndPosition ?? business.position ?? '',
    updatedAt: new Date().toISOString(),
  }, { merge: true });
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
  // Webhook and historical-sync records created before createdByMemberId was
  // introduced use memberId as their verified Zoom-host owner. Keep that
  // legacy data manageable without allowing an unrelated member to act on it.
  const ownerId = booking?.createdByMemberId ?? booking?.memberId;
  if (!snap.exists || ownerId !== memberId) throw new Error('Booking unavailable');
  return { ref: snap.ref, booking };
}

async function getManageableZoomBookings(db, memberId) {
  // New records use the immutable creator field. memberId is only a fallback
  // for historical webhook/sync documents that predate that field.
  const [createdBySnap, legacyOwnerSnap] = await Promise.all([
    db.collection('zoomBookings').where('createdByMemberId', '==', memberId).limit(100).get(),
    db.collection('zoomBookings').where('memberId', '==', memberId).limit(100).get(),
  ]);
  const byId = new Map();
  for (const doc of [...createdBySnap.docs, ...legacyOwnerSnap.docs]) {
    const booking = doc.data();
    if (booking?.status !== 'confirmed') continue;
    const ownerId = booking?.createdByMemberId ?? booking?.memberId;
    if (ownerId !== memberId) continue;
    byId.set(doc.id, booking);
  }
  return [...byId.entries()]
    .sort(([, a], [, b]) => String(a.startTime ?? '').localeCompare(String(b.startTime ?? '')))
    .slice(0, 25)
    .map(([id, booking]) => ({ id, title: booking.topic || 'Untitled Zoom meeting', description: booking.startTime || '' }));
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
    if (shouldHaveCard(after)) {
      const card = buildMemberCard(after);
      await db.collection('memberCards').doc(memberId).set({ ...card, whatIHave: card.whatIHave ?? FieldValue.delete(), whatINeed: card.whatINeed ?? FieldValue.delete() }, { merge: true });
    }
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
    if (shouldHaveCard(after)) {
      const card = buildMemberCard(after);
      await db.collection('memberCards').doc(memberId).set({ ...card, whatIHave: card.whatIHave ?? FieldValue.delete(), whatINeed: card.whatINeed ?? FieldValue.delete() }, { merge: true });
    }
    await syncPublicBusinessListing(db, memberId, after);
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
      const meetings = await getManageableZoomBookings(db, token.memberId);
      return { screen: 'WELCOME', data: { member_name: memberName(member), duration_options: [30, 45, 60, 90, 120], meetings } };
    }
    if (token.flowKey === 'profile-entry-v1') {
      return {
        screen: 'WELCOME',
        data: {
          member_name: memberName(member), profile_options: ['personal', 'business'],
          personal_info: personalSummary(member), business_info: businessSummary(member),
          englishName: member.general?.englishName ?? '', phone: member.contact?.phone ?? '', address: member.contact?.address ?? '',
          bio: member.others?.bio ?? '', hobbies: member.others?.hobbies ?? [], skills: member.skills ?? [],
          cutStyle: member.others?.cutStyle ? [member.others.cutStyle] : [], tshirtSize: member.others?.tshirtSize ?? '',
          jacketSize: member.others?.jacketSize ?? '', embroideredName: member.others?.embroideredName ?? '',
          companyName: member.business?.companyName ?? '', positionTitle: member.business?.position ?? '', website: member.business?.companyWebsite ?? '',
          departmentAndPosition: member.business?.departmentAndPosition ?? '', levelOfManagement: member.business?.levelOfManagement ?? '',
          industry: member.business?.industry ?? '', companyDescription: member.business?.companyDescription ?? member.business?.introduction ?? '', companyLogoUrl: member.business?.companyLogoUrl ?? '',
          businessCategories: Array.isArray(member.business?.businessCategory) ? member.business.businessCategory.join('\n') : '',
          productsAndServices: Array.isArray(member.business?.productsAndServices) ? member.business.productsAndServices.join('\n') : '',
          whatIHave: member.business?.whatIHave ?? '',
          whatINeed: member.business?.whatINeed ?? '',
          // Existing published Flow may still request these keys during rollout; never expose old values.
          idealReferralIndustries: '', idealReferralTypes: '',
          openToInternationalBusiness: member.business?.acceptInternationalBusiness === 'Yes' ? 'yes' : member.business?.acceptInternationalBusiness === 'Willing to Explore' ? 'explore' : 'no',
          businessConnectInfo: businessSummary(member), specialOffersInfo: getLiveOffers(member, todayIso()).length ? getLiveOffers(member, todayIso()).map(offer => `• ${offer.description}${offer.terms ? ` — ${offer.terms}` : ''}`).join('\n') : 'No live offers',
        },
      };
    }
    if (token.flowKey === 'profile-personal-v1') return { screen: 'WELCOME', data: { englishName: member.general?.englishName ?? '', phone: member.contact?.phone ?? '', address: member.contact?.address ?? '', bio: member.others?.bio ?? '', hobbies: member.others?.hobbies ?? [], skills: member.skills ?? [] } };
    if (token.flowKey === 'profile-business-v1') return { screen: 'WELCOME', data: { companyName: member.business?.companyName ?? '', website: member.business?.companyWebsite ?? '', industry: member.business?.industry ?? '', companyDescription: member.business?.companyDescription ?? '', openToInternationalBusiness: Boolean(member.acceptInternationalBusiness) } };
    return { screen: 'WELCOME', data: {} };
  }
  if (action === 'data_exchange' && typeof data?.operation === 'string') {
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
