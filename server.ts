import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import { classifyGeminiError, isGeminiConfigured } from './server/ai.ts';
import {
  type AuthenticatedRequest,
  isFirebaseWebAppConfigured,
  loadServerFirebaseConfig,
  requireFirebaseAuth,
} from './server/firebaseAuth.ts';
import {
  analyzeAuthorizedVoiceSample,
  analyzeUploadedAudioLab,
  buildWavFile,
  createNewEpisodeShell,
  generateMusicCommentaryTrack,
  runGroundedEpisodeChat,
  runStageA,
  runStageD,
  runUnifiedStageAB,
  runVoicePreview,
  synthesizeAudioLabSpeech,
  translateAudioLabText,
} from './server/podcastPipeline.ts';
import {
  ALLOWED_AUDIO_MIME_TYPES,
  AttachLabAudioSchema,
  AudioLabCommentarySchema,
  AudioLabSynthesizeSchema,
  AudioLabTranslateSchema,
  ChatRequestSchema,
  createRateLimiter,
  EpisodePatchSchema,
  resolveSafeAudioFormat,
  sanitizeText,
  StageARequestSchema,
  StageBRequestSchema,
  StageDRequestSchema,
  validateAudioBufferMagic,
  VoicePreviewSchema,
  VoiceProfileSaveSchema,
} from './server/security.ts';
import {
  attachAudioLabAssetToEpisode,
  attachCustomAudioToEpisode,
  uploadAudioLabAssetWithoutAi,
} from './server/customAudio.ts';
import {
  deleteAudioLabAsset,
  deleteEpisode,
  deleteVoiceProfile,
  getAudioLabFilePath,
  getAudioLabMeta,
  getEpisode,
  getEpisodeAudioFile,
  getStoragePersistenceMode,
  getUserStorageStats,
  importLegacyWorkspaceData,
  listAudioLabItems,
  listEpisodes,
  listVoiceProfiles,
  saveAudioLabGenerated,
  saveAudioLabOriginal,
  saveEpisode,
  saveVoiceProfile,
  updateAudioLabMeta,
} from './server/storage.ts';
import {
  commitPodcastGeneration,
  completeAudioGeneration,
  failAudioGeneration,
  getUserUsageSummary,
  releasePodcastGeneration,
  reserveAudioGeneration,
  reservePodcastGeneration,
} from './server/usageLimits.ts';
import type { AudioLabAnalysisResult, GenerationProgressEvent } from './src/types/podcast.ts';
import { DEFAULT_HOST_VOICE_CONFIG, normalizeHostVoicePair } from './src/lib/voiceDefaults.ts';

const PORT = Number(process.env.PORT) || 3000;
const DEFAULT_VOICE_CONFIG = DEFAULT_HOST_VOICE_CONFIG;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15 MB max
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const allowedExt = new Set(['.wav', '.mp3', '.m4a', '.flac', '.webm', '.ogg']);
    if (ALLOWED_AUDIO_MIME_TYPES.has(file.mimetype.toLowerCase()) || allowedExt.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported audio format. Please upload WAV, MP3, M4A, FLAC, WEBM, or OGG.'));
    }
  },
});

function sendSseEvent(res: Response, event: GenerationProgressEvent): void {
  if (res.writableEnded) return;
  res.write(`event: ${event.type}\n`);
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function startSseKeepalive(res: Response, intervalMs = 8000): () => void {
  const timer = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': keepalive\n\n');
    }
  }, intervalMs);
  return () => clearInterval(timer);
}

function getUid(req: Request): string {
  const uid = (req as AuthenticatedRequest).authUser?.uid;
  if (!uid) {
    throw Object.assign(new Error('Authenticated user context missing.'), {
      statusCode: 401,
      code: 'AUTH_REQUIRED',
    });
  }
  return uid;
}

function formatRouteError(err: unknown): {
  statusCode: number;
  code: string;
  message: string;
  usage?: unknown;
} {
  const typed = err as { statusCode?: number; code?: string; message?: string; usage?: unknown } | null;
  if (typed?.statusCode && typed?.code) {
    return {
      statusCode: typed.statusCode,
      code: typed.code,
      message: typed.message || 'Request failed.',
      usage: typed.usage,
    };
  }
  const classified = classifyGeminiError(err);
  return {
    statusCode: classified.statusCode,
    code: classified.code,
    message: classified.message,
    usage: typed?.usage,
  };
}

