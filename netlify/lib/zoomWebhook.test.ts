import { describe, expect, it } from 'vitest';
import { buildZoomWebhookBooking, normalizeZoomEmail } from './zoomWebhook.mjs';

const meeting = {
  id: '987654321', host_id: 'zoom-host-1', host_email: ' Host@JCIKL.CC ',
  topic: 'Board briefing', start_time: '2026-12-10T02:00:00Z', duration: 45,
  join_url: 'https://zoom.us/j/987654321', password: 'passcode',
};

describe('Zoom webhook booking helpers', () => {
  it('normalizes only valid host emails', () => {
    expect(normalizeZoomEmail(' Host@JCIKL.CC ')).toBe('host@jcikl.cc');
    expect(normalizeZoomEmail('not-an-email')).toBeNull();
  });

  it('uses the uniquely matched member as booking owner', () => {
    const booking = buildZoomWebhookBooking(meeting, {
      id: 'member-1', general: { name: 'Host Member' }, contact: { email: 'host@jcikl.cc' },
    }, '2026-11-29T00:00:00.000Z');
    expect(booking).toMatchObject({
      memberId: 'member-1', createdByMemberId: 'member-1', memberName: 'Host Member', memberEmail: 'host@jcikl.cc',
      zoomMeetingId: 987654321, source: 'zoom-webhook', zoomHostId: 'zoom-host-1', zoomHostEmail: 'host@jcikl.cc',
    });
  });

  it('keeps an unmatched Zoom host as an explicit system-owned record', () => {
    const booking = buildZoomWebhookBooking({ ...meeting, host_email: 'outside@example.test', join_url: '', password: undefined }, null);
    expect(booking).toMatchObject({
      memberId: 'zoom-host:zoom-host-1', memberName: 'Zoom external host', memberEmail: 'outside@example.test',
      zoomJoinUrl: 'https://zoom.us/j/987654321', zoomPassword: '', source: 'zoom-webhook',
    });
    expect(booking).not.toHaveProperty('createdByMemberId');
  });

  it('labels reconciliation imports separately from real-time events', () => {
    expect(buildZoomWebhookBooking(meeting, null, '2026-11-29T00:00:00.000Z', 'zoom-sync')).toMatchObject({
      source: 'zoom-sync', memberId: 'zoom-host:zoom-host-1',
    });
  });

  it('rejects invalid meeting identifiers or dates', () => {
    expect(buildZoomWebhookBooking({ ...meeting, id: 'not-a-number' }, null)).toBeNull();
    expect(buildZoomWebhookBooking({ ...meeting, start_time: 'not-a-date' }, null)).toBeNull();
  });
});
