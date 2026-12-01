import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { businessProfileUpdates, createFlowToken, extractWhapiCommand, normalizeWhatsAppPhone, personalProfileUpdates, validateZoomInput, verifyFlowToken, verifyWebhookHmac } from './whatsappAutomation.mjs';

test('normalizes supported Malaysian WhatsApp phone formats', () => {
  assert.equal(normalizeWhatsAppPhone('012-345 6789'), '+60123456789');
  assert.equal(normalizeWhatsAppPhone('60123456789'), '+60123456789');
  assert.equal(normalizeWhatsAppPhone('not-a-phone'), null);
});

test('extracts only explicitly supported commands', () => {
  assert.deepEqual(extractWhapiCommand({ messages: [{ from: '60123456789', text: { body: '/zoom next week' }, id: 'message-1' }] }), { command: '/zoom', phone: '+60123456789', messageId: 'message-1' });
  assert.equal(extractWhapiCommand({ messages: [{ from: '60123456789', text: { body: '/admin' } }] }).command, null);
});

test('Flow tokens are signed and expire-aware', () => {
  const token = createFlowToken({ memberId: 'member-1', phone: '+60123456789', flowKey: 'zoom-create-v1', secret: 'test-secret' });
  assert.equal(verifyFlowToken(token, 'test-secret').memberId, 'member-1');
  assert.equal(verifyFlowToken(`${token}x`, 'test-secret'), null);
});

test('validates webhook HMAC without accepting a malformed signature', () => {
  const body = '{"ok":true}';
  const signature = createHmac('sha256', 'secret').update(body).digest('hex');
  assert.equal(verifyWebhookHmac('secret', body, `sha256=${signature}`), true);
  assert.equal(verifyWebhookHmac('secret', body, 'bad'), false);
});

test('personal and business profile updates expose only explicit allow-lists', () => {
  const personal = personalProfileUpdates({ englishName: 'Member', phone: '0123456789', role: 'SUPER_ADMIN', bio: 'Hello' });
  assert.deepEqual(personal, { 'general.englishName': 'Member', 'contact.phone': '+60123456789', 'others.bio': 'Hello' });
  const business = businessProfileUpdates({ companyName: 'JCI KL', website: 'https://jcikl.cc', role: 'SUPER_ADMIN', openToInternationalBusiness: true });
  assert.deepEqual(business, { 'business.companyName': 'JCI KL', 'business.companyWebsite': 'https://jcikl.cc', acceptInternationalBusiness: true });
});

test('requires a future Zoom slot and an allow-listed duration', () => {
  assert.equal(validateZoomInput({ topic: 'Meeting', startDate: '2000-01-01', startTime: '10:00', durationMinutes: 60 }), null);
  assert.equal(validateZoomInput({ topic: 'Meeting', startDate: '2099-01-01', startTime: '10:00', durationMinutes: 35 }), null);
  assert.equal(validateZoomInput({ topic: 'Meeting', startDate: '2099-01-01', startTime: '10:00', durationMinutes: 60 }).duration, 60);
});
