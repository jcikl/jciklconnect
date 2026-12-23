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
const cancelledError = () => Object.assign(new Error('This JCI Malaysia sync was cancelled.'), { code: 'sync-cancelled' });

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
function malaysiaToday() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kuala_Lumpur', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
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
async function mapConcurrent(items, limit, worker, onProgress, shouldCancel) {
  const output = new Array(items.length); let index = 0; let completed = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = index++;
      if (current >= items.length) return;
      await shouldCancel?.();
      output[current] = await worker(items[current]);
      await onProgress?.(++completed, items.length);
    }
  }));
  return output;
}

async function loadSourceEvents({ onProgress, onFailure, onlyRoadmapIds, startDateMin, shouldCancel } = {}) {
  await shouldCancel?.();
  await onProgress?.({ phase: 'loading_list', progressPercent: 5, processed: 0, total: 0 });
  const levels = await Promise.all(LEVELS.map(async level => {
    try { const body = await fetchJson(`${LIST_URL}${level}`); return Array.isArray(body?.data) ? body.data : []; }
    catch (error) {
      console.warn('[jci-malaysia-project-sync] list level unavailable', { level, message: error.message });
      onFailure?.({ id: `list-${level}`, phase: 'loading_list', code: 'listing_unavailable', summary: `Could not read the ${level} activity list.` });
      return [];
    }
  }));
  await shouldCancel?.();
  const allEvents = levels.flat().filter(event => text(event?.id));
  const currentAndFutureEvents = startDateMin
    ? allEvents.filter(event => datesFromDatetime(event.datetime).start >= startDateMin)
    : allEvents;
  const events = onlyRoadmapIds?.size ? currentAndFutureEvents.filter(event => onlyRoadmapIds.has(String(event.id))) : currentAndFutureEvents;
  if (!events.length) throw new Error('JCI Malaysia returned no events');
  await onProgress?.({ phase: 'loading_details', progressPercent: 15, processed: 0, total: events.length });
  const detailRows = await mapConcurrent(events, 12, async event => {
    try {
      const raw = await fetchJson(`${DETAIL_URL}${encodeURIComponent(event.id)}`); const item = raw?.data ?? raw ?? {};
      return [String(event.id), { description: decodeHtml(item.desc ?? item.description), lgDesc: decodeHtml(item.lg_desc ?? item.long_description ?? item.lgDesc), coHosting: coHosting(item.cohosting), startTime: parseTime(item.start_time ?? item.startTime ?? item.start), endTime: parseTime(item.end_time ?? item.endTime ?? item.end) }];
    } catch (error) {
      if (error?.code === 'sync-cancelled') throw error;
      onFailure?.({ id: String(event.id), roadmapId: String(event.id), phase: 'loading_details', code: 'detail_unavailable', summary: 'Could not read this activity\'s details.' });
      return [String(event.id), {}];
    }
  }, (processed, total) => onProgress?.({ phase: 'loading_details', progressPercent: 15 + Math.round((processed / total) * 40), processed, total }), shouldCancel);
  const details = new Map(detailRows);
  await onProgress?.({ phase: 'loading_media', progressPercent: 55, processed: 0, total: events.length });
  const pageRows = await mapConcurrent(events, 6, async event => {
    try {
      const response = await fetch(`${PAGE_URL}${encodeURIComponent(event.id)}`, { headers: { ...HEADERS, Accept: 'text/html,application/xhtml+xml' }, signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error(`Page request failed (${response.status})`);
      const html = await response.text();
      const logoUrl = html.match(/property="og:image"\s+content="([^"]+)"/i)?.[1] ?? html.match(/content="([^"]+)"\s+property="og:image"/i)?.[1] ?? '';
      const pillar = [...html.matchAll(/<span[^>]+class="[^"]*badge[^"]*"[^>]*>\s*([^<]+?)\s*<\/span>/gi)].map(m => text(m[1])).find(value => /^(individual|community|business|international|lom|chapter)$/i.test(value));
      const prices = [...html.matchAll(/(?:MYR|RM)\s*([\d,]+(?:\.\d{1,2})?)/gi)].map(m => Number(m[1].replace(/,/g, ''))).filter(n => Number.isFinite(n) && n >= 0 && n < 100000);
      return [String(event.id), { logoUrl: text(logoUrl), pillar: pillar ? pillar.replace(/^./, c => c.toUpperCase()).replace(/^Lom$/, 'LOM') : '', ...(prices.length ? { priceMin: Math.min(...prices), ...(Math.max(...prices) !== Math.min(...prices) ? { priceMax: Math.max(...prices) } : {}) } : {}) }];
    } catch (error) {
      if (error?.code === 'sync-cancelled') throw error;
      onFailure?.({ id: `${event.id}-media`, roadmapId: String(event.id), phase: 'loading_media', code: 'media_unavailable', summary: 'Could not read this activity\'s public media details.' });
      return [String(event.id), {}];
    }
  }, (processed, total) => onProgress?.({ phase: 'loading_media', progressPercent: 55 + Math.round((processed / total) * 15), processed, total }), shouldCancel);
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

async function commitWithRetry(batch, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try { await batch.commit(); return; }
    catch (error) { lastError = error; if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, attempt * 500)); }
  }
  throw lastError;
}

