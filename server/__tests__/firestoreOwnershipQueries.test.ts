import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { deleteApp, initializeApp } from 'firebase/app';
import { deleteField, getFirestore, serverTimestamp, Timestamp } from 'firebase/firestore';
import {
  bootstrapUserWorkspace,
  buildOwnerScopedQuery,
  episodeToFirestorePayload,
  formatFirestoreUiError,
  mergeEpisodesDeduplicated,
  sortByUpdatedAtDesc,
  stripUndefinedDeep,
  type OwnerScopedSubcollection,
} from '../../src/lib/firestoreStore.ts';
import { OperationType } from '../../src/lib/firebase.ts';
import { DEFAULT_HOST_VOICE_CONFIG } from '../../src/lib/voiceDefaults.ts';
import type { Episode } from '../../src/types/podcast.ts';

function serializeInternalQuery(q: unknown): string {
  return JSON.stringify(q, (_key, val) => (typeof val === 'bigint' ? val.toString() : val));
}

test('buildOwnerScopedQuery enforces user-scoped path and ownerUid equality filter without orderBy', async () => {
  const app = initializeApp(
    {
      apiKey: 'AIzaSyOfflineTestKeyOnly00000000000000',
      projectId: 'cozyland-offline-unit-test',
      appId: '1:000000000000:web:offline000000000',
    },
    `firestore-query-test-${Date.now()}`
  );

  try {
    const db = getFirestore(app);
    const uid = 'RRmNUGcgRnf7nIv5gU2lgl85brj2';
    const subcollections: OwnerScopedSubcollection[] = [
      'episodes',
      'voiceProfiles',
      'preferences',
      'audioLabItems',
    ];

    for (const subcollection of subcollections) {
      const builtQuery = buildOwnerScopedQuery(db, uid, subcollection);
      const internal = (builtQuery as unknown as {
        _query?: {
          path?: { segments?: string[] };
          filters?: Array<{
            field?: { segments?: string[] };
            op?: string;
            value?: { stringValue?: string };
          }>;
          explicitOrderBy?: unknown[];
        };
      })._query;

      const serialized = serializeInternalQuery(builtQuery);
      assert.ok(internal, `Expected internal _query metadata for ${subcollection}`);
      assert.deepEqual(internal.path?.segments, ['users', uid, subcollection]);

      const serializedFilters = JSON.stringify(internal.filters ?? []);
      assert.match(serializedFilters, /ownerUid/, `${subcollection} query must filter on ownerUid`);
      assert.match(serializedFilters, new RegExp(uid), `${subcollection} query must match uid`);
      assert.equal(
        internal.explicitOrderBy?.length ?? 0,
        0,
        `${subcollection} query must not use Firestore orderBy to avoid composite index dependency`
      );
      assert.doesNotMatch(serialized, /updatedAt/);
    }
  } finally {
    await deleteApp(app);
  }
});

test('sortByUpdatedAtDesc orders newest items first and falls back to createdAt without mutating input', () => {
  const input = [
    { id: 'oldest', createdAt: '2026-10-01T10:00:00.000Z', updatedAt: '2026-10-01T10:00:00.000Z' },
    { id: 'newest', createdAt: '2026-09-01T10:00:00.000Z', updatedAt: '2026-11-28T15:30:00.000Z' },
    { id: 'created-only', createdAt: '2026-11-15T08:00:00.000Z' },
  ];

  const sorted = sortByUpdatedAtDesc(input);
  assert.deepEqual(
    sorted.map((item) => item.id),
    ['newest', 'created-only', 'oldest']
  );
  assert.deepEqual(
    input.map((item) => item.id),
    ['oldest', 'newest', 'created-only']
  );
});

