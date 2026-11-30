const VALID_AD_ID = /^[A-Za-z0-9_-]{1,128}$/;
const VALID_METRICS = new Set(['impression', 'click']);
const PUBLIC_TIERS = new Set(['Gold', 'Silver', 'Bronze']);

const json = (body, status = 200, headers = {}) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store', ...headers },
});

function activeNow(value) {
  if (!value) return true;
  const date = typeof value?.toDate === 'function' ? value.toDate() : new Date(value);
  return !Number.isNaN(date.getTime());
}

function isPublicBusinessOffer(ad, now) {
  if (!ad || ad.status !== 'Active' || !PUBLIC_TIERS.has(ad.businessConnectTier)) return false;
  const start = ad.startDate && (typeof ad.startDate?.toDate === 'function' ? ad.startDate.toDate() : new Date(ad.startDate));
  const end = ad.endDate && (typeof ad.endDate?.toDate === 'function' ? ad.endDate.toDate() : new Date(ad.endDate));
  return activeNow(start) && activeNow(end) && (!start || start <= now) && (!end || end >= now);
}

/**
 * Public, best-effort aggregate metrics for Business Connect offers.
 * The endpoint intentionally stores no visitor identifier or personal data.
 */
export function makeBusinessConnectAdAnalyticsHandler({ db, increment, serverTimestamp, allowedOrigins, now = () => new Date() }) {
  return async req => {
    const origin = req.headers.get('origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': allowedOrigins.includes(origin) ? origin : allowedOrigins[0],
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      Vary: 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, cors);
    if (origin && !allowedOrigins.includes(origin)) return json({ error: 'Origin not allowed.' }, 403, cors);
    if (!db) return json({ error: 'Metrics are temporarily unavailable.' }, 503, cors);

    let body;
    try { body = await req.json(); } catch { return json({ error: 'Invalid request.' }, 400, cors); }
    const adId = typeof body?.adId === 'string' ? body.adId : '';
    const metric = typeof body?.metric === 'string' ? body.metric : '';
    if (!VALID_AD_ID.test(adId) || !VALID_METRICS.has(metric)) return json({ error: 'Invalid request.' }, 400, cors);

    try {
      const ref = db.collection('advertisements').doc(adId);
      const ad = await ref.get();
      if (!ad.exists || !isPublicBusinessOffer(ad.data(), now())) return json({ error: 'Offer unavailable.' }, 404, cors);
      await ref.update({
        [metric === 'impression' ? 'impressions' : 'clicks']: increment(1),
        updatedAt: serverTimestamp(),
      });
      return json({ ok: true }, 200, cors);
    } catch {
      return json({ error: 'Metrics are temporarily unavailable.' }, 503, cors);
    }
  };
}
