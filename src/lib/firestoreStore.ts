import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  type Firestore,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { firestoreDb, handleFirestoreError, OperationType } from './firebase';
import type {
  AudioClassification,
  AudioLabAnalysisResult,
  ChatMessage,
  CoverArtSpec,
  Episode,
  HostVoiceConfig,
  PodcastDuration,
  PodcastLanguage,
  PodcastStyle,
  UserDailyUsageSummary,
  VoiceProfile,
} from '../types/podcast';

export interface StudioPreferencesDoc {
  theme: 'light' | 'dark';
  defaultLanguage: PodcastLanguage;
  defaultDuration: PodcastDuration;
  defaultStyle: PodcastStyle;
  voiceConfig: { Riya: HostVoiceConfig; Arjun: HostVoiceConfig };
}

export interface FirestoreAudioLabItem {
  id: string;
  ownerUid: string;
  fileName: string;
  mimeType: string;
  classification: AudioClassification;
  detectedLanguage: string;
  transcript: string;
  translatedLanguage?: PodcastLanguage;
  translatedText?: string;
  createdAt: string;
  updatedAt: string;
}

export type OwnerScopedSubcollection =
  | 'episodes'
  | 'voiceProfiles'
  | 'preferences'
  | 'audioLabItems';

export function buildOwnerScopedQuery(
  db: Firestore,
  uid: string,
  subcollection: OwnerScopedSubcollection
) {
  return query(collection(db, 'users', uid, subcollection), where('ownerUid', '==', uid));
}

export function sortByUpdatedAtDesc<T extends { updatedAt?: string; createdAt?: string }>(
  items: T[]
): T[] {
  return [...items].sort((a, b) => {
    const timeA = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    const timeB = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    return timeB - timeA;
  });
}

export function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return value;
    }
    const cleaned: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (val !== undefined) {
        cleaned[key] = stripUndefinedDeep(val);
      }
    }
    return cleaned as T;
  }
  return value;
}

export function formatFirestoreUiError(error: unknown, actionLabel: string): string {
  const raw = error instanceof Error ? error.message : String(error || 'Unknown Firestore error');
  let detail = raw;
  let path: string | null = null;
  let emailVerified: boolean | null | undefined;

  try {
    const parsed = JSON.parse(raw) as {
      error?: string;
      path?: string | null;
      authInfo?: { emailVerified?: boolean | null };
    };
    if (parsed && typeof parsed.error === 'string') {
      detail = parsed.error;
      path = parsed.path ?? null;
      emailVerified = parsed.authInfo?.emailVerified;
    }
  } catch {
    // Error is not serialized FirestoreErrorInfo JSON
  }

  const lower = detail.toLowerCase();
  const pathSuffix = path ? ` (${path})` : '';
  if (lower.includes('permission') || lower.includes('insufficient')) {
    if (emailVerified === false) {
      return `Cloud Firestore denied access while ${actionLabel}${pathSuffix} because your Google account email is not verified.`;
    }
    return `Cloud Firestore permission denied while ${actionLabel}${pathSuffix}. Check your sign-in session and Firestore security rules.`;
  }
  if (lower.includes('requires an index') || lower.includes('failed-precondition')) {
    return `Cloud Firestore query requires an index while ${actionLabel}${pathSuffix}.`;
  }
  if (
    lower.includes('offline') ||
    lower.includes('unavailable') ||
    lower.includes('network') ||
    lower.includes('deadline')
  ) {
    return `Unable to reach Cloud Firestore while ${actionLabel}${pathSuffix}. Check your internet connection and try again.`;
  }
  return `Cloud Firestore error while ${actionLabel}${pathSuffix}: ${detail}`;
}

export interface WorkspaceBootstrapDeps {
  uid: string;
  firebaseConfigured: boolean;
  ensureUserProfile: () => Promise<void>;
  loadApiEpisodes: () => Promise<Episode[]>;
  loadApiUsage: () => Promise<UserDailyUsageSummary | undefined>;
  loadFirestoreEpisodes: (uid: string) => Promise<Episode[]>;
  loadFirestorePreferences: (uid: string) => Promise<StudioPreferencesDoc | null>;
}

