import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getUserUsageFilePath } from './storage.ts';
import type { UserDailyUsageSummary } from '../src/types/podcast.ts';

export interface DailyLimitsConfig {
  podcastDailyLimit: number;
  audioDailyLimit: number;
}

interface StoredAudioJobState {
  status: 'in_progress' | 'failed' | 'completed';
  reservedDateKey: string;
  attempts: number;
  lastError?: string;
  updatedAt: string;
  slotReservedThisAttempt?: boolean;
  legacyPrepaidSlot?: boolean;
}

interface StoredInFlightPodcast {
  token: string;
  reservedDateKey: string;
  startedAt: string;
}

interface StoredUserUsageState {
  dateKeyUtc: string;
  podcastCount: number;
  completedPodcastRequestIds: string[];
  inFlightPodcastTokens: StoredInFlightPodcast[];
  audioReservedCount: number;
  audioJobs: Record<string, StoredAudioJobState>;
}

const DEFAULT_PODCAST_DAILY_LIMIT = 3;
const DEFAULT_AUDIO_DAILY_LIMIT = 3;
const IN_FLIGHT_LEASE_MS = 20 * 60 * 1000;

const userMutexTails = new Map<string, Promise<void>>();
const activeInProcessAudioKeys = new Set<string>();
const activeInProcessPodcastTokens = new Set<string>();

function parsePositiveLimit(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(1000, parsed);
}

export function getDailyLimitsConfig(): DailyLimitsConfig {
  return {
    podcastDailyLimit: parsePositiveLimit(
      process.env.COZYLAND_DAILY_PODCAST_LIMIT,
      DEFAULT_PODCAST_DAILY_LIMIT
    ),
    audioDailyLimit: parsePositiveLimit(
      process.env.COZYLAND_DAILY_AUDIO_LIMIT,
      DEFAULT_AUDIO_DAILY_LIMIT
    ),
  };
}

export function getUtcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function getNextUtcResetIso(now: Date = new Date()): string {
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
    0
  );
  return new Date(nextMidnight).toISOString();
}

async function withUserLock<T>(uid: string, fn: () => Promise<T>): Promise<T> {
  const prevTail = userMutexTails.get(uid) || Promise.resolve();
  let release!: () => void;
  const nextTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  userMutexTails.set(uid, nextTail);
  try {
    await prevTail;
    return await fn();
  } finally {
    release();
    if (userMutexTails.get(uid) === nextTail) {
      userMutexTails.delete(uid);
    }
  }
}

