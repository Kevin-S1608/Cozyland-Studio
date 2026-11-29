import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AudioLabAnalysisResult, DialogueTurn, Episode } from '../src/types/podcast.ts';
import { DEFAULT_HOST_VOICE_CONFIG, normalizeHostVoicePair } from '../src/lib/voiceDefaults.ts';
import { createNewEpisodeShell } from './podcastPipeline.ts';
import { resolveSafeAudioFormat, sanitizeText, validateAudioBufferMagic } from './security.ts';
import {
  getAudioLabFilePath,
  getAudioLabMeta,
  getEpisode,
  saveAudioLabOriginal,
  saveEpisode,
  saveEpisodeCustomAudio,
} from './storage.ts';

function parseFiniteDurationSec(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Number(Math.min(7200, num).toFixed(2));
}

function distributeTurnTimingsIfUntimed(episode: Episode, totalDurationSec: number): Episode {
  if (totalDurationSec <= 0 || !Array.isArray(episode.dialogue) || episode.dialogue.length === 0) {
    return episode;
  }
  const hasAnyTiming = episode.dialogue.some((t) => Number(t.endTimeSec) > 0);
  if (hasAnyTiming) {
    return episode;
  }

  const weights = episode.dialogue.map((t) => Math.max(1, (t.text || '').trim().length));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0) || episode.dialogue.length;

  let cursor = 0;
  const timedTurns: DialogueTurn[] = episode.dialogue.map((turn, idx) => {
    const dur =
      idx === episode.dialogue.length - 1
        ? Math.max(0.1, Number((totalDurationSec - cursor).toFixed(2)))
        : Number(((weights[idx] / totalWeight) * totalDurationSec).toFixed(2));
    const startTimeSec = Number(cursor.toFixed(2));
    const endTimeSec = Number(Math.min(totalDurationSec, cursor + dur).toFixed(2));
    cursor = endTimeSec;
    return {
      ...turn,
      startTimeSec,
      endTimeSec,
      durationSec: Number(Math.max(0.1, endTimeSec - startTimeSec).toFixed(2)),
    };
  });

  const chapters = (episode.plan?.chapters || []).map((ch) => {
    const chTurns = timedTurns.filter((t) => t.chapterId === ch.id);
    if (chTurns.length === 0) return ch;
    return {
      ...ch,
      startTimeSec: chTurns[0].startTimeSec,
      endTimeSec: chTurns[chTurns.length - 1].endTimeSec,
    };
  });

  return {
    ...episode,
    plan: {
      ...episode.plan,
      chapters,
    },
    dialogue: timedTurns,
  };
}