export interface WorkspaceBootstrapResult {
  profileReady: boolean;
  profileError: string | null;
  preferences: StudioPreferencesDoc | null;
  preferencesError: string | null;
  episodes: Episode[];
  episodesError: string | null;
  usage?: UserDailyUsageSummary;
}

export function mergeEpisodesDeduplicated(
  primaryEpisodes: Episode[],
  secondaryEpisodes: Episode[]
): Episode[] {
  const byId = new Map<string, Episode>();
  for (const ep of primaryEpisodes) {
    if (ep?.id) byId.set(ep.id, ep);
  }
  for (const ep of secondaryEpisodes) {
    if (!ep?.id) continue;
    const prev = byId.get(ep.id);
    if (!prev) {
      byId.set(ep.id, ep);
      continue;
    }
    const prevTime = Date.parse(prev.updatedAt || prev.createdAt || '') || 0;
    const nextTime = Date.parse(ep.updatedAt || ep.createdAt || '') || 0;
    byId.set(ep.id, nextTime >= prevTime ? ep : prev);
  }
  return Array.from(byId.values()).sort(
    (a, b) =>
      (Date.parse(b.updatedAt || b.createdAt || '') || 0) -
      (Date.parse(a.updatedAt || a.createdAt || '') || 0)
  );
}

export async function bootstrapUserWorkspace(
  deps: WorkspaceBootstrapDeps
): Promise<WorkspaceBootstrapResult> {
  let profileReady = !deps.firebaseConfigured;
  let profileError: string | null = null;

  if (deps.firebaseConfigured) {
    try {
      await deps.ensureUserProfile();
      profileReady = true;
    } catch (err) {
      profileReady = false;
      profileError = formatFirestoreUiError(err, 'initializing your user profile');
    }
  }

  const shouldQueryFirestore = deps.firebaseConfigured && profileReady;

  const [apiEpRes, usageRes, fsEpisodesRes, fsPrefsRes] = await Promise.allSettled([
    deps.loadApiEpisodes(),
    deps.loadApiUsage(),
    shouldQueryFirestore
      ? deps.loadFirestoreEpisodes(deps.uid)
      : Promise.resolve([] as Episode[]),
    shouldQueryFirestore
      ? deps.loadFirestorePreferences(deps.uid)
      : Promise.resolve(null),
  ]);

  const usage = usageRes.status === 'fulfilled' ? usageRes.value : undefined;
  const preferences = fsPrefsRes.status === 'fulfilled' ? fsPrefsRes.value : null;
  const preferencesError =
    shouldQueryFirestore && fsPrefsRes.status === 'rejected'
      ? formatFirestoreUiError(fsPrefsRes.reason, 'loading studio preferences')
      : null;

  const fsEpisodes = fsEpisodesRes.status === 'fulfilled' ? fsEpisodesRes.value : [];
  const apiEpisodes = apiEpRes.status === 'fulfilled' ? apiEpRes.value : [];

  let episodesError: string | null = null;
  if (shouldQueryFirestore && fsEpisodesRes.status === 'rejected') {
    episodesError = formatFirestoreUiError(fsEpisodesRes.reason, 'loading saved episodes');
  } else if (apiEpRes.status === 'rejected' && !deps.firebaseConfigured) {
    episodesError =
      apiEpRes.reason instanceof Error
        ? apiEpRes.reason.message
        : 'Unable to load your studio episodes from the server.';
  }

  return {
    profileReady,
    profileError,
    preferences,
    preferencesError,
    episodes: mergeEpisodesDeduplicated(fsEpisodes, apiEpisodes),
    episodesError,
    usage,
  };
}

function tsToIso(value: unknown, fallback?: string): string {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (typeof value === 'string' && value.length > 0) return value;
  return fallback || new Date().toISOString();
}