export async function syncJciMalaysiaProjects({ db, actor, mode, retryRunId } = {}) {
  const now = Date.now();
  const activeRuns = await db.collection('jciMalaysiaProjectSyncRuns').where('status', 'in', ['queued', 'running']).limit(5).get();
  for (const active of activeRuns.docs) {
    const started = Date.parse(active.data().startedAt ?? '');
    if (Number.isFinite(started) && now - started > 20 * 60 * 1000) {
      await active.ref.update({ status: 'failed', phase: 'finalizing', completedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), errorCode: 'stalled', errorSummary: 'The sync stopped reporting progress for more than 20 minutes.' });
    } else {
      const error = new Error('A JCI Malaysia sync is already running.');
      error.code = 'sync-in-progress';
      throw error;
    }
  }

  const runRef = db.collection('jciMalaysiaProjectSyncRuns').doc(); const startedAt = new Date().toISOString();
  const failureRows = [];
  const reportState = { phase: 'queued', progressPercent: 0, processed: 0, total: 0 };
  let lastProgressWrite = 0;
  const flushProgress = async (force = false) => {
    if (!force && Date.now() - lastProgressWrite < 450) return;
    lastProgressWrite = Date.now();
    await runRef.update({ ...reportState, updatedAt: new Date().toISOString() });
  };
  const report = update => {
    Object.assign(reportState, update);
    return flushProgress();
  };
  const recordFailure = failure => {
    failureRows.push(failure);
  };
  const saveFailures = async () => {
    for (let start = 0; start < failureRows.length; start += 400) {
      const batch = db.batch();
      failureRows.slice(start, start + 400).forEach((failure, index) => batch.set(
        runRef.collection('failures').doc(`${start + index}-${failure.id}`),
        { ...failure, retryCount: 0, lastAttemptAt: new Date().toISOString() },
      ));
      await batch.commit();
    }
  };

  await runRef.set({
    source: SOURCE, mode: retryRunId ? 'retry' : mode, actor, retryOf: retryRunId ?? null,
    status: 'running', phase: 'queued', progressPercent: 0, total: 0, processed: 0,
    startedAt, updatedAt: startedAt, created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0,
  });
  try {
    const ensureNotCancelled = async () => {
      const current = await runRef.get();
      if (current.data()?.status === 'cancelled') throw cancelledError();
    };
    let retryIds = null;
    if (retryRunId) {
      const priorFailures = await db.collection('jciMalaysiaProjectSyncRuns').doc(retryRunId).collection('failures').get();
      retryIds = new Set(priorFailures.docs.map(doc => doc.data().roadmapId).filter(Boolean).map(String));
      if (!retryIds.size) throw new Error('This sync run has no retryable activity failures.');
    }
    // The scheduled invocation is 16:00 UTC, which is midnight in Malaysia.
    // Use the business date so only activities happening today or later are synchronized.
    const startDateMin = malaysiaToday();
    const [sourceEvents, existingSnapshot] = await Promise.all([
      loadSourceEvents({ onProgress: report, onFailure: recordFailure, onlyRoadmapIds: retryIds, startDateMin, shouldCancel: ensureNotCancelled }),
      db.collection('projects').where('roadmapId', '!=', null).get(),
    ]);
    await ensureNotCancelled();
    const existing = new Map(existingSnapshot.docs.map(snapshot => [String(snapshot.data().roadmapId ?? ''), { ref: snapshot.ref, data: snapshot.data() }]).filter(([id]) => id));
    const syncedAt = new Date().toISOString();
    await report({ phase: 'comparing', progressPercent: 72, processed: 0, total: sourceEvents.length });
    const writes = []; let created = 0; let updated = 0; let unchanged = 0; let skipped = 0;
    for (const event of sourceEvents) {
      const prior = existing.get(event.roadmapId);
      const external = managedPayload(event, syncedAt);
      if (prior) {
        const changed = Object.fromEntries(Object.entries(external).filter(([key, value]) => key !== 'jciMalaysiaSync' && !same(prior.data[key], value)));
        if (!Object.keys(changed).length) { unchanged += 1; continue; }
        writes.push({ kind: 'update', ref: prior.ref, before: Object.fromEntries(Object.keys(changed).map(key => [key, prior.data[key] ?? null])), data: { ...changed, jciMalaysiaSync: external.jciMalaysiaSync, updatedAt: Timestamp.now(), updatedBy: actor } }); updated += 1;
      } else {
        writes.push({ kind: 'create', ref: db.collection('projects').doc(), data: { ...external, budget: 0, spent: 0, completion: 0, teamSize: 0, version: 1, organizerId: '', submittedBy: actor, committee: [{ role: 'Organising Chairperson', memberId: '', tasks: [{ title: '', dueDate: '' }] }], createdAt: Timestamp.now(), updatedAt: Timestamp.now() } }); created += 1;
      }
    }
    await report({ phase: 'applying', progressPercent: 80, processed: 0, total: writes.length });
    for (let start = 0; start < writes.length; start += MAX_BATCH_WRITES) {
      await ensureNotCancelled();
      const batch = db.batch();
      const chunk = writes.slice(start, start + MAX_BATCH_WRITES);
      for (const write of chunk) {
        if (write.kind === 'update') { batch.set(runRef.collection('before').doc(write.ref.id), { projectId: write.ref.id, fields: write.before, capturedAt: syncedAt }); batch.update(write.ref, write.data); }
        else batch.set(write.ref, write.data);
      }
      try {
        await commitWithRetry(batch);
      } catch {
        chunk.forEach(write => {
          if (write.kind === 'update') updated -= 1;
          else created -= 1;
        });
        chunk.forEach(write => recordFailure({ id: `write-${write.ref.id}`, roadmapId: write.data.roadmapId ?? null, phase: 'applying', code: 'write_failed', summary: 'Could not save this activity after three attempts.' }));
      }
      await report({ phase: 'applying', progressPercent: 80 + Math.round((Math.min(start + chunk.length, writes.length) / Math.max(writes.length, 1)) * 18), processed: Math.min(start + chunk.length, writes.length), total: writes.length });
    }
    if (failureRows.length) await saveFailures();
    const failed = failureRows.length;
    const counts = { source: sourceEvents.length, created, updated, unchanged, skipped, failed };
    await report({ phase: 'finalizing', progressPercent: 100, processed: writes.length, total: writes.length });
    await flushProgress(true);
    await runRef.update({ status: failed ? 'completed_with_errors' : 'completed', completedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...counts });
    await db.collection('auditLog').add({ action: 'jci_malaysia_projects_synced', targetCollection: 'projects', targetId: runRef.id, performedBy: actor, createdAt: Timestamp.now(), metadata: { source: SOURCE, mode: retryRunId ? 'retry' : mode, ...counts } });
    console.log('[jci-malaysia-project-sync] completed', { runId: runRef.id, ...counts });
    return { runId: runRef.id, ...counts };
  } catch (error) {
    if (error?.code === 'sync-cancelled') {
      await runRef.update({ status: 'cancelled', phase: 'finalizing', completedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), errorCode: 'cancelled', errorSummary: 'Stopped by a board or administrator.' }).catch(() => {});
      return { runId: runRef.id, cancelled: true };
    }
    await saveFailures().catch(() => {});
    await runRef.update({ status: 'failed', phase: 'finalizing', completedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), errorCode: error?.code ?? 'sync_failed', errorSummary: text(error?.message).slice(0, 500), failed: failureRows.length }).catch(() => {});
    throw error;
  }
}
