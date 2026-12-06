/**
 * Disable Share My Card for every member document and make every member-card
 * projection non-public. This deliberately keeps memberCards documents for
 * internal directory use; it only removes their external visibility and the
 * sensitive fields that must not remain on an unshared card.
 *
 *   node scripts/disableAllMemberCardSharing.mjs           # dry run
 *   node scripts/disableAllMemberCardSharing.mjs --apply   # production write
 *
 * Credentials: FIREBASE_ADMIN_* from .env, or the Firestore emulator.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FieldValue } from 'firebase-admin/firestore';
import { buildMemberCard, shouldHaveCard } from '../utils/memberCard.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^(FIREBASE_ADMIN_[A-Z_]+)=(.*)$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^"|"$/g, '');
  }
}

const { db } = await import(pathToFileURL(path.join(root, 'netlify/lib/firebaseAdmin.mjs')).href);
if (!db) {
  console.error('Firebase Admin credentials are not configured.');
  process.exit(1);
}

const APPLY = process.argv.includes('--apply');
const WRITES_PER_BATCH = 400;
const ACTOR = 'script:disableAllMemberCardSharing';

function cardMatches(existing, expected) {
  if (!existing) return false;
  const { updatedAt: _existingUpdatedAt, ...existingComparable } = existing;
  const { updatedAt: _expectedUpdatedAt, ...expectedComparable } = expected;
  return JSON.stringify(existingComparable) === JSON.stringify(expectedComparable);
}

console.log(`target: ${process.env.FIRESTORE_EMULATOR_HOST ? 'Firestore emulator' : 'configured Firebase project'}`);
console.log(APPLY ? 'mode: APPLY (writes)' : 'mode: DRY RUN (no writes)');

const [memberSnap, cardSnap, listingSnap] = await Promise.all([
  db.collection('members').get(),
  db.collection('memberCards').get(),
  db.collection('publicBusinessListings').get(),
]);

const existingCards = new Map(cardSnap.docs.map(doc => [doc.id, doc.data()]));
const publicListings = new Map(listingSnap.docs.map(doc => [doc.id, doc.data()]));
const operations = [];
let memberUpdates = 0;
let cardRefreshes = 0;
let legacyCardLocks = 0;
let publicListingDeletes = 0;
const nowIso = new Date().toISOString();
const now = new Date();

for (const doc of memberSnap.docs) {
  const member = { id: doc.id, ...doc.data() };
  const after = { ...member, privacy: { ...(member.privacy ?? {}), shareCardInternationally: false } };
  if (member.privacy?.shareCardInternationally !== false) {
    operations.push({ type: 'member', ref: doc.ref });
    memberUpdates += 1;
  }

  const existingCard = existingCards.get(doc.id);
  existingCards.delete(doc.id);
  if (publicListings.delete(doc.id)) {
    operations.push({ type: 'public-listing', ref: db.collection('publicBusinessListings').doc(doc.id) });
    publicListingDeletes += 1;
  }
  if (shouldHaveCard(after)) {
    const card = buildMemberCard(after, nowIso);
    if (!cardMatches(existingCard, card)) {
      operations.push({ type: 'card', ref: db.collection('memberCards').doc(doc.id), card });
      cardRefreshes += 1;
    }
  } else if (existingCard?.international === true || existingCard?.phone || existingCard?.socials || existingCard?.specialOffers) {
    operations.push({ type: 'legacy-card', ref: db.collection('memberCards').doc(doc.id) });
    legacyCardLocks += 1;
  }
}

// A card without a corresponding member is not useful externally. Keep its
// document untouched except for removing public visibility and contact fields.
for (const [id, card] of existingCards) {
  if (card?.international !== true && !card?.phone && !card?.socials && !card?.specialOffers) continue;
  operations.push({ type: 'legacy-card', ref: db.collection('memberCards').doc(id) });
  legacyCardLocks += 1;
}

// Listings without a current member cannot have a valid sharing consent.
for (const id of publicListings.keys()) {
  operations.push({ type: 'public-listing', ref: db.collection('publicBusinessListings').doc(id) });
  publicListingDeletes += 1;
}

console.log(`members scanned: ${memberSnap.size}`);
console.log(`members set to shareCardInternationally=false: ${memberUpdates}`);
console.log(`qualifying member cards refreshed as private: ${cardRefreshes}`);
console.log(`legacy/orphan cards locked as private: ${legacyCardLocks}`);
console.log(`public Business Connect listings to delete: ${publicListingDeletes}`);
console.log(`total writes: ${operations.length}`);

if (!APPLY) {
  console.log('Dry run complete — no documents were changed.');
  process.exit(0);
}

let written = 0;
for (let start = 0; start < operations.length; start += WRITES_PER_BATCH) {
  const batch = db.batch();
  for (const operation of operations.slice(start, start + WRITES_PER_BATCH)) {
    if (operation.type === 'member') {
      batch.update(operation.ref, {
        'privacy.shareCardInternationally': false,
        updatedAt: now,
        updatedBy: ACTOR,
      });
    } else if (operation.type === 'card') {
      batch.set(operation.ref, operation.card);
    } else if (operation.type === 'public-listing') {
      batch.delete(operation.ref);
    } else {
      batch.update(operation.ref, {
        international: false,
        phone: FieldValue.delete(),
        socials: FieldValue.delete(),
        specialOffers: FieldValue.delete(),
        updatedAt: nowIso,
      });
    }
  }
  await batch.commit();
  written += Math.min(WRITES_PER_BATCH, operations.length - start);
  console.log(`committed ${written}/${operations.length}`);
}

console.log('Completed: all member cards are private.');