function normalizeStateForDate(
  raw: Partial<StoredUserUsageState> | null,
  todayKey: string,
  nowMs: number,
  uid?: string
): { state: StoredUserUsageState; changed: boolean } {
  let changed = false;
  if (!raw || typeof raw !== 'object') {
    return {
      state: {
        dateKeyUtc: todayKey,
        podcastCount: 0,
        completedPodcastRequestIds: [],
        inFlightPodcastTokens: [],
        audioReservedCount: 0,
        audioJobs: {},
      },
      changed: true,
    };
  }

  let audioReservedCount = Math.max(0, Number(raw.audioReservedCount) || 0);
  const audioJobs: Record<string, StoredAudioJobState> = {};
  if (raw.audioJobs && typeof raw.audioJobs === 'object') {
    for (const [epId, job] of Object.entries(raw.audioJobs)) {
      if (!job || typeof job !== 'object') continue;
      // Keep today's jobs intact; prune completed/old jobs from prior days
      if (job.reservedDateKey === todayKey) {
        const isLegacyPrepaid =
          (job.status === 'failed' || job.status === 'in_progress') &&
          job.slotReservedThisAttempt === undefined &&
          job.legacyPrepaidSlot === undefined;
        const nextJob: StoredAudioJobState = isLegacyPrepaid
          ? { ...job, legacyPrepaidSlot: true }
          : { ...job };
        if (isLegacyPrepaid) {
          changed = true;
        }
        // Release orphaned in-process audio reservation if server restarted cleanly
        if (
          uid &&
          raw.dateKeyUtc === todayKey &&
          nextJob.status === 'in_progress' &&
          nextJob.slotReservedThisAttempt === true &&
          !activeInProcessAudioKeys.has(`${uid}::${epId}`)
        ) {
          audioReservedCount = Math.max(0, audioReservedCount - 1);
          nextJob.status = 'failed';
          nextJob.slotReservedThisAttempt = false;
          changed = true;
        }
        audioJobs[epId] = nextJob;
      } else {
        changed = true;
      }
    }
  }

  if (raw.dateKeyUtc !== todayKey) {
    return {
      state: {
        dateKeyUtc: todayKey,
        podcastCount: 0,
        completedPodcastRequestIds: [],
        inFlightPodcastTokens: [],
        audioReservedCount: 0,
        audioJobs,
      },
      changed: true,
    };
  }

  // Prune orphaned in-flight podcast reservations (after server restart or expired lease)
  const rawInFlight = Array.isArray(raw.inFlightPodcastTokens) ? raw.inFlightPodcastTokens : [];
  const validInFlight = rawInFlight.filter((entry) => {
    if (!entry || !entry.token) return false;
    if (entry.reservedDateKey !== todayKey) {
      changed = true;
      return false;
    }
    const ageMs = nowMs - Date.parse(entry.startedAt || '');
    const aliveInProc = activeInProcessPodcastTokens.has(entry.token);
    if (!aliveInProc || (Number.isFinite(ageMs) && ageMs > IN_FLIGHT_LEASE_MS)) {
      changed = true;
      return false;
    }
    return true;
  });

  const podcastCount = Math.max(0, Number(raw.podcastCount) || 0);
  const completedPodcastRequestIds = Array.isArray(raw.completedPodcastRequestIds)
    ? raw.completedPodcastRequestIds.slice(-30)
    : [];

  return {
    state: {
      dateKeyUtc: todayKey,
      podcastCount,
      completedPodcastRequestIds,
      inFlightPodcastTokens: validInFlight,
      audioReservedCount,
      audioJobs,
    },
    changed,
  };
}

async function readUserUsageState(
  uid: string,
  now: Date = new Date()
): Promise<{ filePath: string; state: StoredUserUsageState }> {
  const filePath = await getUserUsageFilePath(uid);
  const todayKey = getUtcDateKey(now);
  let parsed: Partial<StoredUserUsageState> | null = null;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    parsed = JSON.parse(raw) as Partial<StoredUserUsageState>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      parsed = null;
    }
  }
  const { state, changed } = normalizeStateForDate(parsed, todayKey, now.getTime(), uid);
  if (changed && parsed !== null) {
    await writeUserUsageState(filePath, state);
  }
  return { filePath, state };
}

async function writeUserUsageState(filePath: string, state: StoredUserUsageState): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

export function toUsageSummary(
  state: StoredUserUsageState,
  now: Date = new Date()
): UserDailyUsageSummary {
  const limits = getDailyLimitsConfig();
  const resetAtUtc = getNextUtcResetIso(now);
  const podcastUsed = state.podcastCount + state.inFlightPodcastTokens.length;
  const audioUsed = state.audioReservedCount;
  const failedAudioEpisodeIds = Object.entries(state.audioJobs)
    .filter(
      ([, job]) =>
        job.reservedDateKey === state.dateKeyUtc &&
        job.status === 'failed' &&
        job.legacyPrepaidSlot === true
    )
    .map(([epId]) => epId);

  return {
    dateKeyUtc: state.dateKeyUtc,
    timezone: 'UTC',
    resetAtUtc,
    podcast: {
      used: podcastUsed,
      limit: limits.podcastDailyLimit,
      remaining: Math.max(0, limits.podcastDailyLimit - podcastUsed),
      resetAtUtc,
    },
    audio: {
      used: audioUsed,
      limit: limits.audioDailyLimit,
      remaining: Math.max(0, limits.audioDailyLimit - audioUsed),
      resetAtUtc,
    },
    failedAudioEpisodeIds,
  };
}

export async function getUserUsageSummary(
  uid: string,
  now: Date = new Date()
): Promise<UserDailyUsageSummary> {
  return withUserLock(uid, async () => {
    const { state } = await readUserUsageState(uid, now);
    return toUsageSummary(state, now);
  });
}