export async function loadUserPreferences(
  uid: string,
  db: Firestore | null = firestoreDb
): Promise<StudioPreferencesDoc | null> {
  if (!db) return null;
  const colPath = `users/${uid}/preferences`;
  try {
    const q = buildOwnerScopedQuery(db, uid, 'preferences');
    const snap = await getDocs(q);
    if (snap.empty) return null;
    const docs = sortByUpdatedAtDesc(
      snap.docs.map((d) => {
        const data = d.data() as Record<string, unknown>;
        return {
          id: d.id,
          data,
          createdAt: tsToIso(data.createdAt),
          updatedAt: tsToIso(data.updatedAt, tsToIso(data.createdAt)),
        };
      })
    );
    const chosen = docs.find((entry) => entry.id === 'studio') || docs[0];
    const d = chosen.data;
    return {
      theme: d.theme === 'light' ? 'light' : 'dark',
      defaultLanguage: d.defaultLanguage as PodcastLanguage,
      defaultDuration: (d.defaultDuration as PodcastDuration) || 'short',
      defaultStyle: (d.defaultStyle as PodcastStyle) || 'Conversational',
      voiceConfig: d.voiceConfig as { Riya: HostVoiceConfig; Arjun: HostVoiceConfig },
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, colPath);
  }
}

export async function saveUserPreferences(
  uid: string,
  prefs: StudioPreferencesDoc
): Promise<void> {
  if (!firestoreDb) return;
  const docPath = `users/${uid}/preferences/studio`;
  const ref = doc(firestoreDb, 'users', uid, 'preferences', 'studio');
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerUid: uid,
        theme: prefs.theme,
        defaultLanguage: prefs.defaultLanguage,
        defaultDuration: prefs.defaultDuration,
        defaultStyle: prefs.defaultStyle,
        voiceConfig: stripUndefinedDeep(prefs.voiceConfig),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        theme: prefs.theme,
        defaultLanguage: prefs.defaultLanguage,
        defaultDuration: prefs.defaultDuration,
        defaultStyle: prefs.defaultStyle,
        voiceConfig: stripUndefinedDeep(prefs.voiceConfig),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, docPath);
  }
}

export function episodeToFirestorePayload(uid: string, ep: Episode) {
  const safeTitle = ((ep.plan?.title || '').trim() || (ep.topicInput || '').trim() || 'Untitled Episode').slice(0, 200);
  const safeTopic = ((ep.topicInput || '').trim() || safeTitle).slice(0, 12000);
  const safeLanguage = ((ep.plan?.language || '').trim() || 'English').slice(0, 40);

  const payload: Record<string, unknown> = {
    id: ep.id,
    ownerUid: uid,
    topicInput: safeTopic,
    title: safeTitle,
    language: safeLanguage,
    duration: ep.plan.duration,
    audioProvider: ep.audioProvider,
    totalDurationSec: Number(ep.totalDurationSec || 0),
    plan: stripUndefinedDeep(ep.plan),
    dialogue: stripUndefinedDeep((ep.dialogue || []).slice(0, 80)),
    conclusion: (ep.conclusion || '').slice(0, 6000),
    qcReport: stripUndefinedDeep(ep.qcReport),
    coverSpec: stripUndefinedDeep(ep.coverSpec),
    voiceConfig: stripUndefinedDeep(ep.voiceConfig),
    chatHistory: stripUndefinedDeep((ep.chatHistory || []).slice(0, 80)),
    updatedAt: serverTimestamp(),
  };
  if (ep.referenceUrl) payload.referenceUrl = ep.referenceUrl.slice(0, 2048);
  if (ep.audioUrl) payload.audioUrl = ep.audioUrl.slice(0, 1024);
  return payload;
}

