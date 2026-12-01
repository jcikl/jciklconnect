import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';

const COMMANDS = new Set(['/zoom', '/profile', '/event']);
const FLOW_KEYS = new Set(['zoom-create-v1', 'zoom-manage-v1', 'profile-entry-v1', 'profile-personal-v1', 'profile-business-v1', 'event-search-v1']);
const DURATION_OPTIONS = new Set([30, 45, 60, 90, 120]);
const APPAREL_CUT_STYLES = new Set(['Male', 'Female']);
const APPAREL_SIZES = new Set(['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL']);
const MAX_TEXT = 600;

function cleanText(value, max = MAX_TEXT) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function cleanArray(value, maxItems = 12, maxItemLength = 100) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(item => cleanText(item, maxItemLength)).filter(Boolean))].slice(0, maxItems);
}

/** Flow text areas represent multi-value fields as one value per line. */
function cleanLines(value, maxItems = 12, maxItemLength = 100) {
  if (Array.isArray(value)) return cleanArray(value, maxItems, maxItemLength);
  if (typeof value !== 'string') return [];
  return cleanArray(value.split(/\r?\n/), maxItems, maxItemLength);
}

export function normalizeWhatsAppPhone(value) {
  if (value == null) return null;
  let phone = String(value).replace(/[\s\-().]/g, '');
  if (phone.startsWith('00')) phone = `+${phone.slice(2)}`;
  else if (phone.startsWith('0')) phone = `+60${phone.slice(1)}`;
  else if (phone.startsWith('60')) phone = `+${phone}`;
  else if (/^1\d{7,9}$/.test(phone)) phone = `+60${phone}`;
  else if (!phone.startsWith('+')) return null;
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

export function extractWhapiCommand(payload) {
  const candidate = Array.isArray(payload?.messages) ? payload.messages[0]
    : Array.isArray(payload?.data?.messages) ? payload.data.messages[0]
      : payload?.message ?? payload?.data?.message ?? payload;
  const rawText = candidate?.text?.body ?? candidate?.body ?? candidate?.text ?? candidate?.message?.text?.body ?? '';
  const command = cleanText(rawText, 48).toLowerCase().split(/\s+/)[0];
  const sender = candidate?.from ?? candidate?.chat_id ?? payload?.from ?? payload?.data?.from;
  return {
    command: COMMANDS.has(command) ? command : null,
    phone: normalizeWhatsAppPhone(sender),
    messageId: cleanText(candidate?.id ?? candidate?.message_id ?? payload?.id, 160) || null,
  };
}

export function verifyWebhookHmac(secret, rawBody, suppliedSignature) {
  if (!secret || !rawBody || !suppliedSignature) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const provided = suppliedSignature.replace(/^sha256=/i, '').trim();
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const providedBuffer = Buffer.from(provided, 'utf8');
  return expectedBuffer.length === providedBuffer.length && timingSafeEqual(expectedBuffer, providedBuffer);
}

/** Whapi supports a channel-level shared secret in X-Whapi-Secret. */
export function verifyWebhookSharedSecret(secret, suppliedSecret) {
  if (!secret || !suppliedSecret) return false;
  const expectedBuffer = Buffer.from(secret, 'utf8');
  const providedBuffer = Buffer.from(suppliedSecret.trim(), 'utf8');
  return expectedBuffer.length === providedBuffer.length && timingSafeEqual(expectedBuffer, providedBuffer);
}

/** Maps controlled outbound delivery failures to safe, actionable log categories. */
export function classifyWhatsAppCommandFailure(error) {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('YCloud Flow is not configured')) return 'flow-not-configured';
  if (message === 'YCloud is not configured') return 'ycloud-not-configured';
  const status = message.match(/^YCloud message delivery failed \(HTTP (\d{3})\)$/)?.[1];
  if (status) return `ycloud-http-${status}`;
  if (message === 'Flow token secret is not configured') return 'flow-token-secret-not-configured';
  return 'unexpected-delivery-error';
}

