import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { buildYCloudFlowMessage, businessProfileUpdates, classifyWhatsAppCommandFailure, createFlowToken, extractWhapiCommand, normalizeWhatsAppPhone, personalProfileUpdates, validateZoomInput, verifyFlowToken, verifyWebhookHmac, verifyWebhookSharedSecret } from './whatsappAutomation.mjs';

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

test('validates a Whapi shared webhook secret with a constant-time comparison', () => {
  assert.equal(verifyWebhookSharedSecret('secret', 'secret'), true);
  assert.equal(verifyWebhookSharedSecret('secret', 'wrong-secret'), false);
  assert.equal(verifyWebhookSharedSecret('secret', ''), false);
});

test('classifies outbound WhatsApp command failures without exposing provider data', () => {
  assert.equal(classifyWhatsAppCommandFailure(new Error('YCloud Flow is not configured for event-search-v1')), 'flow-not-configured');
  assert.equal(classifyWhatsAppCommandFailure(new Error('YCloud is not configured')), 'ycloud-not-configured');
  assert.equal(classifyWhatsAppCommandFailure(new Error('YCloud message delivery failed (HTTP 401)')), 'ycloud-http-401');
  assert.equal(classifyWhatsAppCommandFailure(new Error('YCloud message delivery failed (HTTP 500)')), 'ycloud-http-500');
});

test('builds a Flow navigate payload without an invalid empty input-data object', () => {
  const message = buildYCloudFlowMessage({ phone: '+60123456789', flowId: 'flow-id', flowToken: 'signed-token' });
  const parameters = message.interactive.action.parameters;
  assert.deepEqual(parameters.flow_action_payload, { screen: 'WELCOME' });
  assert.equal('data' in parameters.flow_action_payload, false);
});

test('personal and business profile updates expose only explicit allow-lists', () => {
  const personal = personalProfileUpdates({ englishName: 'Member', phone: '0123456789', role: 'SUPER_ADMIN', bio: 'Hello', cutStyle: ['Male'], tshirtSize: 'L', jacketSize: 'invalid', embroideredName: 'JCI Member' });
  assert.deepEqual(personal, { 'general.englishName': 'Member', 'contact.phone': '+60123456789', 'others.bio': 'Hello', 'others.cutStyle': 'Male', 'others.tshirtSize': 'L', 'others.embroideredName': 'JCI Member' });
  const business = businessProfileUpdates({
    companyName: 'JCI KL', website: 'https://jcikl.cc', role: 'SUPER_ADMIN', openToInternationalBusiness: 'explore',
    departmentAndPosition: '4HR Manager', levelOfManagement: 'Middle', companyLogoUrl: 'https://cdn.example/logo.png',
    businessCategories: 'Service Provider\nRetailer', productsAndServices: 'Consulting\nTraining',
    idealReferralIndustries: 'Travel & Tourism', idealReferralTypes: 'Investors', whatIHave: 'Professional network', whatINeed: 'Technology partners',
  });
  assert.deepEqual(business, {
    'business.companyName': 'JCI KL', 'business.companyWebsite': 'https://jcikl.cc',
    'business.departmentAndPosition': '4HR Manager', 'business.levelOfManagement': 'Middle',
    'business.companyLogoUrl': 'https://cdn.example/logo.png', 'business.businessCategory': ['Service Provider', 'Retailer'],
    'business.productsAndServices': ['Consulting', 'Training'], 'business.whatIHave': 'Professional network',
    'business.whatINeed': 'Technology partners', 'business.acceptInternationalBusiness': 'Willing to Explore',
  });
  assert.deepEqual(businessProfileUpdates({ whatIHave: '', whatINeed: '' }), { 'business.whatIHave': '', 'business.whatINeed': '' });
  assert.deepEqual(businessProfileUpdates({ idealReferralIndustries: 'IT', idealReferralTypes: 'Investors' }), {});
});

test('requires a future Zoom slot and an allow-listed duration', () => {
  assert.equal(validateZoomInput({ topic: 'Meeting', startDate: '2000-01-01', startTime: '10:00', durationMinutes: 60 }), null);
  assert.equal(validateZoomInput({ topic: 'Meeting', startDate: '2099-01-01', startTime: '10:00', durationMinutes: 35 }), null);
  assert.equal(validateZoomInput({ topic: 'Meeting', startDate: '2099-01-01', startTime: '10:00', durationMinutes: 60 }).duration, 60);
});