function firestoreDocToEpisode(data: Record<string, unknown>): Episode {
  return {
    id: String(data.id || ''),
    ownerUid: String(data.ownerUid || ''),
    topicInput: String(data.topicInput || ''),
    referenceUrl: typeof data.referenceUrl === 'string' ? data.referenceUrl : undefined,
    createdAt: tsToIso(data.createdAt),
    updatedAt: tsToIso(data.updatedAt),
    plan: data.plan as Episode['plan'],
    dialogue: (data.dialogue as Episode['dialogue']) || [],
    conclusion: String(data.conclusion || ''),
    qcReport: data.qcReport as Episode['qcReport'],
    coverSpec: data.coverSpec as CoverArtSpec,
    audioUrl: typeof data.audioUrl === 'string' ? data.audioUrl : undefined,
    totalDurationSec: Number(data.totalDurationSec || 0),
    audioProvider: (data.audioProvider as Episode['audioProvider']) || 'none',
    voiceConfig: data.voiceConfig as Episode['voiceConfig'],
    chatHistory: (data.chatHistory as ChatMessage[]) || [],
  };
}

export async function loadEpisodesFromFirestore(
  uid: string,
  db: Firestore | null = firestoreDb
): Promise<Episode[]> {
  if (!db) return [];
  const colPath = `users/${uid}/episodes`;
  try {
    const q = buildOwnerScopedQuery(db, uid, 'episodes');
    const snap = await getDocs(q);
    return sortByUpdatedAtDesc(
      snap.docs.map((d) => firestoreDocToEpisode(d.data() as Record<string, unknown>))
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, colPath);
  }
}

const episodeUpsertQueues = new Map<string, Promise<void>>();

export async function upsertEpisodeInFirestore(uid: string, ep: Episode): Promise<void> {
  if (!firestoreDb) return;
  const queueKey = `${uid}::${ep.id}`;
  const prev = episodeUpsertQueues.get(queueKey) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(() => runUpsertEpisodeInFirestore(uid, ep));
  episodeUpsertQueues.set(queueKey, next);
  try {
    await next;
  } finally {
    if (episodeUpsertQueues.get(queueKey) === next) {
      episodeUpsertQueues.delete(queueKey);
    }
  }
}

async function runUpsertEpisodeInFirestore(uid: string, ep: Episode): Promise<void> {
  if (!firestoreDb) return;
  const docPath = `users/${uid}/episodes/${ep.id}`;
  const ref = doc(firestoreDb, 'users', uid, 'episodes', ep.id);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ...episodeToFirestorePayload(uid, ep),
        createdAt: serverTimestamp(),
      });
      return;
    }

    const existing = snap.data() as Record<string, unknown>;
    const existingChatLen = Array.isArray(existing.chatHistory) ? existing.chatHistory.length : 0;
    const nextChatLen = (ep.chatHistory || []).length;

    if (nextChatLen !== existingChatLen) {
      await updateDoc(ref, {
        chatHistory: stripUndefinedDeep((ep.chatHistory || []).slice(0, 80)),
        updatedAt: serverTimestamp(),
      });
    }

    const nextTitle = ((ep.plan?.title || '').trim() || (ep.topicInput || '').trim() || 'Untitled Episode').slice(0, 200);
    if (
      existing.title !== nextTitle ||
      JSON.stringify(existing.coverSpec) !== JSON.stringify(ep.coverSpec)
    ) {
      await updateDoc(ref, {
        title: nextTitle,
        coverSpec: stripUndefinedDeep(ep.coverSpec),
        updatedAt: serverTimestamp(),
      });
    }

    const existingAudioUrl = typeof existing.audioUrl === 'string' ? existing.audioUrl : '';
    const nextAudioUrl = ep.audioUrl ? ep.audioUrl.slice(0, 1024) : '';
    if (
      existing.audioProvider !== ep.audioProvider ||
      existing.totalDurationSec !== Number(ep.totalDurationSec || 0) ||
      existingAudioUrl !== nextAudioUrl
    ) {
      const audioPatch: Record<string, unknown> = {
        audioProvider: ep.audioProvider,
        totalDurationSec: Number(ep.totalDurationSec || 0),
        dialogue: stripUndefinedDeep((ep.dialogue || []).slice(0, 80)),
        plan: stripUndefinedDeep(ep.plan),
        voiceConfig: stripUndefinedDeep(ep.voiceConfig),
        updatedAt: serverTimestamp(),
      };
      if (nextAudioUrl) {
        audioPatch.audioUrl = nextAudioUrl;
      } else if (existingAudioUrl) {
        audioPatch.audioUrl = deleteField();
      }
      await updateDoc(ref, audioPatch);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, docPath);
  }
}

