import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';

const MAX_AVATAR_BYTES = 512 * 1024;
const ALLOWED_IMAGE_TYPES = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
]);

function fail(message) {
  throw new Error(message);
}

function safeEqual(left, right) {
  return Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.length === right.length && timingSafeEqual(left, right);
}

function decodeBase64(value, field) {
  if (typeof value !== 'string' || !value) fail(`Missing ${field}`);
  const decoded = Buffer.from(value, 'base64');
  if (!decoded.length) fail(`Invalid ${field}`);
  return decoded;
}

function imageType(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

function verifiedCdnUrl(value) {
  let url;
  try { url = new URL(value); } catch { fail('Invalid uploaded photo'); }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.whatsapp.net')) fail('Invalid uploaded photo');
  return url;
}

function verifiedCloudinaryUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  return url.protocol === 'https:' && url.hostname === 'res.cloudinary.com' ? url : null;
}

function imageFromPayload(payload) {
  const media = payload?.media ?? payload?.avatarPhoto;
  const candidates = Array.isArray(media) ? media : media ? [media] : [];
  if (!candidates.length) return null;
  if (candidates.length !== 1 || !candidates[0] || typeof candidates[0] !== 'object') fail('Upload one profile photo only');
  return candidates[0];
}

/** Decrypts an encrypted WhatsApp Flow PhotoPicker item after validating its integrity. */
export async function decryptFlowProfilePhoto(payload, fetchImpl = fetch) {
  const media = imageFromPayload(payload);
  if (!media) return null;
  const metadata = media.encryption_metadata;
  if (!metadata || typeof metadata !== 'object') fail('Invalid uploaded photo');
  const cdnUrl = verifiedCdnUrl(media.cdn_url);
  const response = await fetchImpl(cdnUrl, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) fail('Unable to retrieve uploaded photo');
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > MAX_AVATAR_BYTES + 64 * 1024) fail('Profile photo is too large');
  const encrypted = Buffer.from(await response.arrayBuffer());
  if (!encrypted.length || encrypted.length > MAX_AVATAR_BYTES + 64 * 1024) fail('Profile photo is too large');

  const encryptedHash = decodeBase64(metadata.encrypted_hash, 'photo hash');
  if (!safeEqual(createHash('sha256').update(encrypted).digest(), encryptedHash)) fail('Uploaded photo integrity check failed');
  const key = decodeBase64(metadata.encryption_key, 'photo encryption key');
  const iv = decodeBase64(metadata.iv, 'photo initialization vector');
  const hmacKey = decodeBase64(metadata.hmac_key, 'photo HMAC key');
  if (key.length !== 32 || iv.length !== 16 || encrypted.length <= 10) fail('Invalid uploaded photo');
  const ciphertext = encrypted.subarray(0, -10);
  const tag = encrypted.subarray(-10);
  const expectedTag = createHmac('sha256', hmacKey).update(Buffer.concat([iv, ciphertext])).digest().subarray(0, 10);
  if (!safeEqual(tag, expectedTag)) fail('Uploaded photo integrity check failed');

  let plaintext;
  try {
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    fail('Unable to decrypt uploaded photo');
  }
  if (!plaintext.length || plaintext.length > MAX_AVATAR_BYTES) fail('Profile photo is too large');
  const plaintextHash = decodeBase64(metadata.plaintext_hash, 'photo plaintext hash');
  if (!safeEqual(createHash('sha256').update(plaintext).digest(), plaintextHash)) fail('Uploaded photo integrity check failed');
  const mimeType = imageType(plaintext);
  if (!mimeType) fail('Use a JPEG or PNG profile photo');
  return { buffer: plaintext, mimeType };
}

function cloudinaryConfig() {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret) fail('Profile photo uploads are not configured');
  return { cloudName, apiKey, apiSecret };
}

function safeMemberId(memberId) {
  const value = String(memberId || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 96);
  if (!value) fail('Invalid member');
  return value;
}

function signedCloudinaryFields(values, apiSecret) {
  const source = Object.entries(values).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('&');
  return createHash('sha1').update(`${source}${apiSecret}`).digest('hex');
}

export async function uploadFlowProfilePhoto({ buffer, mimeType, memberId }, fetchImpl = fetch) {
  const extension = ALLOWED_IMAGE_TYPES.get(mimeType);
  if (!extension || !Buffer.isBuffer(buffer) || buffer.length > MAX_AVATAR_BYTES) fail('Invalid profile photo');
  const { cloudName, apiKey, apiSecret } = cloudinaryConfig();
  const folder = `jciklconnect/members/${safeMemberId(memberId)}/avatar`;
  const publicId = `whatsapp-${Date.now()}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signedCloudinaryFields({ folder, public_id: publicId, timestamp }, apiSecret);
  const body = new FormData();
  body.set('file', new Blob([buffer], { type: mimeType }), `profile.${extension}`);
  body.set('api_key', apiKey);
  body.set('timestamp', String(timestamp));
  body.set('folder', folder);
  body.set('public_id', publicId);
  body.set('signature', signature);
  const response = await fetchImpl(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`, { method: 'POST', body, signal: AbortSignal.timeout(12_000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !verifiedCloudinaryUrl(data.secure_url)) fail('Unable to save profile photo');
  return { avatarUrl: data.secure_url, publicId: `${folder}/${publicId}` };
}

export async function profileAvatarFlowImage(avatarUrl, fetchImpl = fetch) {
  const url = verifiedCloudinaryUrl(avatarUrl);
  if (!url) return null;
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(6_000) });
  if (!response.ok) return null;
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > 240 * 1024) return null;
  const buffer = Buffer.from(await response.arrayBuffer());
  const mimeType = imageType(buffer);
  if (!mimeType || buffer.length > 240 * 1024) return null;
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}
