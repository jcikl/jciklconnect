const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeZoomEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return EMAIL_RE.test(email) ? email : null;
}

/**
 * Convert a signed Zoom `meeting.created` object into the document payload used
 * by the directory. The caller decides the owner after looking up hostEmail.
 */
export function buildZoomWebhookBooking(meeting, member, createdAt = new Date().toISOString(), source = 'zoom-webhook') {
  const zoomMeetingId = Number(meeting?.id);
  const start = new Date(meeting?.start_time);
  const duration = Number(meeting?.duration);
  if (!Number.isSafeInteger(zoomMeetingId) || zoomMeetingId <= 0 || Number.isNaN(start.getTime()) || !Number.isFinite(duration) || duration < 0) {
    return null;
  }

  const hostEmail = normalizeZoomEmail(meeting?.host_email);
  const hostId = typeof meeting?.host_id === 'string' ? meeting.host_id : '';
  const memberEmail = normalizeZoomEmail(member?.contact?.email ?? member?.email) ?? hostEmail ?? '';
  const memberName = typeof member?.general?.name === 'string' && member.general.name.trim()
    ? member.general.name.trim()
    : typeof member?.name === 'string' && member.name.trim()
      ? member.name.trim()
      : 'Zoom external host';

  return {
    memberId: member?.id ?? `zoom-host:${hostId || 'unknown'}`,
    // A host matched to a member owns the externally-created meeting too.
    // This keeps webhook/sync records subject to the same /zoom ownership
    // guard as meetings created directly inside the WhatsApp Flow.
    ...(member?.id ? { createdByMemberId: member.id } : {}),
    memberName,
    memberEmail,
    topic: typeof meeting?.topic === 'string' && meeting.topic.trim() ? meeting.topic.trim() : 'Untitled Zoom meeting',
    startTime: start.toISOString(),
    duration,
    zoomMeetingId,
    zoomJoinUrl: typeof meeting?.join_url === 'string' && meeting.join_url ? meeting.join_url : `https://zoom.us/j/${zoomMeetingId}`,
    zoomPassword: typeof meeting?.password === 'string' ? meeting.password : '',
    status: 'confirmed',
    createdAt,
    source,
    zoomHostId: hostId,
    zoomHostEmail: hostEmail ?? '',
  };
}
