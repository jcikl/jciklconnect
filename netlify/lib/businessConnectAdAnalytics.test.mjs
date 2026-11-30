import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeBusinessConnectAdAnalyticsHandler } from './businessConnectAdAnalytics.mjs';

function fixture(ad = { status: 'Active', businessConnectTier: 'Gold', startDate: new Date('2026-01-01'), endDate: new Date('2027-01-01') }) {
  const updates = [];
  const handler = makeBusinessConnectAdAnalyticsHandler({
    db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: !!ad, data: () => ad }), update: async value => updates.push(value) }) }) },
    increment: value => ({ increment: value }),
    serverTimestamp: () => 'server-time',
    allowedOrigins: ['https://jciklconnect.netlify.app'],
    now: () => new Date('2026-11-30'),
  });
  const request = body => handler(new Request('https://jciklconnect.netlify.app/.netlify/functions/business-connect-ad-analytics', {
    method: 'POST', headers: { Origin: 'https://jciklconnect.netlify.app', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  return { request, updates };
}

test('increments only the requested metric for an active public Business Connect offer', async () => {
  const f = fixture();
  assert.equal((await f.request({ adId: 'ad_123', metric: 'impression' })).status, 200);
  assert.deepEqual(f.updates, [{ impressions: { increment: 1 }, updatedAt: 'server-time' }]);
  assert.equal((await f.request({ adId: 'ad_123', metric: 'click' })).status, 200);
  assert.deepEqual(f.updates[1], { clicks: { increment: 1 }, updatedAt: 'server-time' });
});

test('rejects inactive, un-tiered, expired, malformed, and cross-origin requests', async () => {
  for (const ad of [
    { status: 'Paused', businessConnectTier: 'Gold' },
    { status: 'Active', businessConnectTier: null },
    { status: 'Active', businessConnectTier: 'Silver', endDate: new Date('2026-01-01') },
  ]) {
    const f = fixture(ad);
    assert.equal((await f.request({ adId: 'ad_123', metric: 'impression' })).status, 404);
    assert.equal(f.updates.length, 0);
  }
  const f = fixture();
  assert.equal((await f.request({ adId: '../bad', metric: 'impression' })).status, 400);
  const otherOrigin = await makeBusinessConnectAdAnalyticsHandler({ db: {}, increment: () => null, serverTimestamp: () => null, allowedOrigins: ['https://jciklconnect.netlify.app'] })(new Request('https://fixture.test', {
    method: 'POST', headers: { Origin: 'https://other.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ adId: 'ad_123', metric: 'impression' }),
  }));
  assert.equal(otherOrigin.status, 403);
});
