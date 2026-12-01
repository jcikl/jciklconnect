import { db, hasAdminCredentials } from '../lib/firebaseAdmin.mjs';
import { getFlowData } from '../lib/whatsappFlowActions.mjs';
import { verifyFlowToken } from '../lib/whatsappAutomation.mjs';

export default async req => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  if (!hasAdminCredentials || !db) return Response.json({ error: 'Service unavailable' }, { status: 503 });
  let request;
  try { request = await req.json(); } catch { return Response.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (request.action === 'ping') return Response.json({ data: { status: 'active' } });
  if (request.data?.error) return Response.json({ data: { acknowledged: true } });
  const flowToken = typeof request.flow_token === 'string' ? request.flow_token : '';
  // Meta's endpoint health check does not include an application Flow token.
  // It must receive a 200 response, but it must never gain member data or
  // permission to invoke a mutating data exchange.
  if (!flowToken && request.action !== 'data_exchange') return Response.json({ data: { status: 'active' } });
  const token = verifyFlowToken(flowToken, process.env.WHATSAPP_FLOW_TOKEN_SECRET);
  if (!token) return Response.json({ screen: request.screen ?? 'WELCOME', data: { error_message: 'This session has expired. Please send the command again.' } }, { status: 401 });
  try {
    const result = await getFlowData({ db, token, flowToken, action: request.action, screen: request.screen, data: request.data ?? {} });
    return Response.json(result);
  } catch (error) {
    console.error('[whatsapp-flow-data] request failed', { flowKey: token.flowKey, memberId: token.memberId, action: request.action });
    return Response.json({ screen: request.screen ?? 'WELCOME', data: { error_message: 'Unable to complete this request. Please try again.' } }, { status: 400 });
  }
};
