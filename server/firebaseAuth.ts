import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';

export interface AuthenticatedUser {
  uid: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
}

export type AuthenticatedRequest = Request & {
  authUser?: AuthenticatedUser;
};

interface FirebaseAppletConfig {
  projectId?: string;
  apiKey?: string;
  authDomain?: string;
  appId?: string;
  firestoreDatabaseId?: string;
}

const DEFAULT_PROJECT_ID = 'cozyland-studio-45b3f';

export function loadServerFirebaseConfig(): FirebaseAppletConfig {
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  let fileConfig: FirebaseAppletConfig = {};
  if (fs.existsSync(configPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as FirebaseAppletConfig;
      if (raw && raw.projectId && raw.projectId !== 'remixed-project-id') {
        fileConfig = raw;
      }
    } catch {
      // Ignore malformed config file
    }
  }

  return {
    projectId:
      fileConfig.projectId ||
      process.env.FIREBASE_PROJECT_ID?.trim() ||
      process.env.VITE_FIREBASE_PROJECT_ID?.trim() ||
      DEFAULT_PROJECT_ID,
    apiKey: fileConfig.apiKey || process.env.VITE_FIREBASE_API_KEY?.trim(),
    authDomain: fileConfig.authDomain || process.env.VITE_FIREBASE_AUTH_DOMAIN?.trim(),
    appId: fileConfig.appId || process.env.VITE_FIREBASE_APP_ID?.trim(),
    firestoreDatabaseId:
      fileConfig.firestoreDatabaseId || process.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID?.trim(),
  };
}

export function isFirebaseWebAppConfigured(): boolean {
  const cfg = loadServerFirebaseConfig();
  return Boolean(cfg.projectId && cfg.apiKey && cfg.authDomain && cfg.appId);
}

function getFirebaseAdminAuth() {
  const cfg = loadServerFirebaseConfig();
  const projectId = cfg.projectId || DEFAULT_PROJECT_ID;
  const app = getApps().length ? getApp() : initializeApp({ projectId });
  return getAuth(app);
}

export async function verifyIdTokenStrict(idToken: string): Promise<AuthenticatedUser> {
  const adminAuth = getFirebaseAdminAuth();
  const decoded: DecodedIdToken = await adminAuth.verifyIdToken(idToken);
  if (!decoded.uid || !/^[a-zA-Z0-9_-]{6,128}$/.test(decoded.uid)) {
    throw Object.assign(new Error('Invalid authenticated user identifier.'), {
      statusCode: 401,
      code: 'INVALID_AUTH_UID',
    });
  }
  if (decoded.email && decoded.email_verified === false) {
    throw Object.assign(new Error('Please verify your Google email address before accessing studio data.'), {
      statusCode: 403,
      code: 'EMAIL_NOT_VERIFIED',
    });
  }
  return {
    uid: decoded.uid,
    email: decoded.email,
    emailVerified: Boolean(decoded.email_verified),
    name: typeof decoded.name === 'string' ? decoded.name : undefined,
    picture: typeof decoded.picture === 'string' ? decoded.picture : undefined,
  };
}

export async function requireFirebaseAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      error: 'Authentication required. Please sign in with your Google account.',
      code: 'AUTH_REQUIRED',
    });
    return;
  }

  const token = authHeader.slice(7).trim();
  if (!token || token.length > 8192) {
    res.status(401).json({
      error: 'Malformed Firebase authentication token.',
      code: 'INVALID_TOKEN',
    });
    return;
  }

  try {
    const authUser = await verifyIdTokenStrict(token);
    (req as AuthenticatedRequest).authUser = authUser;
    next();
  } catch (err) {
    const statusCode = (err as { statusCode?: number }).statusCode || 401;
    const code = (err as { code?: string }).code || 'INVALID_OR_EXPIRED_TOKEN';
    res.status(statusCode).json({
      error:
        statusCode === 403
          ? (err as Error).message
          : 'Your sign-in session is invalid or expired. Please sign in again.',
      code,
    });
  }
}