export async function patchEpisodeMetaInFirestore(
  uid: string,
  episodeId: string,
  patch: { title?: string; coverSpec?: CoverArtSpec }
): Promise<void> {
  if (!firestoreDb) return;
  const docPath = `users/${uid}/episodes/${episodeId}`;
  const ref = doc(firestoreDb, 'users', uid, 'episodes', episodeId);
  try {
    const updateData: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.title) updateData.title = patch.title.slice(0, 200);
    if (patch.coverSpec) updateData.coverSpec = patch.coverSpec;
    await updateDoc(ref, updateData);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, docPath);
  }
}

export async function updateEpisodeChatInFirestore(
  uid: string,
  episodeId: string,
  chatHistory: ChatMessage[]
): Promise<void> {
  if (!firestoreDb) return;
  const docPath = `users/${uid}/episodes/${episodeId}`;
  try {
    await updateDoc(doc(firestoreDb, 'users', uid, 'episodes', episodeId), {
      chatHistory: chatHistory.slice(0, 80),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, docPath);
  }
}

export async function deleteEpisodeFromFirestore(uid: string, episodeId: string): Promise<void> {
  if (!firestoreDb) return;
  const docPath = `users/${uid}/episodes/${episodeId}`;
  try {
    await deleteDoc(doc(firestoreDb, 'users', uid, 'episodes', episodeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, docPath);
  }
}

export async function loadVoiceProfilesFromFirestore(
  uid: string,
  db: Firestore | null = firestoreDb
): Promise<VoiceProfile[]> {
  if (!db) return [];
  const colPath = `users/${uid}/voiceProfiles`;
  try {
    const q = buildOwnerScopedQuery(db, uid, 'voiceProfiles');
    const snap = await getDocs(q);
    const profiles = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: String(data.id),
        ownerUid: String(data.ownerUid || uid),
        name: String(data.name),
        assignedHost: data.assignedHost === 'Arjun' ? 'Arjun' : 'Riya',
        config: data.config as HostVoiceConfig,
        isCustomCalibrated: Boolean(data.isCustomCalibrated),
        calibrationSummary:
          typeof data.calibrationSummary === 'string' ? data.calibrationSummary : undefined,
        consentConfirmed:
          typeof data.consentConfirmed === 'boolean' ? data.consentConfirmed : undefined,
        sampleDurationSec:
          typeof data.sampleDurationSec === 'number' ? data.sampleDurationSec : undefined,
        createdAt: tsToIso(data.createdAt),
        updatedAt: tsToIso(data.updatedAt),
      } satisfies VoiceProfile;
    });
    return sortByUpdatedAtDesc(profiles);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, colPath);
  }
}