test('stripUndefinedDeep removes undefined fields recursively while preserving Firestore FieldValue/Timestamp sentinels', () => {
  const ts = Timestamp.fromMillis(1700000000000);
  const sentinel = serverTimestamp();
  const del = deleteField();

  const cleaned = stripUndefinedDeep({
    title: 'Acoustic Space',
    optionalUndefined: undefined,
    nested: {
      keep: 42,
      drop: undefined,
      arr: [{ a: 1, b: undefined }, { c: 'ok' }],
    },
    createdAt: ts,
    updatedAt: sentinel,
    removedField: del,
  });

  assert.equal('optionalUndefined' in cleaned, false);
  assert.equal('drop' in cleaned.nested, false);
  assert.equal('b' in cleaned.nested.arr[0], false);
  assert.equal(cleaned.nested.keep, 42);
  assert.equal(cleaned.nested.arr[0].a, 1);
  assert.equal(cleaned.createdAt, ts);
  assert.equal(cleaned.updatedAt, sentinel);
  assert.equal(cleaned.removedField, del);
});

test('episodeToFirestorePayload matches firestore.rules required/allowed keys and prevents undefined values', () => {
  const uid = 'RRmNUGcgRnf7nIv5gU2lgl85brj2';
  const ep: Episode = {
    id: 'ep-ownership-test-1',
    ownerUid: uid,
    topicInput: 'Why room acoustics shape intimacy in podcasts',
    referenceUrl: undefined,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
    plan: {
      title: '   ',
      subtitle: 'Studio craft',
      topicOverview: 'Overview',
      audienceLevel: 'General',
      language: 'English',
      style: 'Conversational',
      duration: 'short',
      introduction: 'Intro',
      chapters: [
        {
          id: 'ch-1',
          title: 'Opening',
          summary: 'Intro summary',
          startTimeSec: 0,
          endTimeSec: 30,
        },
      ],
      keyFacts: ['Fact 1'],
      practicalExamples: ['Example 1'],
      interestingQuestions: ['Question 1'],
      sourceNotes: [],
      groundingUrls: [],
    },
    dialogue: [
      {
        id: 't-1',
        index: 0,
        speaker: 'Riya',
        text: 'Welcome back to the studio.',
        chapterId: 'ch-1',
        emotionCue: 'warm',
        startTimeSec: 0,
        endTimeSec: 4,
        durationSec: 4,
        audioStatus: 'pending',
        errorMessage: undefined,
      },
    ],
    conclusion: 'Thanks for listening.',
    qcReport: {
      passed: true,
      factualConsistencyNote: 'Consistent with notes.',
      languageNaturalnessNote: 'Natural tone.',
      speakerBalanceOk: true,
      conclusionComplete: true,
      adjustmentsApplied: [],
    },
    coverSpec: {
      palette: ['#1E1B4B', '#312E81', '#F59E0B'],
      motif: 'waves',
      badgeLabel: 'STUDIO',
      subtitleLine: 'Studio warmth',
      visualStyle: 'vibrant',
    },
    audioUrl: undefined,
    totalDurationSec: 4,
    audioProvider: 'none',
    voiceConfig: DEFAULT_HOST_VOICE_CONFIG,
    chatHistory: [],
  };

  const payload = episodeToFirestorePayload(uid, ep);

  const requiredKeys = [
    'id',
    'ownerUid',
    'topicInput',
    'title',
    'language',
    'duration',
    'audioProvider',
    'totalDurationSec',
    'plan',
    'dialogue',
    'conclusion',
    'qcReport',
    'coverSpec',
    'voiceConfig',
    'chatHistory',
    'updatedAt',
  ];
  const allowedKeys = new Set([
    ...requiredKeys,
    'referenceUrl',
    'audioUrl',
    'scene3D',
    'createdAt',
  ]);

  for (const key of requiredKeys) {
    assert.ok(key in payload, `Missing required Firestore Episode key: ${key}`);
  }
  for (const key of Object.keys(payload)) {
    assert.ok(allowedKeys.has(key), `Unexpected Episode key disallowed by firestore.rules: ${key}`);
    assert.notEqual(payload[key], undefined, `Payload key ${key} must not be undefined`);
  }
  assert.equal(payload.ownerUid, uid);
  assert.equal(payload.title, 'Why room acoustics shape intimacy in podcasts');
  assert.equal('referenceUrl' in payload, false);
  assert.equal('audioUrl' in payload, false);
});

