import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../lib/firebaseAdmin.mjs';
import { makeBusinessConnectAdAnalyticsHandler } from '../lib/businessConnectAdAnalytics.mjs';

const ALLOWED_ORIGINS = [
  'https://jciklconnect.netlify.app',
  'https://www.jcikl.cc',
  'https://jcikl.cc',
  'http://localhost:3000',
  'http://localhost:3001',
];

export default makeBusinessConnectAdAnalyticsHandler({
  db,
  increment: value => FieldValue.increment(value),
  serverTimestamp: () => FieldValue.serverTimestamp(),
  allowedOrigins: ALLOWED_ORIGINS,
});