function reconstructEpisodeFromSnapshot(
  uid: string,
  episodeId: string,
  snapshotRaw: unknown
): Episode | null {
  if (!snapshotRaw) return null;
  let snap: Record<string, unknown> | null = null;
  if (typeof snapshotRaw === 'string') {
    try {
      snap = JSON.parse(snapshotRaw) as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (typeof snapshotRaw === 'object') {
    snap = snapshotRaw as Record<string, unknown>;
  }
  if (!snap || typeof snap.topicInput !== 'string' || !snap.plan || typeof snap.plan !== 'object') {
    return null;
  }

  const rawDialogue = Array.isArray(snap.dialogue) ? (snap.dialogue as DialogueTurn[]) : [];
  const reconstructed = createNewEpisodeShell({
    ownerUid: uid,
    topicInput: snap.topicInput.slice(0, 12000),
    referenceUrl: typeof snap.referenceUrl === 'string' ? snap.referenceUrl.slice(0, 2048) : undefined,
    plan: snap.plan as Episode['plan'],
    dialogue: rawDialogue.slice(0, 80),
    conclusion: typeof snap.conclusion === 'string' ? snap.conclusion.slice(0, 6000) : '',
    qcReport: (snap.qcReport as Episode['qcReport']) || {
      passed: true,
      factualConsistencyNote: 'Restored from studio library.',
      languageNaturalnessNote: 'Restored episode metadata.',
      speakerBalanceOk: true,
      conclusionComplete: true,
      adjustmentsApplied: [],
    },
    coverSpec: (snap.coverSpec as Episode['coverSpec']) || {
      palette: ['#6D28D9', '#EC4899', '#22D3EE'],
      motif: 'waves',
      badgeLabel: 'Studio',
      subtitleLine: '',
      visualStyle: 'vibrant',
    },
    voiceConfig: normalizeHostVoicePair(
      (snap.voiceConfig as Episode['voiceConfig']) || DEFAULT_HOST_VOICE_CONFIG
    ),
  });

  reconstructed.id = episodeId;
  if (typeof snap.createdAt === 'string' && snap.createdAt) {
    reconstructed.createdAt = snap.createdAt;
  }
  if (Array.isArray(snap.chatHistory)) {
    reconstructed.chatHistory = (snap.chatHistory as Episode['chatHistory']).slice(0, 80);
  }
  return reconstructed;
}

/**
 * Stores an uploaded audio asset in Audio Voice Lab WITHOUT invoking Gemini.
 * Users can preview, replay, delete, or attach it to an episode with zero AI calls.
 */
export async function uploadAudioLabAssetWithoutAi(
  uid: string,
  input: {
    buffer: Buffer;
    originalName?: string;
    mimeType?: string;
    sizeBytes?: number;
    durationSec?: number;
  }
): Promise<AudioLabAnalysisResult> {
  if (!input.buffer || input.buffer.byteLength < 16) {
    throw Object.assign(new Error('Please select or drop a non-empty audio file.'), {
      statusCode: 400,
      code: 'NO_AUDIO_FILE',
    });
  }
  const safeFormat = resolveSafeAudioFormat(input.originalName, input.mimeType);
  if (!validateAudioBufferMagic(input.buffer, safeFormat.mimeType)) {
    throw Object.assign(new Error('Uploaded file did not pass audio header signature validation.'), {
      statusCode: 400,
      code: 'INVALID_AUDIO_FILE',
    });
  }

  const assetId = `lab-${crypto.randomUUID().slice(0, 10)}`;
  const durationSec = parseFiniteDurationSec(input.durationSec);
  const fileName = sanitizeText(input.originalName || `upload.${safeFormat.ext}`).slice(0, 180);

  const item: AudioLabAnalysisResult = {
    id: assetId,
    ownerUid: uid,
    fileName: fileName || `upload.${safeFormat.ext}`,
    mimeType: safeFormat.mimeType,
    sizeBytes: input.sizeBytes ?? input.buffer.byteLength,
    durationSec,
    classification: 'other',
    detectedLanguage: 'Not analyzed',
    transcript: '',
    segments: [],
    limitationsNote:
      'Original audio saved without AI analysis. You can play, attach it to an episode, or run AI analysis optionally.',
    originalAudioUrl: `/api/voice/lab/audio/${assetId}?variant=original`,
    createdAt: new Date().toISOString(),
  };

  await saveAudioLabOriginal(uid, assetId, input.buffer, safeFormat.ext, item);
  return item;
}

/**
 * Attaches user-provided audio directly to an episode WITHOUT calling Gemini text or TTS.
 * Preserves exact original audio bytes and format on disk.
 */
export async function attachCustomAudioToEpisode(
  uid: string,
  input: {
    episodeId: string;
    buffer: Buffer;
    originalName?: string;
    mimeType?: string;
    durationSec?: number;
    episodeSnapshot?: unknown;
  }
): Promise<Episode> {
  if (!input.buffer || input.buffer.byteLength < 16) {
    throw Object.assign(new Error('Please select or drop a non-empty audio file.'), {
      statusCode: 400,
      code: 'NO_AUDIO_FILE',
    });
  }

  const safeFormat = resolveSafeAudioFormat(input.originalName, input.mimeType);
  if (!validateAudioBufferMagic(input.buffer, safeFormat.mimeType)) {
    throw Object.assign(new Error('Uploaded file did not pass audio header signature validation.'), {
      statusCode: 400,
      code: 'INVALID_AUDIO_FILE',
    });
  }

  let existing = await getEpisode(uid, input.episodeId);
  if (!existing && input.episodeSnapshot) {
    const reconstructed = reconstructEpisodeFromSnapshot(uid, input.episodeId, input.episodeSnapshot);
    if (reconstructed) {
      existing = await saveEpisode(uid, reconstructed);
    }
  }
  if (!existing) {
    throw Object.assign(new Error('Episode not found in your studio library.'), {
      statusCode: 404,
      code: 'EPISODE_NOT_FOUND',
    });
  }

  const stored = await saveEpisodeCustomAudio(uid, existing.id, input.buffer, {
    ext: safeFormat.ext,
    mimeType: safeFormat.mimeType,
    originalName: input.originalName || path.basename(`custom.${safeFormat.ext}`),
  });

  const durationSec = parseFiniteDurationSec(input.durationSec) || existing.totalDurationSec || 0;
  const timedEpisode = distributeTurnTimingsIfUntimed(existing, durationSec);

  const safeLabel = sanitizeText(input.originalName || `custom.${stored.ext}`).slice(0, 120);
  const adjustments = (timedEpisode.qcReport?.adjustmentsApplied || []).filter(
    (note) => !note.startsWith('Custom uploaded audio attached:')
  );
  adjustments.push(`Custom uploaded audio attached: ${safeLabel} (${stored.mimeType}).`);

  const updated = await saveEpisode(uid, {
    ...timedEpisode,
    ownerUid: uid,
    audioUrl: stored.audioUrl,
    audioProvider: 'user-upload',
    totalDurationSec: durationSec,
    qcReport: {
      ...timedEpisode.qcReport,
      adjustmentsApplied: adjustments,
    },
  });

  return updated;
}

/**
 * Attaches an already-uploaded Audio Voice Lab original recording to an episode
 * WITHOUT invoking Gemini text or TTS generation.
 */
export async function attachAudioLabAssetToEpisode(
  uid: string,
  input: {
    episodeId: string;
    assetId: string;
    durationSec?: number;
    episodeSnapshot?: unknown;
  }
): Promise<Episode> {
  const found = await getAudioLabFilePath(uid, input.assetId, 'original');
  if (!found) {
    throw Object.assign(new Error('Uploaded Audio Voice Lab file was not found.'), {
      statusCode: 404,
      code: 'AUDIO_NOT_FOUND',
    });
  }

  const meta = await getAudioLabMeta(uid, input.assetId);
  const buffer = await fs.readFile(found.filePath);

  return attachCustomAudioToEpisode(uid, {
    episodeId: input.episodeId,
    buffer,
    originalName: meta?.fileName || path.basename(found.filePath),
    mimeType: found.mimeType,
    durationSec: parseFiniteDurationSec(input.durationSec) || meta?.durationSec || 0,
    episodeSnapshot: input.episodeSnapshot,
  });
}
