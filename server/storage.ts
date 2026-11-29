import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AudioLabAnalysisResult, Episode, VoiceProfile } from '../src/types/podcast.ts';
import { ALLOWED_AUDIO_EXTENSIONS, resolveSafeAudioFormat } from './security.ts';

const DATA_ROOT = process.env.COZYLAND_DATA_DIR
  ? path.resolve(process.env.COZYLAND_DATA_DIR)
  : path.resolve(process.cwd(), '.cozyland-data');
const LEGACY_EPISODES_DIR = path.join(DATA_ROOT, 'episodes');
const LEGACY_AUDIO_DIR = path.join(DATA_ROOT, 'audio');
const LEGACY_PROFILES_FILE = path.join(DATA_ROOT, 'voice-profiles.json');
const USERS_ROOT = path.join(DATA_ROOT, 'users');

export const MAX_USER_STORAGE_BYTES = 200 * 1024 * 1024; // 200 MB free-tier per-user audio cap

export type StoragePersistenceMode = 'persistent-dir' | 'ephemeral-local';

export interface UserStorageStats {
  episodeAudioCount: number;
  audioLabCount: number;
  totalBytes: number;
  quotaBytes: number;
  persistenceMode: StoragePersistenceMode;
}

export function getStoragePersistenceMode(): StoragePersistenceMode {
  return process.env.COZYLAND_DATA_DIR?.trim() ? 'persistent-dir' : 'ephemeral-local';
}

function safeId(id: string): string {
  if (typeof id !== 'string' || /[\\/]|\.\./.test(id)) {
    throw Object.assign(new Error('Forbidden path traversal attempt.'), { statusCode: 403, code: 'FORBIDDEN_PATH' });
  }
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned || cleaned.length > 128) {
    throw Object.assign(new Error('Invalid resource identifier.'), { statusCode: 400, code: 'INVALID_ID' });
  }
  return cleaned;
}

function confinePath(baseDir: string, fileName: string): string {
  const resolved = path.resolve(baseDir, fileName);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw Object.assign(new Error('Forbidden path traversal attempt.'), { statusCode: 403, code: 'FORBIDDEN_PATH' });
  }
  return resolved;
}

function getUserPaths(uid: string) {
  const safeUid = safeId(uid);
  const userRoot = confinePath(USERS_ROOT, safeUid);
  return {
    safeUid,
    userRoot,
    episodesDir: path.join(userRoot, 'episodes'),
    audioDir: path.join(userRoot, 'audio'),
    audioLabDir: path.join(userRoot, 'audio-lab'),
    profilesFile: path.join(userRoot, 'voice-profiles.json'),
    migrationMarker: path.join(userRoot, '.legacy-migrated.json'),
  };
}

async function ensureUserDirs(uid: string) {
  const paths = getUserPaths(uid);
  await fs.mkdir(paths.episodesDir, { recursive: true });
  await fs.mkdir(paths.audioDir, { recursive: true });
  await fs.mkdir(paths.audioLabDir, { recursive: true });
  return paths;
}

export async function getUserUsageFilePath(uid: string): Promise<string> {
  const { userRoot } = await ensureUserDirs(uid);
  return confinePath(userRoot, 'usage.json');
}

async function dirSizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isFile()) {
        const st = await fs.stat(fullPath);
        total += st.size;
      } else if (entry.isDirectory()) {
        total += await dirSizeBytes(fullPath);
      }
    }
  } catch {
    // Directory missing or inaccessible
  }
  return total;
}

export async function getUserStorageStats(uid: string): Promise<UserStorageStats> {
  const { userRoot, audioDir, audioLabDir } = await ensureUserDirs(uid);
  const [totalBytes, audioFiles, labFiles] = await Promise.all([
    dirSizeBytes(userRoot),
    fs.readdir(audioDir).catch(() => [] as string[]),
    fs.readdir(audioLabDir).catch(() => [] as string[]),
  ]);
  const episodeAudioIds = new Set<string>();
  for (const f of audioFiles) {
    const match = f.match(/^([^.]+)\.(wav|mp3|m4a|flac|webm|ogg)$/i);
    if (match) episodeAudioIds.add(match[1]);
  }
  const episodeAudioCount = episodeAudioIds.size;
  const audioLabCount = labFiles.filter((f) => f.endsWith('.meta.json')).length;
  return {
    episodeAudioCount,
    audioLabCount,
    totalBytes,
    quotaBytes: MAX_USER_STORAGE_BYTES,
    persistenceMode: getStoragePersistenceMode(),
  };
}

