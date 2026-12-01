import { db, hasAdminCredentials } from '../lib/firebaseAdmin.mjs';
import { classifyWhatsAppCommandFailure, createFlowToken, extractWhapiCommand, findActiveMemberByWhatsAppPhone, sendYCloudFlow, verifyWebhookHmac, verifyWebhookSharedSecret, writeCommandAudit } from '../lib/whatsappAutomation.mjs';

const FLOW_FOR_COMMAND = { '/zoom': 'zoom-create-v1', '/profile': 'profile-entry-v1', '/event': 'event-search-v1' };

export const config = {
  path: ['/.netlify/functions/whatsapp-command-webhook', '/api/whatsapp/:secret'],
};

export default async (req, context) => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  if (!hasAdminCredentials || !db) return Response.json({ error: 'Service unavailable' }, { status: 503 });
  const rawBody = await req.text();
  const secret = process.env.WHAPI_WEBHOOK_SECRET;
  const signature = req.headers.get('x-whapi-signature') ?? req.headers.get('x-webhook-signature') ?? '';
  const sharedSecret = req.headers.get('x-whapi-secret') ?? '';
  const urlSecret = new URL(req.url).searchParams.get('secret') ?? '';
  const pathSecret = typeof context?.params?.secret === 'string' ? context.params.secret : '';
  const hmacValid = verifyWebhookHmac(secret, rawBody, signature);
  const sharedSecretValid = verifyWebhookSharedSecret(secret, sharedSecret)
    || verifyWebhookSharedSecret(secret, urlSecret)
    || verifyWebhookSharedSecret(secret, pathSecret);
  if (!hmacValid && !sharedSecretValid) {
    console.warn('[whatsapp-command-webhook] unauthorized webhook', {
      authMode: signature ? 'invalid-hmac' : sharedSecret ? 'invalid-shared-secret' : urlSecret ? 'invalid-url-secret' : pathSecret ? 'invalid-path-secret' : 'missing',
    });
    return new Response('Unauthorized', { status: 401 });
  }
  let body;
  try { body = JSON.parse(rawBody); } catch { return new Response('Invalid JSON', { status: 400 }); }
  const inbound = extractWhapiCommand(body);
  if (!inbound.command) return new Response('OK', { status: 200 });
  const member = await findActiveMemberByWhatsAppPhone(db, inbound.phone);
  if (!member) return new Response('Unauthorized member', { status: 403 });
  const flowKey = FLOW_FOR_COMMAND[inbound.command];
  try {
    const token = createFlowToken({ memberId: member.id, phone: inbound.phone, flowKey, secret: process.env.WHATSAPP_FLOW_TOKEN_SECRET });
    await sendYCloudFlow({ phone: inbound.phone, flowKey, flowToken: token });
    await writeCommandAudit(db, { memberId: member.id, command: inbound.command, outcome: 'flow_sent', requestId: inbound.messageId });
    return new Response('OK');
  } catch (error) {
    console.error('[whatsapp-command-webhook] command failed', {
      command: inbound.command,
      failure: classifyWhatsAppCommandFailure(error),
    });
    await writeCommandAudit(db, { memberId: member.id, command: inbound.command, outcome: 'delivery_failed', requestId: inbound.messageId }).catch(() => {});
    return new Response('Service unavailable', { status: 503 });
  }
};
