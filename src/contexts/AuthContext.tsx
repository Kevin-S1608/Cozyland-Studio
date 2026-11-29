import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import {
  firebaseAuth,
  firebaseProjectId,
  firestoreDb,
  handleFirestoreError,
  isFirebaseConfigured,
  OperationType,
} from '../lib/firebase';
import { setAuthTokenProvider } from '../lib/api';
import { formatFirestoreUiError } from '../lib/firestoreStore';

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  firebaseConfigured: boolean;
  projectId: string;
  authError: string | null;
  profileError: string | null;
  clearAuthError: () => void;
  clearProfileError: () => void;
  ensureUserProfile: () => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  signOutUser: () => Promise<void>;
  getIdToken: (forceRefresh?: boolean) => Promise<string | null>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const profileEnsureInFlight = new Map<string, Promise<void>>();

export async function ensureUserProfileDoc(user: User): Promise<void> {
  if (!firestoreDb) return;
  const existingPromise = profileEnsureInFlight.get(user.uid);
  if (existingPromise) {
    return existingPromise;
  }

  const run = (async () => {
    const db = firestoreDb;
    if (!db) return;
    const userPath = `users/${user.uid}`;
    const ref = doc(db, 'users', user.uid);
    const baseFields: Record<string, unknown> = {};
    if (user.email) baseFields.email = user.email.slice(0, 254);
    if (user.displayName) baseFields.displayName = user.displayName.slice(0, 120);
    if (user.photoURL) baseFields.photoURL = user.photoURL.slice(0, 1024);

    try {
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        try {
          await setDoc(ref, {
            uid: user.uid,
            ...baseFields,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (writeErr) {
          handleFirestoreError(writeErr, OperationType.CREATE, userPath);
        }
      } else {
        try {
          await updateDoc(ref, {
            ...baseFields,
            updatedAt: serverTimestamp(),
          });
        } catch (updateErr) {
          handleFirestoreError(updateErr, OperationType.UPDATE, userPath);
        }
      }
    } catch (getErr) {
      handleFirestoreError(getErr, OperationType.GET, userPath);
    }
  })();

  profileEnsureInFlight.set(user.uid, run);
  try {
    await run;
  } finally {
    if (profileEnsureInFlight.get(user.uid) === run) {
      profileEnsureInFlight.delete(user.uid);
    }
  }
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState<boolean>(isFirebaseConfigured);
  const [authError, setAuthError] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);

  useEffect(() => {
    if (!isFirebaseConfigured || !firebaseAuth) {
      setAuthTokenProvider(null);
      setLoading(false);
      return;
    }

    setAuthTokenProvider(async (forceRefresh = false) => {
      const current = firebaseAuth?.currentUser;
      if (!current) return null;
      return current.getIdToken(forceRefresh);
    });

    const unsub = onAuthStateChanged(
      firebaseAuth,
      async (nextUser) => {
        if (nextUser) {
          try {
            await ensureUserProfileDoc(nextUser);
            setProfileError(null);
          } catch (err) {
            setProfileError(formatFirestoreUiError(err, 'initializing your user profile'));
          }
        } else {
          setProfileError(null);
        }
        setUser(nextUser);
        setLoading(false);
      },
      (err) => {
        setAuthError(err instanceof Error ? err.message : 'Authentication state error.');
        setLoading(false);
      }
    );

    return () => {
      unsub();
    };
  }, []);

  const ensureUserProfile = useCallback(async () => {
    const current = firebaseAuth?.currentUser;
    if (!current || !firestoreDb) return;
    try {
      await ensureUserProfileDoc(current);
      setProfileError(null);
    } catch (err) {
      setProfileError(formatFirestoreUiError(err, 'initializing your user profile'));
      throw err;
    }
  }, []);

  const signInWithGoogle = useCallback(async () => {
    setAuthError(null);
    setProfileError(null);
    if (!isFirebaseConfigured || !firebaseAuth) {
      setAuthError(
        `Firebase Web App config for project "${firebaseProjectId}" is not configured yet. Add firebase-applet-config.json or VITE_FIREBASE_* environment variables.`
      );
      return;
    }
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(firebaseAuth, provider);
      if (cred.user) {
        try {
          await ensureUserProfileDoc(cred.user);
          setProfileError(null);
        } catch (profileErr) {
          setProfileError(formatFirestoreUiError(profileErr, 'initializing your user profile'));
        }
      }
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/popup-blocked') {
        setAuthError(
          'Your browser blocked the Google Sign-In popup. Allow popups for this site and click Sign In again.'
        );
      } else if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        setAuthError('Google Sign-In popup was closed before completing sign-in.');
      } else if (code === 'auth/unauthorized-domain') {
        setAuthError(
          `This domain is not authorized in Firebase Console for project "${firebaseProjectId}". Add this hostname under Authentication -> Settings -> Authorized domains.`
        );
      } else if (code === 'auth/network-request-failed') {
        setAuthError('Network error reaching Google Authentication. Check your connection and try again.');
      } else {
        setAuthError(err instanceof Error ? err.message : 'Google Sign-In failed.');
      }
    }
  }, []);

  const signOutUser = useCallback(async () => {
    setAuthError(null);
    setProfileError(null);
    if (!firebaseAuth) return;
    await signOut(firebaseAuth);
  }, []);

  const getIdToken = useCallback(async (forceRefresh = false) => {
    const current = firebaseAuth?.currentUser;
    if (!current) return null;
    return current.getIdToken(forceRefresh);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        firebaseConfigured: isFirebaseConfigured,
        projectId: firebaseProjectId,
        authError,
        profileError,
        clearAuthError: () => setAuthError(null),
        clearProfileError: () => setProfileError(null),
        ensureUserProfile,
        signInWithGoogle,
        signOutUser,
        getIdToken,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside <AuthProvider>.');
  }
  return ctx;
}