test('formatFirestoreUiError surfaces actionable error reasons instead of masking failures', () => {
  const permDenied = new Error(
    JSON.stringify({
      error: '7 PERMISSION_DENIED: Missing or insufficient permissions.',
      operationType: OperationType.LIST,
      path: 'users/uid-1/episodes',
      authInfo: { userId: 'uid-1', emailVerified: true },
    })
  );
  const permMessage = formatFirestoreUiError(permDenied, 'loading your Library episodes');
  assert.match(permMessage, /permission denied/i);
  assert.match(permMessage, /users\/uid-1\/episodes/);

  const unverified = new Error(
    JSON.stringify({
      error: 'Missing or insufficient permissions.',
      operationType: OperationType.LIST,
      path: 'users/uid-1/episodes',
      authInfo: { userId: 'uid-1', emailVerified: false },
    })
  );
  assert.match(formatFirestoreUiError(unverified, 'loading your Library episodes'), /email is not verified/i);

  const indexErr = new Error('The query requires an index.');
  assert.match(formatFirestoreUiError(indexErr, 'loading episodes'), /requires an index/i);

  const offlineErr = new Error('Failed to get document because the client is offline.');
  assert.match(formatFirestoreUiError(offlineErr, 'loading episodes'), /Unable to reach Cloud Firestore/i);
});

