import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, type Auth } from 'firebase/auth';
import { doc, getDocFromServer, getFirestore, type Firestore } from 'firebase/firestore';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

interface AppletFirebaseConfig {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  messagingSenderId?: string;
  appId?: string;
  measurementId?: string;
  firestoreDatabaseId?: string;
}

// Safely inspect optional /firebase-applet-config.json without failing Vite builds or Node test imports if absent
const configModules = (
  typeof import.meta.glob === 'function'
    ? import.meta.glob('/firebase-applet-config.json', {
        eager: true,
      })
    : {}
) as Record<string, { default?: AppletFirebaseConfig } | AppletFirebaseConfig>;

function resolveFirebaseConfig(): AppletFirebaseConfig {
  const rawModule = configModules['/firebase-applet-config.json'];
  const fileConfig: AppletFirebaseConfig =
    rawModule && 'default' in rawModule && rawModule.default
      ? rawModule.default
      : (rawModule as AppletFirebaseConfig) || {};

  const env = (import.meta.env ?? {}) as Record<string, string | undefined>;
  const projectId = env.VITE_FIREBASE_PROJECT_ID || fileConfig.projectId || 'cozyland-studio-45b3f';

  return {
    apiKey: env.VITE_FIREBASE_API_KEY || fileConfig.apiKey || '',
    authDomain:
      env.VITE_FIREBASE_AUTH_DOMAIN ||
      fileConfig.authDomain ||
      (projectId ? `${projectId}.firebaseapp.com` : ''),
    projectId,
    messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || fileConfig.messagingSenderId || '',
    appId: env.VITE_FIREBASE_APP_ID || fileConfig.appId || '',
    measurementId: env.VITE_FIREBASE_MEASUREMENT_ID || fileConfig.measurementId || undefined,
    firestoreDatabaseId:
      env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || fileConfig.firestoreDatabaseId || '(default)',
  };
}

const resolvedConfig = resolveFirebaseConfig();

export const firebaseProjectId: string = resolvedConfig.projectId || 'cozyland-studio-45b3f';
export const isFirebaseConfigured: boolean = Boolean(
  resolvedConfig.apiKey &&
    resolvedConfig.projectId &&
    resolvedConfig.appId &&
    !resolvedConfig.apiKey.includes('YOUR_')
);

let firebaseApp: FirebaseApp | null = null;
let firebaseAuth: Auth | null = null;
let firestoreDb: Firestore | null = null;

if (isFirebaseConfigured) {
  firebaseApp = getApps().length > 0 ? getApp() : initializeApp(resolvedConfig);
  firebaseAuth = getAuth(firebaseApp);
  const dbId =
    resolvedConfig.firestoreDatabaseId && resolvedConfig.firestoreDatabaseId !== '(default)'
      ? resolvedConfig.firestoreDatabaseId
      : undefined;
  firestoreDb = dbId ? getFirestore(firebaseApp, dbId) : getFirestore(firebaseApp);

  // Boot connection validation
  void (async function testConnection() {
    if (!firestoreDb) return;
    try {
      await getDocFromServer(doc(firestoreDb, 'test', 'connection'));
    } catch (error) {
      if (error instanceof Error && error.message.includes('the client is offline')) {
        console.error('Please check your Firebase configuration for project:', firebaseProjectId);
      }
    }
  })();
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const currentUser = firebaseAuth?.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export { firebaseApp, firebaseAuth, firestoreDb };