async function assertUserStorageQuota(
  uid: string,
  incomingBytes: number,
  replacingFilePath?: string
): Promise<void> {
  const { userRoot } = await ensureUserDirs(uid);
  const currentTotal = await dirSizeBytes(userRoot);
  let existingFileBytes = 0;
  if (replacingFilePath) {
    try {
      const st = await fs.stat(replacingFilePath);
      if (st.isFile()) existingFileBytes = st.size;
    } catch {
      // File doesn't exist yet
    }
  }
  const projected = Math.max(0, currentTotal - existingFileBytes) + incomingBytes;
  if (projected > MAX_USER_STORAGE_BYTES) {
    const quotaMb = Math.round(MAX_USER_STORAGE_BYTES / (1024 * 1024));
    throw Object.assign(
      new Error(
        `Free-tier user audio storage limit (${quotaMb} MB) reached. Delete unused episodes or Audio Voice Lab items in Library or Voice Studio to free space.`
      ),
      { statusCode: 413, code: 'STORAGE_QUOTA_EXCEEDED' }
    );
  }
}

export async function saveEpisode(uid: string, episode: Episode): Promise<Episode> {
  const { safeUid, episodesDir } = await ensureUserDirs(uid);
  const id = safeId(episode.id);
  const filePath = confinePath(episodesDir, `${id}.json`);
  const updated: Episode = {
    ...episode,
    id,
    ownerUid: safeUid,
    updatedAt: new Date().toISOString(),
  };
  if (updated.audioProvider === 'none') {
    delete updated.audioUrl;
  }
  await fs.writeFile(filePath, JSON.stringify(updated, null, 2), 'utf8');
  return updated;
}

export async function getEpisode(uid: string, id: string): Promise<Episode | null> {
  const { safeUid, episodesDir } = await ensureUserDirs(uid);
  const cleanId = safeId(id);
  const filePath = confinePath(episodesDir, `${cleanId}.json`);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Episode;
    if (parsed.ownerUid && parsed.ownerUid !== safeUid) return null;
    return { ...parsed, ownerUid: safeUid };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function listEpisodes(uid: string): Promise<Episode[]> {
  const { safeUid, episodesDir } = await ensureUserDirs(uid);
  const files = await fs.readdir(episodesDir);
  const episodes: Episode[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const raw = await fs.readFile(confinePath(episodesDir, file), 'utf8');
      const parsed = JSON.parse(raw) as Episode;
      if (!parsed.ownerUid || parsed.ownerUid === safeUid) {
        episodes.push({ ...parsed, ownerUid: safeUid });
      }
    } catch {
      // Ignore corrupted single file without breaking user's library
    }
  }
  episodes.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return episodes;
}

async function removeOtherEpisodeAudioFiles(
  audioDir: string,
  cleanId: string,
  keepFileName?: string
): Promise<void> {
  const candidates = [
    `${cleanId}.audio.json`,
    ...Array.from(ALLOWED_AUDIO_EXTENSIONS).map((ext) => `${cleanId}.${ext}`),
  ];
  for (const name of candidates) {
    if (keepFileName && name === keepFileName) continue;
    try {
      await fs.unlink(confinePath(audioDir, name));
    } catch {
      // Ignore missing files
    }
  }
}

