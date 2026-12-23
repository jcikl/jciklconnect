import { Timestamp } from 'firebase-admin/firestore';

const LIST_URL = 'https://jcimalaysia.cc/roadmap/functions/event.php?role=administrator&view=&stat=event-level-manage&level=';
const DETAIL_URL = 'https://jcimalaysia.cc/roadmap/functions/event.php?role=administrator&stat=fetch-event&eventid=';
const PAGE_URL = 'https://jcimalaysia.cc/roadmap/event-details-public.php?eventid=';
const LEVELS = ['national', 'area', 'local', 'jci'];
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; JCIKLConnect/1.0)', Accept: 'application/json, text/plain, */*' };
const SOURCE = 'jci-malaysia-roadmap';
// An update writes both the project and its rollback snapshot, so stay below Firestore's 500-operation limit.
const MAX_BATCH_WRITES = 200;

const text = value => String(value ?? '').trim();
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function decodeHtml(raw) {
  return text(raw).replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/\s+/g, ' ');
}
function parseTime(raw) {
  const match = text(raw).match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (!match) return '';
  let hour = Number(match[1]); const suffix = match[3]?.toLowerCase();
  if (suffix === 'pm' && hour < 12) hour += 12;
  if (suffix === 'am' && hour === 12) hour = 0;
  return `${String(hour).padStart(2, '0')}:${match[2]}`;
}
function datesFromDatetime(datetime) {
  const [first = '', second = ''] = text(datetime).split(' - ');
  const start = first.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? '';
  return { start, end: second.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? start, startTime: parseTime(first), endTime: parseTime(second) };
}
function projectType(group) {
  const value = text(group).toLowerCase();
  if (value.includes('event')) return 'event';
  if (value.includes('program')) return 'program';
  if (value.includes('skill') || value.includes('development') || value.includes('training')) return 'skill_development';
  return 'project';
}
function projectStatus(status) {
  const value = text(status).toLowerCase();
  if (value === 'completed') return 'Completed';
  if (value === 'published') return 'Active';
  if (value === 'draft') return 'Draft';
  return 'Planning';
}
function coHosting(raw) { return (Array.isArray(raw) ? raw : text(raw).split(',')).map(text).filter(Boolean); }
async function fetchJson(url) {
  const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`JCI Malaysia request failed (${response.status})`);
  const body = await response.text();
  if (body.trimStart().startsWith('<')) throw new Error('JCI Malaysia returned HTML instead of JSON');
  return JSON.parse(body);
}
async function mapConcurrent(items, limit, worker) {
  const output = new Array(items.length); let index = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) { const current = index++; if (current >= items.length) return; output[current] = await worker(items[current]); }
  }));
  return output;
}

async function loadSourceEvents() {
  const levels = await Promise.all(LEVELS.map(async level => {
    try { const body = await fetchJson(`${LIST_URL}${level}`); return Array.isArray(body?.data) ? body.data : []; }
    catch (error) { console.warn('[jci-malaysia-project-sync] list level unavailable', { level, message: error.message }); return []; }
  }));
  const events = levels.flat().filter(event => text(event?.id));
  if (!events.length) throw new Error('JCI Malaysia returned no events');
  const detailRows = await mapConcurrent(events, 12, async event => {
    try {
      const raw = await fetchJson(`${DETAIL_URL}${encodeURIComponent(event.id)}`); const item = raw?.data ?? raw ?? {};
      return [String(event.id), { description: decodeHtml(item.desc ?? item.description), lgDesc: decodeHtml(item.lg_desc ?? item.long_description ?? item.lgDesc), coHosting: coHosting(item.cohosting), startTime: parseTime(item.start_time ?? item.startTime ?? item.start), endTime: parseTime(item.end_time ?? item.endTime ?? item.end) }];
    } catch { return [String(event.id), {}]; }
  });
  const details = new Map(detailRows);
  const pageRows = await mapConcurrent(events, 6, async event => {
    try {
      const response = await fetch(`${PAGE_URL}${encodeURIComponent(event.id)}`, { headers: { ...HEADERS, Accept: 'text/html,application/xhtml+xml' }, signal: AbortSignal.timeout(10000) });
      if (!response.ok) return [String(event.id), {}];
      const html = await response.text();
      const logoUrl = html.match(/property="og:image"\s+content="([^"]+)"/i)?.[1] ?? html.match(/content="([^"]+)"\s+property="og:image"/i)?.[1] ?? '';
      const pillar = [...html.matchAll(/<span[^>]+class="[^"]*badge[^"]*"[^>]*>\s*([^<]+?)\s*<\/span>/gi)].map(m => text(m[1])).find(value => /^(individual|community|business|international|lom|chapter)$/i.test(value));
      const prices = [...html.matchAll(/(?:MYR|RM)\s*([\d,]+(?:\.\d{1,2})?)/gi)].map(m => Number(m[1].replace(/,/g, ''))).filter(n => Number.isFinite(n) && n >= 0 && n < 100000);
      return [String(event.id), { logoUrl: text(logoUrl), pillar: pillar ? pillar.replace(/^./, c => c.toUpperCase()).replace(/^Lom$/, 'LOM') : '', ...(prices.length ? { priceMin: Math.min(...prices), ...(Math.max(...prices) !== Math.min(...prices) ? { priceMax: Math.max(...prices) } : {}) } : {}) }];
    } catch { return [String(event.id), {}]; }
  });
  const pages = new Map(pageRows);
  return events.map(event => {
    const dates = datesFromDatetime(event.datetime); const detail = details.get(String(event.id)) ?? {}; const page = pages.get(String(event.id)) ?? {};
    return { roadmapId: String(event.id), name: text(event.title), title: text(event.title), description: detail.description ?? '', lgDesc: detail.lgDesc ?? '', category: text(event.category), type: projectType(event.group), level: text(event.level) || 'Local', pillar: page.pillar || 'Community', status: projectStatus(event.status), proposedDate: dates.start, eventStartDate: dates.start, eventEndDate: dates.end, eventStartTime: detail.startTime || dates.startTime, eventEndTime: detail.endTime || dates.endTime, roadmapUrl: `${PAGE_URL}${encodeURIComponent(event.id)}`, hostingLo: text(event.chapter), coHosting: detail.coHosting ?? [], area: text(event.area), logoUrl: page.logoUrl ?? '', ...(page.priceMin !== undefined ? { priceMin: page.priceMin } : {}), ...(page.priceMax !== undefined ? { priceMax: page.priceMax } : {}) };
  }).filter(event => event.name && event.eventStartDate);
}

const SOURCE_FIELDS = ['name', 'title', 'description', 'lgDesc', 'category', 'type', 'level', 'pillar', 'status', 'proposedDate', 'eventStartDate', 'eventEndDate', 'eventStartTime', 'eventEndTime', 'roadmapId', 'roadmapUrl', 'hostingLo', 'coHosting', 'area', 'logoUrl', 'priceMin', 'priceMax'];
function managedPayload(event, syncedAt) {
  const payload = {};
  for (const key of SOURCE_FIELDS) if (event[key] !== undefined && event[key] !== '') payload[key] = event[key];
  return { ...payload, jciMalaysiaSync: { source: SOURCE, syncedAt } };
}

export async function syncJciMalaysiaProjects({ db, actor, mode }) {
  const runRef = db.collection('jciMalaysiaProjectSyncRuns').doc(); const startedAt = new Date().toISOString();
  await runRef.set({ source: SOURCE, mode, actor, status: 'running', startedAt, created: 0, updated: 0, unchanged: 0, failed: 0 });
  try {
    const [sourceEvents, existingSnapshot] = await Promise.all([loadSourceEvents(), db.collection('projects').where('roadmapId', '!=', null).get()]);
    const existing = new Map(existingSnapshot.docs.map(snapshot => [String(snapshot.data().roadmapId ?? ''), { ref: snapshot.ref, data: snapshot.data() }]).filter(([id]) => id));
    // The scheduled invocation is 16:00 UTC, which is midnight in Malaysia.
    // Derive the year in the business timezone so New Year's Day includes the new year.
    const currentYear = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kuala_Lumpur', year: 'numeric' }).format(new Date()));
    const createYears = new Set([String(currentYear), String(currentYear + 1)]); const syncedAt = new Date().toISOString();
    const writes = []; let created = 0; let updated = 0; let unchanged = 0;
    for (const event of sourceEvents) {
      const prior = existing.get(event.roadmapId);
      if (!prior && !createYears.has(event.eventStartDate.slice(0, 4))) continue;
      const external = managedPayload(event, syncedAt);
      if (prior) {
        const changed = Object.fromEntries(Object.entries(external).filter(([key, value]) => key !== 'jciMalaysiaSync' && !same(prior.data[key], value)));
        if (!Object.keys(changed).length) { unchanged += 1; continue; }
        writes.push({ kind: 'update', ref: prior.ref, before: Object.fromEntries(Object.keys(changed).map(key => [key, prior.data[key] ?? null])), data: { ...changed, jciMalaysiaSync: external.jciMalaysiaSync, updatedAt: Timestamp.now(), updatedBy: actor } }); updated += 1;
      } else {
        writes.push({ kind: 'create', ref: db.collection('projects').doc(), data: { ...external, budget: 0, spent: 0, completion: 0, teamSize: 0, version: 1, organizerId: '', submittedBy: actor, committee: [{ role: 'Organising Chairperson', memberId: '', tasks: [{ title: '', dueDate: '' }] }], createdAt: Timestamp.now(), updatedAt: Timestamp.now() } }); created += 1;
      }
    }
    for (let start = 0; start < writes.length; start += MAX_BATCH_WRITES) {
      const batch = db.batch();
      for (const write of writes.slice(start, start + MAX_BATCH_WRITES)) {
        if (write.kind === 'update') { batch.set(runRef.collection('before').doc(write.ref.id), { projectId: write.ref.id, fields: write.before, capturedAt: syncedAt }); batch.update(write.ref, write.data); }
        else batch.set(write.ref, write.data);
      }
      await batch.commit();
    }
    const counts = { source: sourceEvents.length, created, updated, unchanged, failed: 0 };
    await runRef.update({ status: 'completed', completedAt: new Date().toISOString(), ...counts });
    await db.collection('auditLog').add({ action: 'jci_malaysia_projects_synced', targetCollection: 'projects', targetId: runRef.id, performedBy: actor, createdAt: Timestamp.now(), metadata: { source: SOURCE, mode, ...counts } });
    console.log('[jci-malaysia-project-sync] completed', { runId: runRef.id, ...counts });
    return { runId: runRef.id, ...counts };
  } catch (error) {
    await runRef.update({ status: 'failed', completedAt: new Date().toISOString(), error: text(error?.message).slice(0, 500) }).catch(() => {});
    throw error;
  }
}
