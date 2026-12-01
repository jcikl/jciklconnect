import { db, hasAdminCredentials } from '../lib/firebaseAdmin.mjs';
import { executeFlowAction } from '../lib/whatsappFlowActions.mjs';
import { verifyFlowToken, verifyWebhookHmac } from '../lib/whatsappAutomation.mjs';

// Handles providers that forward the final Flow response as a webhook rather than
// completing via the data endpoint. Its HMAC secret is independent from Whapi.
export default async req => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  if (!hasAdminCredentials || !db) return Response.json({ error: 'Service unavailable' }, { status: 503 });
  const rawBody = await req.text();
  const signature = req.headers.get('x-ycloud-signature') ?? req.headers.get('x-webhook-signature') ?? '';
  if (!verifyWebhookHmac(process.env.YCLOUD_WEBHOOK_SECRET, rawBody, signature)) return new Response('Unauthorized', { status: 401 });
  let body;
  try { body = JSON.parse(rawBody); } catch { return new Response('Invalid JSON', { status: 400 }); }
  const payload = body?.flowResponse ?? body?.data ?? body;
  const token = verifyFlowToken(payload.flow_token ?? payload.flowToken, process.env.WHATSAPP_FLOW_TOKEN_SECRET);
  if (!token) return new Response('Invalid Flow token', { status: 401 });
  try {
    const result = await executeFlowAction({ db, memberId: token.memberId, phone: token.phone, flowKey: token.flowKey, action: payload.action ?? payload.operation, payload: payload.payload ?? payload, sessionNonce: token.nonce });
    return Response.json({ success: true, result: result.message });
  } catch (error) {
    console.error('[whatsapp-flow-response] response failed', { flowKey: token.flowKey, memberId: token.memberId });
    return Response.json({ error: 'Unable to process Flow response' }, { status: 400 });
  }
};
