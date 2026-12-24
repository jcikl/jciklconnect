/** Remove obsolete referral fields without deleting documents. Default is a counts-only dry run.
 * node scripts/cleanupLegacyReferrals.mjs
 * node scripts/cleanupLegacyReferrals.mjs --apply
 * Requires serviceAccountKey.json for the configured project.
 */
import { readFileSync } from 'node:fs';
import { cert, initializeApp } from 'firebase-admin/app';
import { FieldPath, FieldValue, getFirestore } from 'firebase-admin/firestore';

const expectedProject = 'jci-lo-management-app';
const credentials = JSON.parse(readFileSync(new URL('../serviceAccountKey.json', import.meta.url), 'utf8'));
if (credentials.project_id !== expectedProject || process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error('Unexpected project or emulator: refusing to run.');
}
initializeApp({ credential: cert(credentials), projectId: expectedProject });
const db = getFirestore();
const apply = process.argv.includes('--apply');
const fields = {
  members: [
    ['idealReferralIndustry'], ['idealReferral'], ['idealReferrals'], ['idealReferralTypes'],
    ['business', 'idealReferrals'], ['business', 'idealReferralTypes'],
    ['interestedIndustries'], ['business', 'interestedIndustries'],
  ],
  memberCards: [['idealReferrals'], ['idealReferralTypes'], ['idealReferralIndustry'], ['interestedIndustries']],
  publicBusinessListings: [['idealReferralTypes'], ['idealReferrals'], ['idealReferralIndustry'], ['interestedIndustries']],
};
const hasPath = (data, path) => path.every(key => {
  if (!data || typeof data !== 'object' || !Object.hasOwn(data, key)) return false;
  data = data[key];
  return true;
});

console.log(`Project: ${expectedProject}; mode: ${apply ? 'APPLY' : 'DRY RUN'}`);
for (const [collection, paths] of Object.entries(fields)) {
  let cursor;
  let scanned = 0;
  let matched = 0;
  let updated = 0;
  const counts = Object.fromEntries(paths.map(path => [path.join('.'), 0]));
  do {
    let query = db.collection(collection).orderBy(FieldPath.documentId()).limit(200);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    cursor = page.docs.at(-1);
    scanned += page.size;
    const batch = db.batch();
    let writes = 0;
    for (const doc of page.docs) {
      const present = paths.filter(path => hasPath(doc.data(), path));
      if (!present.length) continue;
      matched++;
      for (const path of present) counts[path.join('.')]++;
      if (apply) {
        const updates = present.flatMap(path => [new FieldPath(...path), FieldValue.delete()]);
        batch.update(doc.ref, ...updates, { lastUpdateTime: doc.updateTime });
        writes++;
      }
    }
    if (writes) {
      await batch.commit();
      updated += writes;
    }
    if (page.size < 200) break;
  } while (true);
  console.log(JSON.stringify({ collection, scanned, matched, updated, fields: counts }));
}