test('firestore.rules uses resource.data.ownerUid directly in all four list rules while preserving security predicates', async () => {
  const rulesText = await fs.readFile(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.doesNotMatch(
    rulesText,
    /allow list:[^\n]*existing\(\)\.ownerUid/,
    'list rules must reference resource.data.ownerUid directly rather than via existing()'
  );

  for (const subcol of ['preferences', 'episodes', 'voiceProfiles', 'audioLabItems']) {
    const sectionIdx = rulesText.indexOf(`match /${subcol}/`);
    assert.notEqual(sectionIdx, -1, `Missing rules block for ${subcol}`);
    const endIdx = rulesText.indexOf('\n      }', sectionIdx);
    assert.notEqual(endIdx, -1, `Missing closing brace for ${subcol}`);
    const slice = rulesText.slice(sectionIdx, endIdx + 8);
    assert.match(
      slice,
      /allow list:\s*if isOwner\(userId\) && resource\.data\.ownerUid == request\.auth\.uid;/,
      `${subcol} list rule must enforce isOwner(userId) && resource.data.ownerUid == request.auth.uid`
    );
    assert.match(slice, /allow get:\s*if isValidId\(userId\)[\s\S]*isOwner\(userId\) && parentUserExists\(userId\)/);
    assert.match(slice, /allow create:\s*if isValidId\(userId\)[\s\S]*isOwner\(userId\)[\s\S]*parentUserExists\(userId\)/);
    assert.match(slice, /allow update:\s*if isValidId\(userId\)[\s\S]*isOwner\(userId\)[\s\S]*parentUserExists\(userId\)/);
    assert.match(slice, /allow delete:\s*if isValidId\(userId\)[\s\S]*isOwner\(userId\) && parentUserExists\(userId\)/);
  }
  assert.match(rulesText, /function isVerifiedUser\(\)/);
  assert.match(rulesText, /request\.auth\.token\.email_verified == true/);
  assert.match(rulesText, /function parentUserExists\(userId\)/);
  assert.match(rulesText, /function isValidUserProfile\(data, userId\)/);

  const storeSource = await fs.readFile(path.resolve(process.cwd(), 'src/lib/firestoreStore.ts'), 'utf8');
  assert.doesNotMatch(storeSource, /\borderBy\b/);

  const appSource = await fs.readFile(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.doesNotMatch(appSource, /loadEpisodesFromFirestore\([^)]*\)\.catch\(\s*\(\)\s*=>\s*\[\]/);
  assert.doesNotMatch(appSource, /cloudSyncError \|\| profileError/);
  assert.match(appSource, /\{profileError && \(/);
  assert.match(appSource, /\{cloudSyncError && \(/);
  assert.match(appSource, /loadError=\{initialError \|\| profileError\}/);
  assert.match(appSource, /episodesLoadError=\{initialError \|\| profileError\}/);
});

test('bootstrapUserWorkspace stops dependent Firestore reads on ensureUserProfile failure and preserves profileError separately', async () => {
  const uid = 'RRmNUGcgRnf7nIv5gU2lgl85brj2';
  let fsEpisodesCalls = 0;
  let fsPrefsCalls = 0;

  const profileErr = new Error(
    JSON.stringify({
      error: '7 PERMISSION_DENIED: Missing or insufficient permissions.',
      operationType: OperationType.GET,
      path: `users/${uid}`,
      authInfo: { userId: uid, emailVerified: true },
    })
  );

  const failedResult = await bootstrapUserWorkspace({
    uid,
    firebaseConfigured: true,
    ensureUserProfile: async () => {
      throw profileErr;
    },
    loadApiEpisodes: async () => [],
    loadApiUsage: async () => undefined,
    loadFirestoreEpisodes: async () => {
      fsEpisodesCalls += 1;
      return [];
    },
    loadFirestorePreferences: async () => {
      fsPrefsCalls += 1;
      return null;
    },
  });

  assert.equal(failedResult.profileReady, false);
  assert.match(failedResult.profileError || '', /initializing your user profile/i);
  assert.match(failedResult.profileError || '', new RegExp(`users/${uid}`));
  assert.equal(failedResult.preferencesError, null);
  assert.equal(failedResult.episodesError, null);
  assert.equal(fsEpisodesCalls, 0, 'Must stop dependent Firestore episodes read when ensureUserProfile fails');
  assert.equal(fsPrefsCalls, 0, 'Must stop dependent Firestore preferences read when ensureUserProfile fails');

  // Retry succeeds for profile while preferences fails: preferencesError stays separate from profileError
  // and episode merging across retries never produces duplicate records.
  const ep1 = {
    id: 'ep-dedup-1',
    ownerUid: uid,
    topicInput: 'Modal Jazz',
    createdAt: '2026-11-28T01:00:00.000Z',
    updatedAt: '2026-11-28T02:00:00.000Z',
    plan: {
      title: 'Modal Jazz (Cloud)',
      subtitle: 'Sub',
      topicOverview: 'Overview',
      audienceLevel: 'General',
      language: 'English' as const,
      style: 'Conversational' as const,
      duration: 'short' as const,
      introduction: 'Intro',
      chapters: [],
      keyFacts: [],
      practicalExamples: [],
      interestingQuestions: [],
      sourceNotes: [],
      groundingUrls: [],
    },
    dialogue: [],
    conclusion: '',
    qcReport: {
      passed: true,
      factualConsistencyNote: '',
      languageNaturalnessNote: '',
      speakerBalanceOk: true,
      conclusionComplete: true,
      adjustmentsApplied: [],
    },
    coverSpec: {
      palette: ['#111111', '#222222', '#333333'] as [string, string, string],
      motif: 'waves' as const,
      badgeLabel: 'JAZZ',
      subtitleLine: 'Modal',
      visualStyle: 'vibrant' as const,
    },
    totalDurationSec: 120,
    audioProvider: 'gemini-tts' as const,
    voiceConfig: DEFAULT_HOST_VOICE_CONFIG,
    chatHistory: [],
  };

  const retryResult = await bootstrapUserWorkspace({
    uid,
    firebaseConfigured: true,
    ensureUserProfile: async () => undefined,
    loadApiEpisodes: async () => [ep1],
    loadApiUsage: async () => undefined,
    loadFirestoreEpisodes: async () => [ep1],
    loadFirestorePreferences: async () => {
      throw new Error(
        JSON.stringify({
          error: '7 PERMISSION_DENIED: Missing or insufficient permissions.',
          operationType: OperationType.LIST,
          path: `users/${uid}/preferences`,
          authInfo: { userId: uid, emailVerified: true },
        })
      );
    },
  });

  assert.equal(retryResult.profileReady, true);
  assert.equal(retryResult.profileError, null);
  assert.match(retryResult.preferencesError || '', /loading studio preferences/i);
  assert.equal(retryResult.episodes.length, 1);
  assert.equal(retryResult.episodes[0].id, 'ep-dedup-1');
  assert.equal(mergeEpisodesDeduplicated(retryResult.episodes, [ep1]).length, 1);
});