function streamAudioFileWithRange(
  req: Request,
  res: Response,
  filePath: string,
  mimeType: string,
  downloadFilename?: string
): void {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  if (downloadFilename) {
    const safeFilename = downloadFilename.replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
  }

  const pipeStream = (stream: fs.ReadStream) => {
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream audio file.', code: 'AUDIO_STREAM_ERROR' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.pipe(res);
  };

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    if (Number.isNaN(start) || start < 0 || start >= fileSize || end >= fileSize || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': mimeType,
      'Cache-Control': 'private, no-store',
    });
    pipeStream(fs.createReadStream(filePath, { start, end }));
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Content-Type': mimeType,
      'Cache-Control': 'private, no-store',
    });
    pipeStream(fs.createReadStream(filePath));
  }
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '4mb' }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = crypto.randomUUID().slice(0, 8);
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    (req as Request & { requestId?: string }).requestId = requestId;
    next();
  });

  const apiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 45 });
  const api = express.Router();

  api.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, private');
    next();
  });

  // Public health check (contains zero secrets or PII)
  api.get('/health', (_req: Request, res: Response) => {
    const fbCfg = loadServerFirebaseConfig();
    res.json({
      ok: true,
      service: 'cozyland-studio',
      geminiConfigured: isGeminiConfigured(),
      firebaseProjectId: fbCfg.projectId,
      firebaseConfigured: isFirebaseWebAppConfigured(),
      persistenceMode: getStoragePersistenceMode(),
      timestamp: new Date().toISOString(),
    });
  });

  // Protect ALL subsequent /api/* routes with Firebase Admin verifyIdToken
  api.use(requireFirebaseAuth);

  // Per-user free-tier audio disk storage usage stats
  api.get('/storage/stats', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const stats = await getUserStorageStats(uid);
      res.json(stats);
    } catch (err) {
      next(err);
    }
  });

  // Per-user UTC daily free-tier allowance status (read-only; never consumes quota)
  api.get('/usage', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const usage = await getUserUsageSummary(uid);
      res.json({ usage });
    } catch (err) {
      next(err);
    }
  });

  // Idempotent legacy migration endpoint for existing .cozyland-data items
  api.post('/migration/import-legacy', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const summary = await importLegacyWorkspaceData(uid);
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  api.post('/stage-a', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });

    try {
      getUid(req);
      const parsed = StageARequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid request payload.',
          code: 'VALIDATION_ERROR',
        });
      }
      const result = await runStageA({
        ...parsed.data,
        referenceUrl: parsed.data.referenceUrl || undefined,
        signal: controller.signal,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  api.post('/stage-b', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });

    let reservationToken: string | null = null;
    let uid = '';
    try {
      uid = getUid(req);
      const parsed = StageBRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid stage B payload.',
          code: 'VALIDATION_ERROR',
        });
      }

      const data = parsed.data;
      const reservation = await reservePodcastGeneration(uid, data.requestId);
      reservationToken = reservation.token;

      const voiceConfig = normalizeHostVoicePair(data.voiceConfig || DEFAULT_VOICE_CONFIG);
      const stageAB = await runUnifiedStageAB({
        topicInput: data.topicInput,
        referenceUrl: data.referenceUrl || undefined,
        language: data.language,
        duration: data.duration,
        style: data.style,
        existingPlan: data.plan,
        voiceConfig,
        signal: controller.signal,
      });

      const episode = await saveEpisode(
        uid,
        createNewEpisodeShell({
          ownerUid: uid,
          topicInput: data.topicInput,
          referenceUrl: data.referenceUrl || undefined,
          plan: stageAB.plan,
          dialogue: stageAB.dialogue,
          conclusion: stageAB.conclusion,
          qcReport: stageAB.qcReport,
          coverSpec: stageAB.coverSpec,
          voiceConfig,
        })
      );

      const usage = await commitPodcastGeneration(uid, reservationToken);
      reservationToken = null;
      res.json({ episode, usage });
    } catch (err) {
      if (reservationToken && uid) {
        await releasePodcastGeneration(uid, reservationToken).catch(() => undefined);
      }
      next(err);
    }
  });

  api.post('/stage-b-stream', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    let uid = '';
    let reservation: Awaited<ReturnType<typeof reservePodcastGeneration>>;
    const parsed = StageBRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid streaming request payload.',
        code: 'VALIDATION_ERROR',
      });
    }

    try {
      uid = getUid(req);
      reservation = await reservePodcastGeneration(uid, parsed.data.requestId);
    } catch (err) {
      return next(err);
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const stopKeepalive = startSseKeepalive(res);
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });

    let committed = false;
    try {
      const data = parsed.data;
      const voiceConfig = normalizeHostVoicePair(data.voiceConfig || DEFAULT_VOICE_CONFIG);
      const stageAB = await runUnifiedStageAB({
        topicInput: data.topicInput,
        referenceUrl: data.referenceUrl || undefined,
        language: data.language,
        duration: data.duration,
        style: data.style,
        existingPlan: data.plan,
        voiceConfig,
        signal: controller.signal,
        onEvent: (evt) => sendSseEvent(res, evt),
      });

      const episode = await saveEpisode(
        uid,
        createNewEpisodeShell({
          ownerUid: uid,
          topicInput: data.topicInput,
          referenceUrl: data.referenceUrl || undefined,
          plan: stageAB.plan,
          dialogue: stageAB.dialogue,
          conclusion: stageAB.conclusion,
          qcReport: stageAB.qcReport,
          coverSpec: stageAB.coverSpec,
          voiceConfig,
        })
      );

      const usage = await commitPodcastGeneration(uid, reservation.token);
      committed = true;

      sendSseEvent(res, {
        type: 'done',
        episode,
        usage,
        message: 'Script, quality review, and artwork direction ready.',
      });
    } catch (err) {
      const usage = committed
        ? undefined
        : await releasePodcastGeneration(uid, reservation.token).catch(() => undefined);
      const formatted = formatRouteError(err);
      sendSseEvent(res, {
        type: 'error',
        error: formatted.message,
        code: formatted.code,
        usage: (usage || formatted.usage) as GenerationProgressEvent['usage'],
      });
    } finally {
      stopKeepalive();
      if (!res.writableEnded) res.end();
    }
  });

  api.post('/stage-d', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });

    let uid = '';
    let reservedEpisodeId: string | null = null;
    try {
      uid = getUid(req);
      const parsed = StageDRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid audio generation payload.',
          code: 'VALIDATION_ERROR',
        });
      }

      let existing = await getEpisode(uid, parsed.data.episodeId);
      if (!existing && parsed.data.episodeSnapshot) {
        const snap = parsed.data.episodeSnapshot;
        const reconstructed = createNewEpisodeShell({
          ownerUid: uid,
          topicInput: snap.topicInput,
          referenceUrl: snap.referenceUrl,
          plan: snap.plan,
          dialogue: parsed.data.turns.map((t) => ({
            ...t,
            startTimeSec: 0,
            endTimeSec: 0,
            durationSec: 0,
            audioStatus: 'pending',
          })),
          conclusion: snap.conclusion || '',
          qcReport: snap.qcReport || {
            passed: true,
            factualConsistencyNote: 'Restored from studio library.',
            languageNaturalnessNote: `Restored ${parsed.data.language} episode.`,
            speakerBalanceOk: true,
            conclusionComplete: true,
            adjustmentsApplied: [],
          },
          coverSpec: snap.coverSpec || {
            palette: ['#6D28D9', '#EC4899', '#22D3EE'],
            motif: 'waves',
            badgeLabel: snap.plan?.style || 'Studio',
            subtitleLine: snap.plan?.subtitle || '',
            visualStyle: 'vibrant',
          },
          voiceConfig: normalizeHostVoicePair(parsed.data.voiceConfig),
        });
        reconstructed.id = parsed.data.episodeId;
        if (snap.createdAt) reconstructed.createdAt = snap.createdAt;
        existing = await saveEpisode(uid, reconstructed);
      }
      if (!existing) {
        return res.status(404).json({
          error: 'Episode not found in your studio library.',
          code: 'EPISODE_NOT_FOUND',
        });
      }

      await reserveAudioGeneration(uid, existing.id);
      reservedEpisodeId = existing.id;

      const updatedEpisode = await runStageD(uid, {
        episode: {
          ...existing,
          voiceConfig: normalizeHostVoicePair(parsed.data.voiceConfig),
          dialogue: parsed.data.turns.map((t) => ({
            ...t,
            startTimeSec: 0,
            endTimeSec: 0,
            durationSec: 0,
            audioStatus: 'pending',
          })),
        },
        signal: controller.signal,
      });

      const usage = await completeAudioGeneration(uid, existing.id);
      reservedEpisodeId = null;
      res.json({ episode: updatedEpisode, usage });
    } catch (err) {
      if (reservedEpisodeId && uid) {
        const formatted = formatRouteError(err);
        const usage = await failAudioGeneration(uid, reservedEpisodeId, formatted.message).catch(
          () => undefined
        );
        if (err && typeof err === 'object' && usage) {
          (err as { usage?: unknown }).usage = usage;
        }
      }
      next(err);
    }
  });

  api.post('/stage-d-stream', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    let uid = '';
    const parsed = StageDRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid audio stream payload.',
        code: 'VALIDATION_ERROR',
      });
    }

    let existing: Awaited<ReturnType<typeof getEpisode>> = null;
    try {
      uid = getUid(req);
      existing = await getEpisode(uid, parsed.data.episodeId);
      if (!existing && parsed.data.episodeSnapshot) {
        const snap = parsed.data.episodeSnapshot;
        const reconstructed = createNewEpisodeShell({
          ownerUid: uid,
          topicInput: snap.topicInput,
          referenceUrl: snap.referenceUrl,
          plan: snap.plan,
          dialogue: parsed.data.turns.map((t) => ({
            ...t,
            startTimeSec: 0,
            endTimeSec: 0,
            durationSec: 0,
            audioStatus: 'pending',
          })),
          conclusion: snap.conclusion || '',
          qcReport: snap.qcReport || {
            passed: true,
            factualConsistencyNote: 'Restored from studio library.',
            languageNaturalnessNote: `Restored ${parsed.data.language} episode.`,
            speakerBalanceOk: true,
            conclusionComplete: true,
            adjustmentsApplied: [],
          },
          coverSpec: snap.coverSpec || {
            palette: ['#6D28D9', '#EC4899', '#22D3EE'],
            motif: 'waves',
            badgeLabel: snap.plan?.style || 'Studio',
            subtitleLine: snap.plan?.subtitle || '',
            visualStyle: 'vibrant',
          },
          voiceConfig: normalizeHostVoicePair(parsed.data.voiceConfig),
        });
        reconstructed.id = parsed.data.episodeId;
        if (snap.createdAt) reconstructed.createdAt = snap.createdAt;
        existing = await saveEpisode(uid, reconstructed);
      }
      if (!existing) {
        return res.status(404).json({
          error: 'Episode not found in your studio library.',
          code: 'EPISODE_NOT_FOUND',
        });
      }

      await reserveAudioGeneration(uid, existing.id);
    } catch (err) {
      return next(err);
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const stopKeepalive = startSseKeepalive(res);
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });

    let completed = false;
    try {
      sendSseEvent(res, {
        type: 'stage',
        stage: 'audio_hosts',
        message: 'Generating spoken host audio segments for Riya and Arjun...',
      });

      const updatedEpisode = await runStageD(uid, {
        episode: {
          ...existing,
          voiceConfig: normalizeHostVoicePair(parsed.data.voiceConfig),
          dialogue: parsed.data.turns.map((t) => ({
            ...t,
            startTimeSec: 0,
            endTimeSec: 0,
            durationSec: 0,
            audioStatus: 'pending',
          })),
        },
        signal: controller.signal,
        onProgress: (completedSegs, totalSegs, message) => {
          sendSseEvent(res, {
            type: 'audio_progress',
            stage: completedSegs === totalSegs ? 'audio_combining' : 'audio_hosts',
            completedSegments: completedSegs,
            totalSegments: totalSegs,
            message,
          });
        },
      });

      const usage = await completeAudioGeneration(uid, existing.id);
      completed = true;

      sendSseEvent(res, {
        type: 'done',
        stage: 'finalizing',
        episode: updatedEpisode,
        usage,
        message: 'Podcast audio master ready!',
      });
    } catch (err) {
      const formatted = formatRouteError(err);
      const usage = completed
        ? undefined
        : await failAudioGeneration(uid, existing.id, formatted.message).catch(() => undefined);
      sendSseEvent(res, {
        type: 'error',
        error: formatted.message,
        code: formatted.code,
        usage: (usage || formatted.usage) as GenerationProgressEvent['usage'],
      });
    } finally {
      stopKeepalive();
      if (!res.writableEnded) res.end();
    }
  });

  api.get('/audio/:episodeId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const found = await getEpisodeAudioFile(uid, String(req.params.episodeId));
      if (!found) {
        return res.status(404).json({ error: 'Audio file not found.', code: 'AUDIO_NOT_FOUND' });
      }
      const downloadName =
        req.query.download === '1'
          ? `cozyland-${String(req.params.episodeId)}.${found.ext}`
          : undefined;
      streamAudioFileWithRange(req, res, found.filePath, found.mimeType, downloadName);
    } catch (err) {
      next(err);
    }
  });

  api.get('/episodes', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const episodes = await listEpisodes(uid);
      res.json({ episodes });
    } catch (err) {
      next(err);
    }
  });

  api.get('/episodes/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const episode = await getEpisode(uid, String(req.params.id));
      if (!episode) {
        return res.status(404).json({ error: 'Episode not found.', code: 'EPISODE_NOT_FOUND' });
      }
      res.json({ episode });
    } catch (err) {
      next(err);
    }
  });

  api.patch('/episodes/:id', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const parsed = EpisodePatchSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid episode update payload.',
          code: 'VALIDATION_ERROR',
        });
      }
      const episode = await getEpisode(uid, String(req.params.id));
      if (!episode) {
        return res.status(404).json({ error: 'Episode not found.', code: 'EPISODE_NOT_FOUND' });
      }
      const title = parsed.data.title ? sanitizeText(parsed.data.title).slice(0, 180) : undefined;
      const coverSpec = parsed.data.coverSpec;
      const coverImageDataUrl = parsed.data.coverImageDataUrl;

      const updated = await saveEpisode(uid, {
        ...episode,
        plan: title ? { ...episode.plan, title } : episode.plan,
        coverSpec: coverSpec ? { ...episode.coverSpec, ...coverSpec } : episode.coverSpec,
        coverImageDataUrl: coverImageDataUrl ?? episode.coverImageDataUrl,
      });
      res.json({ episode: updated });
    } catch (err) {
      next(err);
    }
  });

  api.delete('/episodes/:id', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const deleted = await deleteEpisode(uid, String(req.params.id));
      if (!deleted) {
        return res.status(404).json({ error: 'Episode not found.', code: 'EPISODE_NOT_FOUND' });
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Attach user-provided audio directly to an episode WITHOUT calling Gemini text or TTS
  api.post(
    '/episodes/:id/audio',
    apiLimiter,
    upload.single('audio'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const uid = getUid(req);
        if (!req.file || !req.file.buffer) {
          return res.status(400).json({
            error: 'Please select or drop an audio file (WAV, MP3, M4A, FLAC, WEBM, or OGG).',
            code: 'NO_AUDIO_FILE',
          });
        }
        const episode = await attachCustomAudioToEpisode(uid, {
          episodeId: String(req.params.id),
          buffer: req.file.buffer,
          originalName: req.file.originalname,
          mimeType: req.file.mimetype,
          durationSec: Number(req.body.durationSec) || 0,
          episodeSnapshot: req.body.episodeSnapshot,
        });
        res.json({ episode });
      } catch (err) {
        next(err);
      }
    }
  );

  // Attach an existing Audio Voice Lab original upload to an episode WITHOUT calling Gemini
  api.post('/episodes/:id/audio/from-lab', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const parsed = AttachLabAudioSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid attach audio payload.',
          code: 'VALIDATION_ERROR',
        });
      }
      const episode = await attachAudioLabAssetToEpisode(uid, {
        episodeId: String(req.params.id),
        assetId: parsed.data.assetId,
        durationSec: parsed.data.durationSec,
        episodeSnapshot: parsed.data.episodeSnapshot,
      });
      res.json({ episode });
    } catch (err) {
      next(err);
    }
  });

  api.post('/chat', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const parsed = ChatRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid chat request.',
          code: 'VALIDATION_ERROR',
        });
      }
      const episode = await getEpisode(uid, parsed.data.episodeId);
      if (!episode) {
        return res.status(404).json({ error: 'Episode not found.', code: 'EPISODE_NOT_FOUND' });
      }
      const { answer, groundedSources } = await runGroundedEpisodeChat(episode, parsed.data.question);
      const now = new Date().toISOString();
      const userMsg = {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        role: 'user' as const,
        content: sanitizeText(parsed.data.question),
        createdAt: now,
      };
      const assistantMsg = {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        role: 'assistant' as const,
        content: answer,
        createdAt: new Date().toISOString(),
        groundedSources,
      };
      const updated = await saveEpisode(uid, {
        ...episode,
        chatHistory: [...(episode.chatHistory || []), userMsg, assistantMsg],
      });
      res.json({ userMsg, assistantMsg, episode: updated });
    } catch (err) {
      next(err);
    }
  });

  api.post('/voice/preview', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      getUid(req);
      const parsed = VoicePreviewSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid voice preview payload.',
          code: 'VALIDATION_ERROR',
        });
      }
      const preview = await runVoicePreview(parsed.data);
      res.json(preview);
    } catch (err) {
      next(err);
    }
  });

  api.get('/voice/profiles', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const profiles = await listVoiceProfiles(uid);
      res.json({ profiles });
    } catch (err) {
      next(err);
    }
  });

  api.post('/voice/profile', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const parsed = VoiceProfileSaveSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid voice profile payload.',
          code: 'VALIDATION_ERROR',
        });
      }
      const profile = await saveVoiceProfile(uid, parsed.data);
      res.json({ profile });
    } catch (err) {
      next(err);
    }
  });

  api.delete('/voice/profile/:id', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const deleted = await deleteVoiceProfile(uid, String(req.params.id));
      if (!deleted) {
        return res.status(404).json({ error: 'Voice profile not found.', code: 'PROFILE_NOT_FOUND' });
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  api.post(
    '/voice/import',
    apiLimiter,
    upload.single('audio'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const uid = getUid(req);
        const consentConfirmed = req.body.consentConfirmed === 'true' || req.body.consentConfirmed === true;
        if (!consentConfirmed) {
          return res.status(400).json({
            error: 'Explicit voice authorization consent is required before analyzing a voice recording.',
            code: 'CONSENT_REQUIRED',
          });
        }
        if (!req.file || !req.file.buffer) {
          return res.status(400).json({
            error: 'Please upload a valid WAV, MP3, M4A, or FLAC audio recording.',
            code: 'NO_AUDIO_FILE',
          });
        }
        if (req.file.size > 10 * 1024 * 1024) {
          return res.status(400).json({
            error: 'Voice calibration sample exceeds 10 MB limit. Upload a concise 5–30 second sample.',
            code: 'UPLOAD_ERROR',
          });
        }
        if (!validateAudioBufferMagic(req.file.buffer, req.file.mimetype)) {
          return res.status(400).json({
            error: 'The uploaded file failed audio signature validation.',
            code: 'INVALID_AUDIO_FILE',
          });
        }

        const assignedHost = req.body.assignedHost === 'Arjun' ? 'Arjun' : 'Riya';
        const profileName = sanitizeText(String(req.body.profileName || `${assignedHost} Custom Calibrated`)).slice(0, 80);
        const durationSec = Math.max(0, Number(req.body.durationSec) || 0);

        const analysis = await analyzeAuthorizedVoiceSample({
          audioBuffer: req.file.buffer,
          mimeType: req.file.mimetype || 'audio/wav',
          assignedHost,
        });

        const savedProfile = await saveVoiceProfile(uid, {
          name: profileName,
          assignedHost,
          config: {
            voiceName: analysis.recommendedVoiceName,
            speed: analysis.recommendedSpeed,
            expressiveness: 'Expressive',
            energy: analysis.recommendedEnergy,
            deliveryStyle: 'Conversational',
            pauseStyle: 'Natural',
            calibrationNote: analysis.calibrationNote,
          },
          isCustomCalibrated: true,
          calibrationSummary: analysis.calibrationSummary,
          consentConfirmed: true,
          sampleDurationSec: durationSec,
        });

        res.json({
          profile: savedProfile,
          transcript: analysis.transcript,
          cloningCapabilityNote:
            'Gemini TTS generates new speech using calibrated studio voices rather than direct raw-audio voice cloning. Your voice sample was analyzed to match vocal cadence and timbre.',
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // =========================================================================
  // Audio Voice Lab Routes (Upload -> Understand -> Transform -> Synthesize)
  // =========================================================================
  api.get('/voice/lab/items', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const items = await listAudioLabItems(uid);
      res.json({ items });
    } catch (err) {
      next(err);
    }
  });

  // Upload & store original audio in Audio Voice Lab WITHOUT invoking Gemini AI
  api.post(
    '/voice/lab/upload',
    apiLimiter,
    upload.single('audio'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const uid = getUid(req);
        if (!req.file || !req.file.buffer) {
          return res.status(400).json({
            error: 'Please select or drop an audio file (WAV, MP3, M4A, FLAC, WEBM, or OGG).',
            code: 'NO_AUDIO_FILE',
          });
        }
        const item = await uploadAudioLabAssetWithoutAi(uid, {
          buffer: req.file.buffer,
          originalName: req.file.originalname,
          mimeType: req.file.mimetype,
          sizeBytes: req.file.size,
          durationSec: Number(req.body.durationSec) || 0,
        });
        res.json({ item });
      } catch (err) {
        next(err);
      }
    }
  );

  // Explicit opt-in AI analysis of an already-uploaded Audio Voice Lab asset
  api.post('/voice/lab/item/:assetId/analyze', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const assetId = String(req.params.assetId);
      const found = await getAudioLabFilePath(uid, assetId, 'original');
      if (!found) {
        return res.status(404).json({ error: 'Audio lab file not found.', code: 'AUDIO_NOT_FOUND' });
      }
      const buffer = await fs.promises.readFile(found.filePath);
      const analysis = await analyzeUploadedAudioLab({
        audioBuffer: buffer,
        mimeType: found.mimeType,
      });
      const updated = await updateAudioLabMeta(uid, assetId, {
        classification: analysis.classification,
        detectedLanguage: analysis.detectedLanguage,
        transcript: analysis.transcript,
        segments: analysis.segments,
        musicProfile: analysis.musicProfile,
        limitationsNote: analysis.limitationsNote,
      });
      if (!updated) {
        return res.status(404).json({ error: 'Audio lab metadata not found.', code: 'ASSET_NOT_FOUND' });
      }
      res.json({ item: updated });
    } catch (err) {
      next(err);
    }
  });

  api.post(
    '/voice/lab/analyze',
    apiLimiter,
    upload.single('audio'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const uid = getUid(req);
        if (!req.file || !req.file.buffer) {
          return res.status(400).json({
            error: 'Please select or drop an audio file (WAV, MP3, M4A, FLAC, WEBM, or OGG).',
            code: 'NO_AUDIO_FILE',
          });
        }
        const safeFormat = resolveSafeAudioFormat(req.file.originalname, req.file.mimetype);
        if (!validateAudioBufferMagic(req.file.buffer, safeFormat.mimeType)) {
          return res.status(400).json({
            error: 'Uploaded file did not pass audio header signature validation.',
            code: 'INVALID_AUDIO_FILE',
          });
        }

        const assetId = `lab-${crypto.randomUUID().slice(0, 10)}`;
        const durationSec = Math.max(0, Number(req.body.durationSec) || 0);

        const analysis = await analyzeUploadedAudioLab({
          audioBuffer: req.file.buffer,
          mimeType: safeFormat.mimeType,
        });

        const item: AudioLabAnalysisResult = {
          id: assetId,
          ownerUid: uid,
          fileName: sanitizeText(req.file.originalname || `upload.${safeFormat.ext}`).slice(0, 180),
          mimeType: safeFormat.mimeType,
          sizeBytes: req.file.size,
          durationSec,
          classification: analysis.classification,
          detectedLanguage: analysis.detectedLanguage,
          transcript: analysis.transcript,
          segments: analysis.segments,
          musicProfile: analysis.musicProfile,
          limitationsNote: analysis.limitationsNote,
          originalAudioUrl: `/api/voice/lab/audio/${assetId}?variant=original`,
          createdAt: new Date().toISOString(),
        };

        // Preserve original uploaded audio untouched until user explicitly deletes it
        await saveAudioLabOriginal(uid, assetId, req.file.buffer, safeFormat.ext, item);
        res.json({ item });
      } catch (err) {
        next(err);
      }
    }
  );

  api.post('/voice/lab/translate', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const parsed = AudioLabTranslateSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid translation payload.',
          code: 'VALIDATION_ERROR',
        });
      }
      const { translatedText } = await translateAudioLabText({
        text: parsed.data.text,
        targetLanguage: parsed.data.targetLanguage,
      });

      if (parsed.data.assetId) {
        await updateAudioLabMeta(uid, parsed.data.assetId, {
          transcript: parsed.data.text,
          translatedLanguage: parsed.data.targetLanguage,
          translatedText,
        });
      }

      res.json({ translatedText, targetLanguage: parsed.data.targetLanguage });
    } catch (err) {
      next(err);
    }
  });

  api.post('/voice/lab/synthesize', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const parsed = AudioLabSynthesizeSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid speech synthesis payload.',
          code: 'VALIDATION_ERROR',
        });
      }
      const { wavBuffer, durationSec } = await synthesizeAudioLabSpeech({
        text: parsed.data.text,
        language: parsed.data.language,
        voiceConfig: parsed.data.voiceConfig,
        speakerLabel: parsed.data.speakerLabel,
      });

      const assetId = parsed.data.assetId || `lab-${crypto.randomUUID().slice(0, 10)}`;
      const generatedUrl = await saveAudioLabGenerated(uid, assetId, wavBuffer);

      res.json({
        assetId,
        audioUrl: generatedUrl,
        audioBase64: wavBuffer.toString('base64'),
        mimeType: 'audio/wav',
        durationSec,
      });
    } catch (err) {
      next(err);
    }
  });

  api.post('/voice/lab/commentary', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const parsed = AudioLabCommentarySchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid commentary request.',
          code: 'VALIDATION_ERROR',
        });
      }

      const meta = await getAudioLabMeta(uid, parsed.data.assetId);
      if (!meta || !meta.musicProfile) {
        return res.status(404).json({
          error: 'Musical audio analysis not found for this item.',
          code: 'MUSIC_ANALYSIS_NOT_FOUND',
        });
      }

      const result = await generateMusicCommentaryTrack({
        musicProfile: meta.musicProfile,
        language: parsed.data.language,
        focusNote: parsed.data.focusNote,
        voiceConfig: normalizeHostVoicePair(parsed.data.voiceConfig || DEFAULT_VOICE_CONFIG),
      });

      const generatedUrl = await saveAudioLabGenerated(uid, meta.id, result.wavBuffer);
      res.json({
        assetId: meta.id,
        dialogue: result.dialogue,
        audioUrl: generatedUrl,
        audioBase64: result.wavBuffer.toString('base64'),
        mimeType: 'audio/wav',
        durationSec: result.durationSec,
      });
    } catch (err) {
      next(err);
    }
  });

  api.get('/voice/lab/audio/:assetId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const variant = req.query.variant === 'generated' ? 'generated' : 'original';
      const found = await getAudioLabFilePath(uid, String(req.params.assetId), variant);
      if (!found) {
        return res.status(404).json({ error: 'Audio lab file not found.', code: 'AUDIO_NOT_FOUND' });
      }
      const ext = variant === 'generated' ? 'wav' : path.extname(found.filePath).replace('.', '') || 'wav';
      const downloadName =
        req.query.download === '1' ? `cozyland-${String(req.params.assetId)}-${variant}.${ext}` : undefined;
      streamAudioFileWithRange(req, res, found.filePath, found.mimeType, downloadName);
    } catch (err) {
      next(err);
    }
  });

  api.delete('/voice/lab/item/:assetId', apiLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = getUid(req);
      const deleted = await deleteAudioLabAsset(uid, String(req.params.assetId));
      if (!deleted) {
        return res.status(404).json({ error: 'Audio lab asset not found.', code: 'ASSET_NOT_FOUND' });
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  api.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: 'API endpoint not found.',
      code: 'API_ROUTE_NOT_FOUND',
    });
  });

  app.use('/api', api);

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (!req.path.startsWith('/api')) {
      return next(err);
    }
    const requestId = (req as Request & { requestId?: string }).requestId;
    const parseErr = err as { type?: string; status?: number };
    if (parseErr?.type === 'entity.parse.failed' || (err instanceof SyntaxError && parseErr?.status === 400)) {
      return res.status(400).json({
        error: 'Malformed JSON request body.',
        code: 'INVALID_JSON_BODY',
        requestId,
      });
    }
    if (parseErr?.type === 'entity.too.large') {
      return res.status(413).json({
        error: 'Request payload exceeds 4 MB limit.',
        code: 'PAYLOAD_TOO_LARGE',
        requestId,
      });
    }
    if (err instanceof multer.MulterError) {
      return res.status(400).json({
        error: err.code === 'LIMIT_FILE_SIZE' ? 'Audio file exceeds 15 MB limit.' : err.message,
        code: 'UPLOAD_ERROR',
        requestId,
      });
    }
    const statusCode = (err as { statusCode?: number }).statusCode;
    const code = (err as { code?: string }).code;
    const usage = (err as { usage?: unknown }).usage;
    if (statusCode && code) {
      return res.status(statusCode).json({
        error: (err as Error).message,
        code,
        usage,
        requestId,
      });
    }
    const classified = classifyGeminiError(err);
    res.status(classified.statusCode).json({
      error: classified.message,
      code: classified.code,
      usage,
      requestId,
    });
  });

  const isProd = process.env.NODE_ENV === 'production';
  const publicDir = path.resolve(process.cwd(), 'public');
  const distDir = path.resolve(process.cwd(), 'dist');

  const resolveStaticFile = (name: string) =>
    isProd && fs.existsSync(path.join(distDir, name)) ? path.join(distDir, name) : path.join(publicDir, name);

  app.get('/robots.txt', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(resolveStaticFile('robots.txt'));
  });

  app.get('/sitemap.xml', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(resolveStaticFile('sitemap.xml'));
  });

  app.get('/llms.txt', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(resolveStaticFile('llms.txt'));
  });

  app.get(['/ai-catalog.json', '/.well-known/ai-catalog.json'], (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(resolveStaticFile('ai-catalog.json'));
  });

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distAssetsDir = path.join(distDir, 'assets').replace(/\\/g, '/') + '/';
    const gzipCache = new Map<string, Buffer>();
    const COMPRESSIBLE_TEXT_MIME: Record<string, string> = {
      '.js': 'application/javascript; charset=utf-8',
      '.mjs': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml; charset=utf-8',
      '.xml': 'application/xml; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
    };

    const sendCompressedTextIfAccepted = (
      req: Request,
      res: Response,
      filePath: string,
      cacheControl: string,
      extraHeaders?: Record<string, string>
    ): boolean => {
      const ext = path.extname(filePath).toLowerCase();
      const mime = COMPRESSIBLE_TEXT_MIME[ext];
      if (!mime) return false;
      const acceptEncoding = String(req.headers['accept-encoding'] || '');
      if (!acceptEncoding.includes('gzip') || req.headers.range) return false;
      if (!fs.existsSync(filePath)) return false;

      let gz = gzipCache.get(filePath);
      if (!gz) {
        const raw = fs.readFileSync(filePath);
        gz = zlib.gzipSync(raw, { level: zlib.constants.Z_BEST_COMPRESSION });
        if (gzipCache.size < 250) {
          gzipCache.set(filePath, gz);
        }
      }
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Cache-Control', cacheControl);
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          res.setHeader(k, v);
        }
      }
      res.send(gz);
      return true;
    };

    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
      const relPath = req.path === '/' ? 'index.html' : req.path.replace(/^\/+/, '');
      const candidate = path.resolve(distDir, relPath);
      if (!candidate.startsWith(distDir + path.sep) && candidate !== path.join(distDir, 'index.html')) {
        return next();
      }
      if (!fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) {
        return next();
      }
      const normalized = candidate.replace(/\\/g, '/');
      const cacheControl = normalized.startsWith(distAssetsDir)
        ? 'public, max-age=31536000, immutable'
        : normalized.endsWith('.html')
        ? 'no-cache, must-revalidate'
        : 'public, max-age=3600';
      const extraHeaders = normalized.endsWith('index.html')
        ? { Link: '</.well-known/ai-catalog.json>; rel="ai-catalog"' }
        : undefined;
      if (sendCompressedTextIfAccepted(req, res, candidate, cacheControl, extraHeaders)) {
        return;
      }
      next();
    });

    app.use(
      express.static(distDir, {
        etag: true,
        lastModified: true,
        setHeaders: (res, filePath) => {
          const normalized = filePath.replace(/\\/g, '/');
          if (normalized.startsWith(distAssetsDir)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (/\.(webp|jpe?g|png|ico|svg|woff2?)$/i.test(normalized)) {
            res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
          } else if (/\/(robots\.txt|sitemap\.xml|llms\.txt|ai-catalog\.json)$/i.test(normalized)) {
            res.setHeader('Cache-Control', 'public, max-age=3600');
          } else if (normalized.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
            res.setHeader('Link', '</.well-known/ai-catalog.json>; rel="ai-catalog"');
          }
        },
      })
    );
    app.get('*', (req: Request, res: Response) => {
      const indexHtmlPath = path.join(distDir, 'index.html');
      if (
        sendCompressedTextIfAccepted(req, res, indexHtmlPath, 'no-cache, must-revalidate', {
          Link: '</.well-known/ai-catalog.json>; rel="ai-catalog"',
        })
      ) {
        return;
      }
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.setHeader('Link', '</.well-known/ai-catalog.json>; rel="ai-catalog"');
      res.sendFile(indexHtmlPath);
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Cozyland Studio listening on http://0.0.0.0:${PORT}`);
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('[Cozyland UnhandledRejection]', reason instanceof Error ? reason.message : String(reason));
});

startServer().catch((err) => {
  console.error('Failed to start Cozyland server:', err);
  process.exit(1);
});