export async function reservePodcastGeneration(
  uid: string,
  requestId?: string,
  now: Date = new Date()
): Promise<{ token: string; reservedDateKey: string; usage: UserDailyUsageSummary }> {
  return withUserLock(uid, async () => {
    const { filePath, state } = await readUserUsageState(uid, now);
    const limits = getDailyLimitsConfig();
    const cleanReqId = requestId?.trim();

    if (cleanReqId) {
      if (state.completedPodcastRequestIds.includes(cleanReqId)) {
        throw Object.assign(
          new Error('This podcast creation request has already completed.'),
          { statusCode: 409, code: 'DUPLICATE_REQUEST', usage: toUsageSummary(state, now) }
        );
      }
      if (state.inFlightPodcastTokens.some((item) => item.token === cleanReqId)) {
        throw Object.assign(
          new Error('This podcast generation request is already in progress.'),
          { statusCode: 409, code: 'DUPLICATE_REQUEST', usage: toUsageSummary(state, now) }
        );
      }
    }

    const used = state.podcastCount + state.inFlightPodcastTokens.length;
    if (used >= limits.podcastDailyLimit) {
      const summary = toUsageSummary(state, now);
      throw Object.assign(
        new Error(
          `Daily free podcast creation limit reached (${limits.podcastDailyLimit}/${limits.podcastDailyLimit} used today). Your allowance resets at 00:00 UTC (${summary.resetAtUtc}). You can still open, play, chat with, or download existing episodes.`
        ),
        {
          statusCode: 429,
          code: 'PODCAST_DAILY_LIMIT_REACHED',
          usage: summary,
        }
      );
    }

    const token = cleanReqId || `pod-${crypto.randomUUID().slice(0, 12)}`;
    activeInProcessPodcastTokens.add(token);
    state.inFlightPodcastTokens.push({
      token,
      reservedDateKey: state.dateKeyUtc,
      startedAt: now.toISOString(),
    });
    await writeUserUsageState(filePath, state);

    return {
      token,
      reservedDateKey: state.dateKeyUtc,
      usage: toUsageSummary(state, now),
    };
  });
}

export async function commitPodcastGeneration(
  uid: string,
  token: string,
  now: Date = new Date()
): Promise<UserDailyUsageSummary> {
  return withUserLock(uid, async () => {
    const { filePath, state } = await readUserUsageState(uid, now);
    activeInProcessPodcastTokens.delete(token);
    const idx = state.inFlightPodcastTokens.findIndex((t) => t.token === token);
    if (idx >= 0) {
      const entry = state.inFlightPodcastTokens[idx];
      state.inFlightPodcastTokens.splice(idx, 1);
      if (entry.reservedDateKey === state.dateKeyUtc) {
        state.podcastCount += 1;
      }
    } else if (!state.completedPodcastRequestIds.includes(token)) {
      // Defensive: if UTC date rolled over or slot wasn't tracked, do not over-count past midnight
    }
    if (!state.completedPodcastRequestIds.includes(token)) {
      state.completedPodcastRequestIds.push(token);
      if (state.completedPodcastRequestIds.length > 30) {
        state.completedPodcastRequestIds = state.completedPodcastRequestIds.slice(-30);
      }
    }
    await writeUserUsageState(filePath, state);
    return toUsageSummary(state, now);
  });
}

export async function releasePodcastGeneration(
  uid: string,
  token: string,
  now: Date = new Date()
): Promise<UserDailyUsageSummary> {
  return withUserLock(uid, async () => {
    const { filePath, state } = await readUserUsageState(uid, now);
    activeInProcessPodcastTokens.delete(token);
    const before = state.inFlightPodcastTokens.length;
    state.inFlightPodcastTokens = state.inFlightPodcastTokens.filter((t) => t.token !== token);
    if (state.inFlightPodcastTokens.length !== before) {
      await writeUserUsageState(filePath, state);
    }
    return toUsageSummary(state, now);
  });
}

