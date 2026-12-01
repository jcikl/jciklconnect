import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, randomBytes } from 'node:crypto';
import { encryptFlowResponse, normalizeFlowPrivateKey } from '../functions/whatsapp-flow-data.mjs';

test('normalizes quoted Netlify PEM values without changing the key body', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\\nkey-data\\n-----END RSA PRIVATE KEY-----';
  assert.equal(normalizeFlowPrivateKey(`"${pem}"`), pem.replace(/\\n/g, '\n'));
});

test('encrypts a Flow response with the inverted request IV', () => {
  const key = randomBytes(16);
  const requestIv = randomBytes(16);
  const encrypted = Buffer.from(encryptFlowResponse({ data: { status: 'active' } }, key, requestIv), 'base64');
  const responseIv = Buffer.from(requestIv.map(byte => byte ^ 0xff));
  const decipher = createDecipheriv('aes-128-gcm', key, responseIv);
  decipher.setAuthTag(encrypted.subarray(-16));
  const plaintext = Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]);
  assert.deepEqual(JSON.parse(plaintext.toString('utf8')), { data: { status: 'active' } });
});