export async function saveVoiceProfileToFirestore(
  uid: string,
  profile: VoiceProfile
): Promise<void> {
  if (!firestoreDb) return;
  const docPath = `users/${uid}/voiceProfiles/${profile.id}`;
  const ref = doc(firestoreDb, 'users', uid, 'voiceProfiles', profile.id);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      const payload: Record<string, unknown> = {
        id: profile.id,
        ownerUid: uid,
        name: profile.name.slice(0, 80),
        assignedHost: profile.assignedHost,
        config: profile.config,
        isCustomCalibrated: Boolean(profile.isCustomCalibrated),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (profile.calibrationSummary) {
        payload.calibrationSummary = profile.calibrationSummary.slice(0, 600);
      }
      if (typeof profile.consentConfirmed === 'boolean') {
        payload.consentConfirmed = profile.consentConfirmed;
      }
      if (typeof profile.sampleDurationSec === 'number') {
        payload.sampleDurationSec = profile.sampleDurationSec;
      }
      await setDoc(ref, payload);
    } else {
      await updateDoc(ref, {
        name: profile.name.slice(0, 80),
        assignedHost: profile.assignedHost,
        config: profile.config,
        calibrationSummary: (profile.calibrationSummary || '').slice(0, 600),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, docPath);
  }
}

export async function deleteVoiceProfileFromFirestore(
  uid: string,
  profileId: string
): Promise<void> {
  if (!firestoreDb) return;
  const docPath = `users/${uid}/voiceProfiles/${profileId}`;
  try {
    await deleteDoc(doc(firestoreDb, 'users', uid, 'voiceProfiles', profileId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, docPath);
  }
}

export async function loadAudioLabItemsFromFirestore(
  uid: string,
  db: Firestore | null = firestoreDb
): Promise<FirestoreAudioLabItem[]> {
  if (!db) return [];
  const colPath = `users/${uid}/audioLabItems`;
  try {
    const q = buildOwnerScopedQuery(db, uid, 'audioLabItems');
    const snap = await getDocs(q);
    const items = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: String(data.id || ''),
        ownerUid: String(data.ownerUid || uid),
        fileName: String(data.fileName || ''),
        mimeType: String(data.mimeType || 'audio/wav'),
        classification: (data.classification as AudioClassification) || 'other',
        detectedLanguage: String(data.detectedLanguage || 'Unknown'),
        transcript: String(data.transcript || ''),
        translatedLanguage:
          typeof data.translatedLanguage === 'string'
            ? (data.translatedLanguage as PodcastLanguage)
            : undefined,
        translatedText:
          typeof data.translatedText === 'string' ? data.translatedText : undefined,
        createdAt: tsToIso(data.createdAt),
        updatedAt: tsToIso(data.updatedAt),
      } satisfies FirestoreAudioLabItem;
    });
    return sortByUpdatedAtDesc(items);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, colPath);
  }
}

export async function upsertAudioLabItemInFirestore(
  uid: string,
  item: AudioLabAnalysisResult
): Promise<void> {
  if (!firestoreDb) return;
  const docPath = `users/${uid}/audioLabItems/${item.id}`;
  const ref = doc(firestoreDb, 'users', uid, 'audioLabItems', item.id);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      const payload: Record<string, unknown> = {
        id: item.id,
        ownerUid: uid,
        fileName: item.fileName.slice(0, 200),
        mimeType: item.mimeType.slice(0, 80),
        classification: item.classification,
        detectedLanguage: (item.detectedLanguage || 'Unknown').slice(0, 60),
        transcript: (item.transcript || '').slice(0, 20000),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (item.translatedLanguage) payload.translatedLanguage = item.translatedLanguage;
      if (item.translatedText) payload.translatedText = item.translatedText.slice(0, 20000);
      await setDoc(ref, payload);
    } else {
      const patch: Record<string, unknown> = {
        classification: item.classification,
        detectedLanguage: (item.detectedLanguage || 'Unknown').slice(0, 60),
        transcript: (item.transcript || '').slice(0, 20000),
        updatedAt: serverTimestamp(),
      };
      if (item.translatedLanguage) patch.translatedLanguage = item.translatedLanguage;
      if (typeof item.translatedText === 'string') {
        patch.translatedText = item.translatedText.slice(0, 20000);
      }
      await updateDoc(ref, patch);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, docPath);
  }
}

export async function deleteAudioLabItemFromFirestore(uid: string, itemId: string): Promise<void> {
  if (!firestoreDb) return;
  const docPath = `users/${uid}/audioLabItems/${itemId}`;
  try {
    await deleteDoc(doc(firestoreDb, 'users', uid, 'audioLabItems', itemId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, docPath);
  }
}