export async function reserveAudioGeneration(
  uid: string,
  episodeId: string,
  now: Date = new Date()
): Promise<{ consumedAdditional: boolean; usage: UserDailyUsageSummary }> {
  return withUserLock(uid, async () => {
    const { filePath, state } = await readUserUsageState(uid, now);
    const limits = getDailyLimitsConfig();
    const lockKey = `${uid}::${episodeId}`;
    const existingJob = state.audioJobs[episodeId];

    if (existingJob?.status === 'in_progress' && activeInProcessAudioKeys.has(lockKey)) {
      throw Object.assign(
        new Error('Audio synthesis is already running for this episode. Please wait for it to finish.'),
        { statusCode: 409, code: 'SYNTHESIS_IN_PROGRESS', usage: toUsageSummary(state, now) }
      );
    }

    // Free same-day retry for legacy pre-paid failed/interrupted jobs on the SAME episodeId
    if (
      existingJob &&
      existingJob.reservedDateKey === state.dateKeyUtc &&
      existingJob.legacyPrepaidSlot === true &&
      (existingJob.status === 'failed' ||
        (existingJob.status === 'in_progress' && !activeInProcessAudioKeys.has(lockKey)))
    ) {
      state.audioJobs[episodeId] = {
        ...existingJob,
        status: 'in_progress',
        attempts: (existingJob.attempts || 1) + 1,
        slotReservedThisAttempt: false,
        legacyPrepaidSlot: true,
        updatedAt: now.toISOString(),
      };
      activeInProcessAudioKeys.add(lockKey);
      await writeUserUsageState(filePath, state);
      return {
        consumedAdditional: false,
        usage: toUsageSummary(state, now),
      };
    }

    if (state.audioReservedCount >= limits.audioDailyLimit) {
      const summary = toUsageSummary(state, now);
      throw Object.assign(
        new Error(
          `Daily free AI audio generation limit reached (${limits.audioDailyLimit}/${limits.audioDailyLimit} used today). Your allowance resets at 00:00 UTC (${summary.resetAtUtc}). Previously failed episodes from today can still be retried without consuming extra allowance.`
        ),
        {
          statusCode: 429,
          code: 'AUDIO_DAILY_LIMIT_REACHED',
          usage: summary,
        }
      );
    }

    state.audioReservedCount += 1;
    state.audioJobs[episodeId] = {
      status: 'in_progress',
      reservedDateKey: state.dateKeyUtc,
      attempts: (existingJob?.attempts || 0) + 1,
      slotReservedThisAttempt: true,
      legacyPrepaidSlot: false,
      updatedAt: now.toISOString(),
    };
    activeInProcessAudioKeys.add(lockKey);
    await writeUserUsageState(filePath, state);

    return {
      consumedAdditional: true,
      usage: toUsageSummary(state, now),
    };
  });
}

export async function completeAudioGeneration(
  uid: string,
  episodeId: string,
  now: Date = new Date()
): Promise<UserDailyUsageSummary> {
  return withUserLock(uid, async () => {
    const { filePath, state } = await readUserUsageState(uid, now);
    activeInProcessAudioKeys.delete(`${uid}::${episodeId}`);
    const existingJob = state.audioJobs[episodeId];
    if (existingJob) {
      state.audioJobs[episodeId] = {
        ...existingJob,
        status: 'completed',
        slotReservedThisAttempt: false,
        legacyPrepaidSlot: false,
        lastError: undefined,
        updatedAt: now.toISOString(),
      };
      await writeUserUsageState(filePath, state);
    }
    return toUsageSummary(state, now);
  });
}

export async function failAudioGeneration(
  uid: string,
  episodeId: string,
  errorMessage: string,
  now: Date = new Date()
): Promise<UserDailyUsageSummary> {
  return withUserLock(uid, async () => {
    const { filePath, state } = await readUserUsageState(uid, now);
    activeInProcessAudioKeys.delete(`${uid}::${episodeId}`);
    const existingJob = state.audioJobs[episodeId];
    if (existingJob) {
      if (existingJob.slotReservedThisAttempt === true) {
        state.audioReservedCount = Math.max(0, state.audioReservedCount - 1);
      }
      state.audioJobs[episodeId] = {
        ...existingJob,
        status: 'failed',
        slotReservedThisAttempt: false,
        lastError: errorMessage.slice(0, 300),
        updatedAt: now.toISOString(),
      };
      await writeUserUsageState(filePath, state);
    }
    return toUsageSummary(state, now);
  });
}

export function resetInProcessUsageLocks(): void {
  activeInProcessAudioKeys.clear();
  activeInProcessPodcastTokens.clear();
}