export async function deleteEpisode(uid: string, id: string): Promise<boolean> {
  const { episodesDir, audioDir } = await ensureUserDirs(uid);
  const cleanId = safeId(id);
  const filePath = confinePath(episodesDir, `${cleanId}.json`);
  let removed = false;
  try {
    await fs.unlink(filePath);
    removed = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await removeOtherEpisodeAudioFiles(audioDir, cleanId);
  return removed;
}

export async function saveEpisodeAudio(uid: string, episodeId: string, wavBuffer: Buffer): Promise<string> {
  if (!wavBuffer || wavBuffer.byteLength <= 44 || wavBuffer.subarray(0, 4).toString('ascii') !== 'RIFF') {
    throw Object.assign(new Error('Refusing to store empty or invalid WAV audio data.'), {
      statusCode: 500,
      code: 'INVALID_WAV_AUDIO',
    });
  }
  const { audioDir } = await ensureUserDirs(uid);
  const cleanId = safeId(episodeId);
  const audioPath = confinePath(audioDir, `${cleanId}.wav`);
  await assertUserStorageQuota(uid, wavBuffer.byteLength, audioPath);
  await fs.writeFile(audioPath, wavBuffer);
  await removeOtherEpisodeAudioFiles(audioDir, cleanId, `${cleanId}.wav`);
  return `/api/audio/${cleanId}`;
}

export async function saveEpisodeCustomAudio(
  uid: string,
  episodeId: string,
  audioBuffer: Buffer,
  options: { ext?: string; mimeType?: string; originalName?: string }
): Promise<{ audioUrl: string; ext: string; mimeType: string }> {
  if (!audioBuffer || audioBuffer.byteLength < 16) {
    throw Object.assign(new Error('Refusing to store empty or invalid custom audio data.'), {
      statusCode: 400,
      code: 'INVALID_AUDIO_FILE',
    });
  }
  const { audioDir } = await ensureUserDirs(uid);
  const cleanId = safeId(episodeId);
  const { ext, mimeType } = resolveSafeAudioFormat(
    options.ext || options.originalName,
    options.mimeType
  );
  const fileName = `${cleanId}.${ext}`;
  const audioPath = confinePath(audioDir, fileName);
  const metaPath = confinePath(audioDir, `${cleanId}.audio.json`);

  await assertUserStorageQuota(uid, audioBuffer.byteLength, audioPath);
  await fs.writeFile(audioPath, audioBuffer);
  await fs.writeFile(
    metaPath,
    JSON.stringify(
      {
        ext,
        mimeType,
        originalName: (options.originalName || fileName).slice(0, 180),
        byteLength: audioBuffer.byteLength,
        source: 'user-upload',
        updatedAt: new Date().toISOString(),
      },
      null,
      2
    ),
    'utf8'
  );
  // Remove any stale audio files with a different extension (keep current file and audio.json)
  for (const candidateExt of ALLOWED_AUDIO_EXTENSIONS) {
    if (candidateExt === ext) continue;
    try {
      await fs.unlink(confinePath(audioDir, `${cleanId}.${candidateExt}`));
    } catch {
      // Ignore missing
    }
  }

  return {
    audioUrl: `/api/audio/${cleanId}`,
    ext,
    mimeType,
  };
}

export async function getEpisodeAudioFile(
  uid: string,
  episodeId: string
): Promise<{ filePath: string; mimeType: string; ext: string } | null> {
  const { audioDir } = await ensureUserDirs(uid);
  const cleanId = safeId(episodeId);

  // Check custom audio metadata sidecar first
  const metaPath = confinePath(audioDir, `${cleanId}.audio.json`);
  try {
    const rawMeta = await fs.readFile(metaPath, 'utf8');
    const parsed = JSON.parse(rawMeta) as { ext?: string; mimeType?: string };
    const resolved = resolveSafeAudioFormat(parsed.ext, parsed.mimeType);
    const customPath = confinePath(audioDir, `${cleanId}.${resolved.ext}`);
    const st = await fs.stat(customPath);
    if (st.isFile() && st.size >= 16) {
      return { filePath: customPath, mimeType: resolved.mimeType, ext: resolved.ext };
    }
  } catch {
    // No sidecar or missing file; fall back to probing audio files directly
  }

  // Default WAV check (Gemini TTS master & legacy episodes)
  const wavPath = confinePath(audioDir, `${cleanId}.wav`);
  try {
    const st = await fs.stat(wavPath);
    if (st.isFile() && st.size > 44) {
      return { filePath: wavPath, mimeType: 'audio/wav', ext: 'wav' };
    }
  } catch {
    // Check other supported formats if present
  }

  for (const ext of ALLOWED_AUDIO_EXTENSIONS) {
    if (ext === 'wav') continue;
    const candidatePath = confinePath(audioDir, `${cleanId}.${ext}`);
    try {
      const st = await fs.stat(candidatePath);
      if (st.isFile() && st.size >= 16) {
        const resolved = resolveSafeAudioFormat(ext);
        return { filePath: candidatePath, mimeType: resolved.mimeType, ext: resolved.ext };
      }
    } catch {
      // Continue
    }
  }

  return null;
}

export async function getEpisodeAudioPath(uid: string, episodeId: string): Promise<string | null> {
  const found = await getEpisodeAudioFile(uid, episodeId);
  return found ? found.filePath : null;
}

const DEFAULT_PROFILES_TEMPLATE: Array<Omit<VoiceProfile, 'ownerUid'>> = [
  {
    id: 'preset-studio-warm',
    name: 'Warm & Bright Host (Riya Default)',
    assignedHost: 'Riya',
    config: {
      voiceName: 'Kore',
      speed: 1.0,
      expressiveness: 'Expressive',
      energy: 'Warm',
      deliveryStyle: 'Conversational',
      pauseStyle: 'Natural',
    },
    isCustomCalibrated: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preset-chill-baritone',
    name: 'Chill Deep Co-Host (Arjun Default)',
    assignedHost: 'Arjun',
    config: {
      voiceName: 'Charon',
      speed: 1.0,
      expressiveness: 'Expressive',
      energy: 'Relaxed',
      deliveryStyle: 'Conversational',
      pauseStyle: 'Natural',
    },
    isCustomCalibrated: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'preset-curious-spark',
    name: 'Curious Spark (Arjun Upbeat)',
    assignedHost: 'Arjun',
    config: {
      voiceName: 'Puck',
      speed: 1.02,
      expressiveness: 'Expressive',
      energy: 'Upbeat',
      deliveryStyle: 'Conversational',
      pauseStyle: 'Natural',
    },
    isCustomCalibrated: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

function defaultProfilesForUser(uid: string): VoiceProfile[] {
  return DEFAULT_PROFILES_TEMPLATE.map((p) => ({ ...p, ownerUid: uid }));
}

export async function listVoiceProfiles(uid: string): Promise<VoiceProfile[]> {
  const { safeUid, profilesFile } = await ensureUserDirs(uid);
  try {
    const raw = await fs.readFile(profilesFile, 'utf8');
    const parsed = JSON.parse(raw) as VoiceProfile[];
    return Array.isArray(parsed) && parsed.length > 0
      ? parsed.map((p) => ({ ...p, ownerUid: safeUid }))
      : defaultProfilesForUser(safeUid);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      const defaults = defaultProfilesForUser(safeUid);
      await fs.writeFile(profilesFile, JSON.stringify(defaults, null, 2), 'utf8');
      return defaults;
    }
    return defaultProfilesForUser(safeUid);
  }
}

export async function saveVoiceProfile(
  uid: string,
  profile: Omit<VoiceProfile, 'id' | 'createdAt' | 'ownerUid'> & { id?: string }
): Promise<VoiceProfile> {
  const { safeUid, profilesFile } = await ensureUserDirs(uid);
  const profiles = await listVoiceProfiles(safeUid);
  const id = profile.id ? safeId(profile.id) : `vp-${crypto.randomUUID().slice(0, 8)}`;
  const existingIdx = profiles.findIndex((p) => p.id === id);
  const now = new Date().toISOString();
  const nextProfile: VoiceProfile = {
    ...profile,
    id,
    ownerUid: safeUid,
    createdAt: existingIdx >= 0 ? profiles[existingIdx].createdAt : now,
    updatedAt: now,
  };
  if (existingIdx >= 0) {
    profiles[existingIdx] = nextProfile;
  } else {
    profiles.unshift(nextProfile);
  }
  await fs.writeFile(profilesFile, JSON.stringify(profiles, null, 2), 'utf8');
  return nextProfile;
}

export async function deleteVoiceProfile(uid: string, id: string): Promise<boolean> {
  const { safeUid, profilesFile } = await ensureUserDirs(uid);
  const cleanId = safeId(id);
  const profiles = await listVoiceProfiles(safeUid);
  const filtered = profiles.filter((p) => p.id !== cleanId);
  if (filtered.length === profiles.length) return false;
  await fs.writeFile(profilesFile, JSON.stringify(filtered, null, 2), 'utf8');
  return true;
}

// Per-user Audio Voice Lab storage (preserves original uploaded audio until explicit delete)
export async function saveAudioLabOriginal(
  uid: string,
  assetId: string,
  buffer: Buffer,
  ext: string,
  meta: AudioLabAnalysisResult
): Promise<void> {
  const { audioLabDir } = await ensureUserDirs(uid);
  const cleanId = safeId(assetId);
  const cleanExt = ext.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'wav';
  const audioFile = confinePath(audioLabDir, `${cleanId}.orig.${cleanExt}`);
  const metaFile = confinePath(audioLabDir, `${cleanId}.meta.json`);
  await assertUserStorageQuota(uid, buffer.byteLength, audioFile);
  await fs.writeFile(audioFile, buffer);
  await fs.writeFile(
    metaFile,
    JSON.stringify({ ...meta, originalExt: cleanExt }, null, 2),
    'utf8'
  );
}

export async function saveAudioLabGenerated(
  uid: string,
  assetId: string,
  wavBuffer: Buffer,
  patch?: Partial<AudioLabAnalysisResult>
): Promise<string> {
  const { audioLabDir } = await ensureUserDirs(uid);
  const cleanId = safeId(assetId);
  const genFile = confinePath(audioLabDir, `${cleanId}.gen.wav`);
  await assertUserStorageQuota(uid, wavBuffer.byteLength, genFile);
  await fs.writeFile(genFile, wavBuffer);

  const metaFile = confinePath(audioLabDir, `${cleanId}.meta.json`);
  try {
    const raw = await fs.readFile(metaFile, 'utf8');
    const parsed = JSON.parse(raw) as AudioLabAnalysisResult & { originalExt?: string };
    const next = {
      ...parsed,
      ...patch,
      generatedAudioUrl: `/api/voice/lab/audio/${cleanId}?variant=generated`,
    };
    await fs.writeFile(metaFile, JSON.stringify(next, null, 2), 'utf8');
  } catch {
    // Allow generated standalone output if no meta doc
  }
  return `/api/voice/lab/audio/${cleanId}?variant=generated`;
}

export async function updateAudioLabMeta(
  uid: string,
  assetId: string,
  patch: Partial<AudioLabAnalysisResult>
): Promise<(AudioLabAnalysisResult & { originalExt?: string }) | null> {
  const { audioLabDir } = await ensureUserDirs(uid);
  const cleanId = safeId(assetId);
  const metaFile = confinePath(audioLabDir, `${cleanId}.meta.json`);
  try {
    const raw = await fs.readFile(metaFile, 'utf8');
    const parsed = JSON.parse(raw) as AudioLabAnalysisResult & { originalExt?: string };
    const next = {
      ...parsed,
      ...patch,
    };
    await fs.writeFile(metaFile, JSON.stringify(next, null, 2), 'utf8');
    return next;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function getAudioLabMeta(
  uid: string,
  assetId: string
): Promise<(AudioLabAnalysisResult & { originalExt?: string }) | null> {
  const { audioLabDir } = await ensureUserDirs(uid);
  const cleanId = safeId(assetId);
  const metaFile = confinePath(audioLabDir, `${cleanId}.meta.json`);
  try {
    const raw = await fs.readFile(metaFile, 'utf8');
    return JSON.parse(raw) as AudioLabAnalysisResult & { originalExt?: string };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function listAudioLabItems(uid: string): Promise<AudioLabAnalysisResult[]> {
  const { audioLabDir } = await ensureUserDirs(uid);
  const files = await fs.readdir(audioLabDir);
  const items: AudioLabAnalysisResult[] = [];
  for (const file of files) {
    if (!file.endsWith('.meta.json')) continue;
    try {
      const raw = await fs.readFile(confinePath(audioLabDir, file), 'utf8');
      items.push(JSON.parse(raw) as AudioLabAnalysisResult);
    } catch {
      // Ignore single malformed item
    }
  }
  items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return items;
}

export async function getAudioLabFilePath(
  uid: string,
  assetId: string,
  variant: 'original' | 'generated'
): Promise<{ filePath: string; mimeType: string } | null> {
  const { audioLabDir } = await ensureUserDirs(uid);
  const cleanId = safeId(assetId);
  if (variant === 'generated') {
    const genFile = confinePath(audioLabDir, `${cleanId}.gen.wav`);
    try {
      await fs.access(genFile);
      return { filePath: genFile, mimeType: 'audio/wav' };
    } catch {
      return null;
    }
  }
  const meta = await getAudioLabMeta(uid, cleanId);
  if (!meta) return null;
  const cleanExt = (meta.originalExt || 'wav').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const origFile = confinePath(audioLabDir, `${cleanId}.orig.${cleanExt}`);
  try {
    await fs.access(origFile);
    return { filePath: origFile, mimeType: meta.mimeType || 'audio/wav' };
  } catch {
    return null;
  }
}

export async function deleteAudioLabAsset(uid: string, assetId: string): Promise<boolean> {
  const { audioLabDir } = await ensureUserDirs(uid);
  const cleanId = safeId(assetId);
  const meta = await getAudioLabMeta(uid, cleanId);
  let removed = false;

  const candidates = [`${cleanId}.meta.json`, `${cleanId}.gen.wav`];
  if (meta?.originalExt) {
    candidates.push(`${cleanId}.orig.${meta.originalExt.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}`);
  }
  for (const f of candidates) {
    try {
      await fs.unlink(confinePath(audioLabDir, f));
      removed = true;
    } catch {
      // Ignore missing
    }
  }
  return removed;
}

/**
 * Safely and idempotently imports any pre-existing legacy `.cozyland-data`
 * episodes and voice profiles into the authenticated user's isolated namespace
 * without deleting or modifying legacy backups.
 */
export async function importLegacyWorkspaceData(uid: string): Promise<{
  importedEpisodes: number;
  importedProfiles: number;
  alreadyImported: boolean;
}> {
  const { safeUid, episodesDir, audioDir, migrationMarker } = await ensureUserDirs(uid);
  try {
    await fs.access(migrationMarker);
    return { importedEpisodes: 0, importedProfiles: 0, alreadyImported: true };
  } catch {
    // Not migrated yet for this user
  }

  let importedEpisodes = 0;
  let importedProfiles = 0;

  try {
    const files = await fs.readdir(LEGACY_EPISODES_DIR);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const legacyId = safeId(file.replace(/\.json$/, ''));
      const targetEp = confinePath(episodesDir, `${legacyId}.json`);
      try {
        await fs.access(targetEp);
        continue; // Already exists
      } catch {
        // Copy safely
      }
      const raw = await fs.readFile(confinePath(LEGACY_EPISODES_DIR, file), 'utf8');
      const parsed = JSON.parse(raw) as Episode;
      const copied: Episode = {
        ...parsed,
        id: legacyId,
        ownerUid: safeUid,
      };
      await fs.writeFile(targetEp, JSON.stringify(copied, null, 2), 'utf8');
      importedEpisodes++;

      try {
        const legacyWav = confinePath(LEGACY_AUDIO_DIR, `${legacyId}.wav`);
        const wavBuf = await fs.readFile(legacyWav);
        await fs.writeFile(confinePath(audioDir, `${legacyId}.wav`), wavBuf);
      } catch {
        // Legacy episode might not have WAV
      }
    }
  } catch {
    // No legacy episodes directory
  }

  try {
    const rawProfs = await fs.readFile(LEGACY_PROFILES_FILE, 'utf8');
    const legacyProfs = JSON.parse(rawProfs) as VoiceProfile[];
    if (Array.isArray(legacyProfs)) {
      const current = await listVoiceProfiles(safeUid);
      const existingIds = new Set(current.map((p) => p.id));
      for (const lp of legacyProfs) {
        if (lp.id && !existingIds.has(lp.id)) {
          await saveVoiceProfile(safeUid, {
            id: lp.id,
            name: lp.name,
            assignedHost: lp.assignedHost,
            config: lp.config,
            isCustomCalibrated: Boolean(lp.isCustomCalibrated),
            calibrationSummary: lp.calibrationSummary,
            consentConfirmed: lp.consentConfirmed,
            sampleDurationSec: lp.sampleDurationSec,
          });
          importedProfiles++;
        }
      }
    }
  } catch {
    // No legacy profiles file
  }

  await fs.writeFile(
    migrationMarker,
    JSON.stringify({ importedAt: new Date().toISOString(), importedEpisodes, importedProfiles }, null, 2),
    'utf8'
  );

  return { importedEpisodes, importedProfiles, alreadyImported: false };
}
