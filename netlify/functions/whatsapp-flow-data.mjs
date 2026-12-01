import { db, hasAdminCredentials } from '../lib/firebaseAdmin.mjs';
import { getFlowData } from '../lib/whatsappFlowActions.mjs';
import { verifyFlowToken } from '../lib/whatsappAutomation.mjs';
import { constants, createCipheriv, createDecipheriv, createPrivateKey, privateDecrypt } from 'node:crypto';

const TAG_LENGTH = 16;

export const normalizeFlowPrivateKey = pem => {
  if (!pem) return null;

  const trimmed = pem.trim();
  const unquoted = (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ? trimmed.slice(1, -1)
    : trimmed;

  return unquoted
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n?/g, '\n');
};

export const getFlowPrivateKeyFormat = pem => {
  if (!pem) return 'missing';
  const firstLine = pem.split('\n', 1)[0];
  if (firstLine === '-----BEGIN RSA PRIVATE KEY-----' || firstLine === '-----BEGIN PRIVATE KEY-----') return 'supported-private-pem';
  if (firstLine === '-----BEGIN ENCRYPTED PRIVATE KEY-----') return 'encrypted-private-pem';
  if (firstLine === '-----BEGIN PUBLIC KEY-----' || firstLine === '-----BEGIN RSA PUBLIC KEY-----') return 'public-pem';
  return 'unrecognized';
};

const flowPrivateKey = () => normalizeFlowPrivateKey(process.env.WHATSAPP_FLOW_PRIVATE_KEY);

const decryptRequest = body => {
  if (!body?.encrypted_aes_key || !body?.encrypted_flow_data || !body?.initial_vector) throw new Error('Missing encrypted Flow payload');
  const key = privateDecrypt({
    key: createPrivateKey(flowPrivateKey()),
    padding: constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256',
  }, Buffer.from(body.encrypted_aes_key, 'base64'));
  const iv = Buffer.from(body.initial_vector, 'base64');
  const payload = Buffer.from(body.encrypted_flow_data, 'base64');
  if (key.length !== 16 || iv.length !== 16 || payload.length <= TAG_LENGTH) throw new Error('Invalid encrypted Flow payload');
  const decipher = createDecipheriv('aes-128-gcm', key, iv);
  decipher.setAuthTag(payload.subarray(-TAG_LENGTH));
  const plaintext = Buffer.concat([decipher.update(payload.subarray(0, -TAG_LENGTH)), decipher.final()]);
  return { request: JSON.parse(plaintext.toString('utf8')), key, iv };
};

export const encryptFlowResponse = (response, key, iv) => {
  const flippedIv = Buffer.from(iv.map(byte => byte ^ 0xff));
  const cipher = createCipheriv('aes-128-gcm', key, flippedIv);
  return Buffer.concat([cipher.update(JSON.stringify(response), 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
};

const reply = (response, encryption) => new Response(encryptFlowResponse(response, encryption.key, encryption.iv), {
  status: 200,
  headers: { 'Content-Type': 'text/plain; charset=utf-8' },
});

export default async req => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  if (!hasAdminCredentials || !db) return Response.json({ error: 'Service unavailable' }, { status: 503 });
  let encryption;
  try { encryption = decryptRequest(await req.json()); } catch (error) {
    const privateKey = flowPrivateKey();
    console.error('[whatsapp-flow-data] unable to decrypt Flow request', {
      message: error instanceof Error ? error.message : 'unknown',
      privateKeyFormat: getFlowPrivateKeyFormat(privateKey),
      privateKeyPresent: Boolean(privateKey),
    });
    return new Response('Unable to decrypt Flow request', { status: 421 });
  }
  const { request } = encryption;
  if (request.action === 'ping') return reply({ data: { status: 'active' } }, encryption);
  if (request.data?.error) return reply({ data: { acknowledged: true } }, encryption);
  const flowToken = typeof request.flow_token === 'string' ? request.flow_token : '';
  // Meta's encrypted endpoint health check does not include an application Flow token.
  // It must receive a valid encrypted 200 response, but never member data or mutation access.
  if (!flowToken && request.action !== 'data_exchange') return reply({ data: { status: 'active' } }, encryption);
  const token = verifyFlowToken(flowToken, process.env.WHATSAPP_FLOW_TOKEN_SECRET);
  if (!token) return reply({ screen: request.screen ?? 'WELCOME', data: { error_message: 'This session has expired. Please send the command again.' } }, encryption);
  try {
    const result = await getFlowData({ db, token, flowToken, action: request.action, screen: request.screen, data: request.data ?? {} });
    return reply(result, encryption);
  } catch (error) {
    console.error('[whatsapp-flow-data] request failed', { flowKey: token.flowKey, memberId: token.memberId, action: request.action });
    return reply({ screen: request.screen ?? 'WELCOME', data: { error_message: 'Unable to complete this request. Please try again.' } }, encryption);
  }
};
