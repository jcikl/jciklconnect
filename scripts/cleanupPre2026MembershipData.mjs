/**
 * Remove obsolete membership-finance data before 2026.
 *
 * Safe by default: this script only reports candidates.
 * Destructive execution requires BOTH flags:
 *   node scripts/cleanupPre2026MembershipData.mjs --apply --confirm-delete-before-2026
 *
 * The run writes a small audit record before deleting each document. It never
 * prints member names, email addresses, phone numbers, amounts, or credentials.
 */
import { readFileSync } from 'node:fs';
import { cert, initializeApp } from 'firebase-admin/app';
import { FieldPath, FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';

const expectedProject = 'jci-lo-management-app';
const cutoffYear = 2026;
const apply = process.argv.includes('--apply');
const confirmed = process.argv.includes('--confirm-delete-before-2026');
if (apply && !confirmed) throw new Error('Refusing deletion: add --confirm-delete-before-2026.');
if (process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Refusing to run against an emulator.');

const credentials = JSON.parse(readFileSync(new URL('../serviceAccountKey.json', import.meta.url), 'utf8'));
if (credentials.project_id !== expectedProject) throw new Error('Unexpected Firebase project; refusing to run.');
initializeApp({ credential: cert(credentials), projectId: expectedProject });
const db = getFirestore();
const runId = `pre2026_${new Date().toISOString().replace(/[-:.TZ]/g, '')}`;
const counts = Object.create(null);
const candidates = [];

function count(kind) { counts[kind] = (counts[kind] || 0) + 1; }
function yearOf(value) {
  if (value?.toDate) return value.toDate().getFullYear();
  const year = new Date(value || '').getFullYear();
  return Number.isFinite(year) ? year : null;
}
function membershipYear(data) {
  const fromProject = String(data.projectId || '').match(/^(\d{4})\s+membership$/i)?.[1];
  return Number(data.year || fromProject || yearOf(data.date) || 0) || null;
}
function addCandidate(collection, id, reason) {
  candidates.push({ collection, id, reason });
  count(`${collection}:${reason}`);
}

async function readAll(collectionName) {
  const out = [];
  let cursor;
  while (true) {
    let q = db.collection(collectionName).orderBy(FieldPath.documentId()).limit(400);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    out.push(...page.docs);
    if (page.size < 400) return out;
    cursor = page.docs.at(-1);
  }
}

const memberDocs = await readAll('members');
for (const snap of memberDocs) {
  const data = snap.data();
  for (const source of [data.membership, data.jciCareer?.membershipDuesHistory]) {
    if (!source || typeof source !== 'object') continue;
    for (const year of Object.keys(source)) {
      if (/^\d{4}$/.test(year) && Number(year) < cutoffYear) {
        addCandidate('members', snap.id, `remove_${source === data.membership ? 'legacy' : 'history'}_${year}`);
      }
    }
  }
}

const txDocs = await readAll('transactions');
const duplicateKeys = new Map();
for (const snap of txDocs) {
  const data = snap.data();
  if (data.category !== 'Membership') continue;
  const year = membershipYear(data);
  if (year && year < cutoffYear) addCandidate('transactions', snap.id, 'pre2026_membership');
  if (data.memberId == null && (!year || year < cutoffYear)) addCandidate('transactions', snap.id, 'unlinked_membership');
  const key = data.idempotencyKey || (data.toyyibBillCode ? `bill:${data.toyyibBillCode}` : null);
  if (key) {
    const list = duplicateKeys.get(key) || [];
    list.push(snap);
    duplicateKeys.set(key, list);
  }
}
for (const docs of duplicateKeys.values()) {
  if (docs.length < 2) continue;
  const ordered = [...docs].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (const duplicate of ordered.slice(1)) {
    const year = membershipYear(duplicate.data());
    if (year && year < cutoffYear) addCandidate('transactions', duplicate.id, 'exact_duplicate');
  }
}

const txIds = new Set(txDocs.map(d => d.id));
const splitDocs = await readAll('transactionSplits');
for (const snap of splitDocs) {
  const data = snap.data();
  const year = Number(data.year || 0) || null;
  if (!txIds.has(data.parentTransactionId) && (!year || year < cutoffYear)) {
    addCandidate('transactionSplits', snap.id, 'orphan');
  }
}

const billDocs = await readAll('toyyibBills');
for (const snap of billDocs) {
  const data = snap.data();
  const year = Number(data.year || String(data.billName || '').match(/^(\d{4})\s/)?.[1] || 0) || null;
  if (data.isSandbox === true && (!year || year < cutoffYear)) {
    addCandidate('toyyibBills', snap.id, 'sandbox_test_bill');
  }
}

const grouped = new Map();
for (const item of candidates) {
  // A non-member document must be deleted once even if it matches two cleanup
  // rules. Member records keep one entry per field so multiple years are removed.
  const key = item.collection === 'members'
    ? `${item.collection}/${item.id}/${item.reason}`
    : `${item.collection}/${item.id}`;
  const existing = grouped.get(key);
  grouped.set(key, existing ? { ...existing, reason: `${existing.reason},${item.reason}` } : item);
}
const plan = [...grouped.values()];
console.log(JSON.stringify({ project: expectedProject, cutoffYear, mode: apply ? 'APPLY' : 'DRY_RUN', runId, counts, candidates: plan.length }));
if (!apply) process.exit(0);

const auditRef = db.collection('financeCleanupRuns').doc(runId);
await auditRef.set({ runId, kind: 'pre2026_membership_cleanup', cutoffYear, startedAt: Timestamp.now(), status: 'started', candidates: plan.length });

let batch = db.batch();
let writes = 0;
const flush = async () => { if (writes) { await batch.commit(); batch = db.batch(); writes = 0; } };
for (const item of plan) {
  const ref = db.collection(item.collection).doc(item.id);
  const audit = db.collection('financeCleanupRuns').doc(runId).collection('deletions').doc();
  batch.set(audit, { collection: item.collection, documentId: item.id, reason: item.reason, deletedAt: Timestamp.now() });
  if (item.collection === 'members') {
    const match = item.reason.match(/^remove_(legacy|history)_(\d{4})$/);
    if (!match) throw new Error(`Unexpected member cleanup reason: ${item.reason}`);
    const path = match[1] === 'legacy'
      ? new FieldPath('membership', match[2])
      : new FieldPath('jciCareer', 'membershipDuesHistory', match[2]);
    batch.update(ref, path, FieldValue.delete());
  } else {
    batch.delete(ref);
  }
  writes += 2;
  if (writes >= 480) await flush();
}
await flush();
await auditRef.set({ status: 'completed', completedAt: Timestamp.now(), deleted: plan.length }, { merge: true });
console.log(JSON.stringify({ runId, status: 'completed', deleted: plan.length }));
