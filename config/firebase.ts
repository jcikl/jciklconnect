// Firebase Configuration
import { initializeApp, getApps, FirebaseApp } from 'firebase/app';
import { getAuth, Auth, setPersistence, browserLocalPersistence } from 'firebase/auth';
import { initializeFirestore, memoryLocalCache, getFirestore, Firestore } from 'firebase/firestore';
import { getStorage, FirebaseStorage } from 'firebase/storage';

// No hardcoded fallbacks — if env var is missing, Firebase init will fail loudly (intentional).
// SEC-009: Hardcoded Firebase config fallbacks removed. All values must come from environment variables.
// Note: public/firebase-messaging-sw.js intentionally retains hardcoded values — service workers
// cannot access Vite env vars (import.meta.env is unavailable in that context).
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

// Validate Firebase configuration
if (typeof window !== 'undefined') {
  const requiredEnvVars = [
    'VITE_FIREBASE_API_KEY',
    'VITE_FIREBASE_AUTH_DOMAIN',
    'VITE_FIREBASE_PROJECT_ID',
    'VITE_FIREBASE_STORAGE_BUCKET',
    'VITE_FIREBASE_MESSAGING_SENDER_ID',
    'VITE_FIREBASE_APP_ID',
  ];

  const missingVars = requiredEnvVars.filter(
    (varName) => !import.meta.env[varName]
  );

  if (missingVars.length > 0) {
    if (import.meta.env.PROD) {
      throw new Error(
        `[firebase] Missing required env vars: ${missingVars.join(', ')}. ` +
        'Check your deployment config — the app will not function correctly without these.'
      );
    }
    console.warn(
      `⚠️ Missing Firebase environment variables: ${missingVars.join(', ')}\n` +
      'Using fallback values. Set up your .env file for a proper local config.'
    );
  }
}

// Initialize Firebase
let app: FirebaseApp;
let auth: Auth;
let db: Firestore;
let storage: FirebaseStorage;
if (typeof window !== 'undefined') {
  app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApps()[0];
  auth = getAuth(app);
  setPersistence(auth, browserLocalPersistence).catch((error) => {
    console.error('Error setting auth persistence:', error);
  });

  // Do not persist the browser cache across tabs/sessions. This workspace contains
  // member data, and IndexedDB multi-tab leadership can repeatedly lose its lease
  // when users keep several tabs open. Memory cache preserves live listeners
  // without cross-tab primary-lease contention.
  if (import.meta.env.PROD) {
    try {
      db = initializeFirestore(app, {
        localCache: memoryLocalCache(),
        // Fall back automatically when streaming WebChannel is blocked or unstable.
        experimentalAutoDetectLongPolling: true,
      });
    } catch {
      db = getFirestore(app);
    }
  } else {
    db = getFirestore(app);
  }
  storage = getStorage(app);

}

export { app, auth, db, storage };
export default app;