export function createFlowToken({ memberId, phone, flowKey, secret, expiresInSeconds = 900 }) {
  if (!FLOW_KEYS.has(flowKey)) throw new Error('Unsupported Flow');
  if (!secret) throw new Error('Flow token secret is not configured');
  const data = {
    memberId,
    phone,
    flowKey,
    nonce: randomUUID(),
    exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(data)).toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyFlowToken(token, secret) {
  if (!token || !secret || !token.includes('.')) return null;
  const [encoded, suppliedSignature] = token.split('.');
  const expectedSignature = createHmac('sha256', secret).update(encoded).digest('base64url');
  const a = Buffer.from(expectedSignature, 'utf8');
  const b = Buffer.from(suppliedSignature, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!FLOW_KEYS.has(data.flowKey) || !data.memberId || !data.phone || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

export async function findActiveMemberByWhatsAppPhone(db, phone) {
  if (!phone) return null;
  // Firestore has no normalized phone column. This bounded projection avoids trusting
  // the inbound payload while remaining compatible with legacy member phone formats.
  const snap = await db.collection('members')
    .select('contact.phone', 'role', 'deletedAt', 'general.name', 'name', 'contact.email')
    .get();
  const matches = snap.docs.filter(doc => {
    const member = doc.data();
    return !member.deletedAt && member.role !== 'INACTIVE' && normalizeWhatsAppPhone(member.contact?.phone ?? member.phone) === phone;
  });
  if (matches.length !== 1) return null;
  return { id: matches[0].id, ...matches[0].data() };
}

export function personalProfileUpdates(payload) {
  const updates = {};
  const englishName = cleanText(payload?.englishName, 120);
  const phone = normalizeWhatsAppPhone(payload?.phone);
  const address = cleanText(payload?.address, 400);
  const bio = cleanText(payload?.bio, 1200);
  const hobbies = cleanArray(payload?.hobbies);
  const skills = cleanArray(payload?.skills);
  const cutStyle = cleanArray(payload?.cutStyle, 1, 12)[0] ?? cleanText(payload?.cutStyle, 12);
  const tshirtSize = cleanText(payload?.tshirtSize, 4);
  const jacketSize = cleanText(payload?.jacketSize, 4);
  const embroideredName = cleanText(payload?.embroideredName, 80);
  if (englishName) updates['general.englishName'] = englishName;
  if (phone) updates['contact.phone'] = phone;
  if (address) updates['contact.address'] = address;
  if (bio) updates['others.bio'] = bio;
  if (hobbies.length) updates['others.hobbies'] = hobbies;
  if (skills.length) updates.skills = skills;
  if (APPAREL_CUT_STYLES.has(cutStyle)) updates['others.cutStyle'] = cutStyle;
  if (APPAREL_SIZES.has(tshirtSize)) updates['others.tshirtSize'] = tshirtSize;
  if (APPAREL_SIZES.has(jacketSize)) updates['others.jacketSize'] = jacketSize;
  if (embroideredName) updates['others.embroideredName'] = embroideredName;
  return updates;
}

export function businessProfileUpdates(payload) {
  const updates = {};
  const stringFields = [
    ['companyName', 'business.companyName', 160], ['positionTitle', 'business.position', 160],
    ['departmentAndPosition', 'business.departmentAndPosition', 160],
    ['levelOfManagement', 'business.levelOfManagement', 40],
    ['website', 'business.companyWebsite', 300], ['companyDescription', 'business.companyDescription', 1200],
    ['companyLogoUrl', 'business.companyLogoUrl', 300],
    ['industry', 'business.industry', 160],
  ];
  for (const [input, path, limit] of stringFields) {
    const value = cleanText(payload?.[input], limit);
    if (value) updates[path] = value;
  }
  const website = updates['business.companyWebsite'];
  if (website && !/^https:\/\/[^\s]+$/i.test(website)) delete updates['business.companyWebsite'];
  const logoUrl = updates['business.companyLogoUrl'];
  if (logoUrl && !/^https:\/\/[^\s]+$/i.test(logoUrl)) delete updates['business.companyLogoUrl'];
  const categories = cleanLines(payload?.businessCategories, 12, 100);
  const products = cleanLines(payload?.productsAndServices, 20, 160);
  const idealIndustries = cleanLines(payload?.idealReferralIndustries, 26, 100);
  const idealTypes = cleanLines(payload?.idealReferralTypes, 20, 100);
  if (categories.length) updates['business.businessCategory'] = categories;
  if (products.length) updates['business.productsAndServices'] = products;
  if (idealIndustries.length) updates.idealReferralIndustry = idealIndustries.join('||');
  if (idealTypes.length) updates['business.idealReferralTypes'] = idealTypes;
  const international = cleanText(payload?.openToInternationalBusiness, 24);
  if (international === 'yes') updates['business.acceptInternationalBusiness'] = 'Yes';
  if (international === 'no') updates['business.acceptInternationalBusiness'] = 'No';
  if (international === 'explore') updates['business.acceptInternationalBusiness'] = 'Willing to Explore';
  return updates;
}

export function validateZoomInput(payload) {
  const topic = cleanText(payload?.topic, 180);
  const date = cleanText(payload?.startDate, 10);
  const time = cleanText(payload?.startTime, 5);
  const duration = Number(payload?.durationMinutes);
  if (!topic || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time) || !DURATION_OPTIONS.has(duration)) return null;
  const startTime = new Date(`${date}T${time}:00+08:00`);
  if (Number.isNaN(startTime.getTime()) || startTime.getTime() < Date.now() + 5 * 60_000) return null;
  return { topic, startTime: startTime.toISOString(), duration };
}

export async function getZoomAccessToken() {
  const { ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET, ZOOM_ACCOUNT_ID } = process.env;
  if (!ZOOM_CLIENT_ID || !ZOOM_CLIENT_SECRET || !ZOOM_ACCOUNT_ID) throw new Error('Zoom is not configured');
  const credentials = Buffer.from(`${ZOOM_CLIENT_ID}:${ZOOM_CLIENT_SECRET}`).toString('base64');
  const response = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(ZOOM_ACCOUNT_ID)}`, {
    method: 'POST', headers: { Authorization: `Basic ${credentials}` },
  });
  if (!response.ok) throw new Error('Zoom authorization failed');
  return (await response.json()).access_token;
}

export async function createZoomMeeting(input) {
  const token = await getZoomAccessToken();
  const host = process.env.ZOOM_HOST_USER_ID;
  if (!host) throw new Error('Zoom host is not configured');
  const local = new Date(input.startTime).toLocaleString('sv-SE', { timeZone: 'Asia/Kuala_Lumpur' }).replace(' ', 'T');
  const response = await fetch(`https://api.zoom.us/v2/users/${encodeURIComponent(host)}/meetings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: input.topic, type: 2, start_time: local, duration: input.duration, timezone: 'Asia/Kuala_Lumpur', settings: { host_video: true, participant_video: true, join_before_host: true, waiting_room: false } }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error('Zoom meeting creation failed');
  return data;
}

export async function updateZoomMeeting(meetingId, input) {
  const token = await getZoomAccessToken();
  const local = new Date(input.startTime).toLocaleString('sv-SE', { timeZone: 'Asia/Kuala_Lumpur' }).replace(' ', 'T');
  const response = await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(meetingId)}`, {
    method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: input.topic, start_time: local, duration: input.duration, timezone: 'Asia/Kuala_Lumpur' }),
  });
  if (!response.ok) throw new Error('Zoom meeting update failed');
}

export async function cancelZoomMeeting(meetingId) {
  const token = await getZoomAccessToken();
  const response = await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(meetingId)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok && response.status !== 404) throw new Error('Zoom meeting cancellation failed');
}

export async function sendYCloudMessage(message) {
  const apiKey = process.env.YCLOUD_API_KEY;
  const from = process.env.YCLOUD_WHATSAPP_FROM;
  if (!apiKey || !from) throw new Error('YCloud is not configured');
  const response = await fetch('https://api.ycloud.com/v2/whatsapp/messages/sendDirectly', {
    method: 'POST',
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ from, ...message }),
  });
  if (!response.ok) throw new Error(`YCloud message delivery failed (HTTP ${response.status})`);
  return response.json().catch(() => ({}));
}

/** Builds a Meta/YCloud-compliant Flow message without an invalid empty input-data object. */
export function buildYCloudFlowMessage({ phone, flowId, flowToken }) {
  return {
    to: phone,
    type: 'interactive',
    interactive: {
      type: 'flow',
      body: { text: 'Continue securely in JCI Kuala Lumpur.' },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_token: flowToken,
          flow_id: flowId,
          flow_cta: 'Continue',
          flow_action: 'navigate',
          flow_action_payload: { screen: 'WELCOME' },
        },
      },
    },
  };
}

export async function sendYCloudFlow({ phone, flowKey, flowToken }) {
  const flowId = process.env[`YCLOUD_FLOW_ID_${flowKey.replace(/-/g, '_').toUpperCase()}`];
  if (!flowId) throw new Error(`YCloud Flow is not configured for ${flowKey}`);
  return sendYCloudMessage(buildYCloudFlowMessage({ phone, flowId, flowToken }));
}

export async function writeCommandAudit(db, { memberId, command, outcome, requestId = null }) {
  await db.collection('whatsappCommandAudit').add({ memberId, command, outcome, requestId, createdAt: new Date().toISOString() });
}
