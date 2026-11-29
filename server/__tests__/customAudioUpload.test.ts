import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { getGeminiClient, getGeminiTtsClient } from '../ai.ts';
import {
  attachAudioLabAssetToEpisode,
  attachCustomAudioToEpisode,
  uploadAudioLabAssetWithoutAi,
} from '../customAudio.ts';
import { buildWavFile, createNewEpisodeShell } from '../podcastPipeline.ts';
import {
  deleteEpisode,
  getAudioLabFilePath,
  getEpisode,
  getEpisodeAudioFile,
  getUserStorageStats,
  saveEpisode,
} from '../storage.ts';
import { getUserUsageSummary } from '../usageLimits.ts';
import { DEFAULT_HOST_VOICE_CONFIG } from '../../src/lib/voiceDefaults.ts';

function makeDummyMp3Buffer(payloadSize = 512): Buffer {
  // Valid ID3v2 header followed by deterministic audio payload bytes
  const header = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20]);
  const body = Buffer.alloc(payloadSize, 0xab);
  return Buffer.concat([header, body]);
}

function makeDummyOggBuffer(payloadSize = 256): Buffer {
  const header = Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00', 'binary');
  const body = Buffer.alloc(payloadSize, 0x5c);
  return Buffer.concat([header, body]);
}

function makeTestEpisode(uid: string) {
  return createNewEpisodeShell({
    ownerUid: uid,
    topicInput: 'Acoustic guitar resonance and spruce soundboards',
    plan: {
      title: 'Spruce Soundboards',
      subtitle: 'Custom audio attachment test episode',
      topicOverview: 'Testing direct user audio attachment without Gemini synthesis.',
      audienceLevel: 'General',
      language: 'English',
      style: 'Conversational',
      duration: 'short',
      introduction: 'Intro',
      chapters: [
        { id: 'ch-1', title: 'Opening', summary: 'Warm greeting', startTimeSec: 0, endTimeSec: 0 },
        { id: 'ch-2', title: 'Resonance', summary: 'Wood grain physics', startTimeSec: 0, endTimeSec: 0 },
      ],
      keyFacts: ['Spruce has a high stiffness-to-weight ratio.'],
      practicalExamples: ['Steel-string acoustic guitar top'],
      interestingQuestions: ['Why does bracing change tone?'],
      sourceNotes: [],
      groundingUrls: [],
    },
    dialogue: [
      {
        id: 't-1',
        index: 0,
        speaker: 'Riya',
        text: 'Hey Arjun, ready to explore guitar soundboards?',
        chapterId: 'ch-1',
        emotionCue: 'warm',
        startTimeSec: 0,
        endTimeSec: 0,
        durationSec: 0,
        audioStatus: 'pending',
      },
      {
        id: 't-2',
        index: 1,
        speaker: 'Arjun',
        text: 'Always! Especially how spruce braces vibrate across frequencies.',
        chapterId: 'ch-2',
        emotionCue: 'curious',
        startTimeSec: 0,
        endTimeSec: 0,
        durationSec: 0,
        audioStatus: 'pending',
      },
    ],
    conclusion: 'Closing summary.',
    qcReport: {
      passed: true,
      factualConsistencyNote: 'OK',
      languageNaturalnessNote: 'OK',
      speakerBalanceOk: true,
      conclusionComplete: true,
      adjustmentsApplied: [],
    },
    coverSpec: {
      palette: ['#6D28D9', '#BE185D', '#22D3EE'],
      motif: 'waves',
      badgeLabel: 'Conversational',
      subtitleLine: 'Custom audio test',
      visualStyle: 'vibrant',
    },
    voiceConfig: DEFAULT_HOST_VOICE_CONFIG,
  });
}

test('custom audio upload, preview, and episode attachment run with ZERO Gemini API calls and zero AI quota usage', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const uidA = `test-custom-audio-a-${Date.now()}`;
  const uidB = `test-custom-audio-b-${Date.now()}`;
  const dataRoot = process.env.COZYLAND_DATA_DIR
    ? path.resolve(process.env.COZYLAND_DATA_DIR)
    : path.resolve(process.cwd(), '.cozyland-data');

  process.env.GEMINI_API_KEY = 'test-dummy-gemini-key';
  const textClient = getGeminiClient() as unknown as {
    models: { generateContent: (...args: unknown[]) => Promise<unknown> };
  };
  const ttsClient = getGeminiTtsClient() as unknown as {
    models: { generateContent: (...args: unknown[]) => Promise<unknown> };
  };
  const origTextGen = textClient.models.generateContent.bind(textClient.models);
  const origTtsGen = ttsClient.models.generateContent.bind(ttsClient.models);

  let geminiCallCount = 0;
  textClient.models.generateContent = async () => {
    geminiCallCount++;
    throw Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 });
  };
  ttsClient.models.generateContent = async () => {
    geminiCallCount++;
    throw Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 });
  };

  try {
    // Save initial script-only episode for user A
    const episode = await saveEpisode(uidA, makeTestEpisode(uidA));
    const usageBefore = await getUserUsageSummary(uidA);

    // 1. Direct MP3 upload & attachment to episode without any Gemini calls
    const originalMp3 = makeDummyMp3Buffer(1024);
    const updatedEp = await attachCustomAudioToEpisode(uidA, {
      episodeId: episode.id,
      buffer: originalMp3,
      originalName: 'studio-recording.mp3',
      mimeType: 'audio/mpeg',
      durationSec: 42.5,
    });

    assert.equal(geminiCallCount, 0, 'Attaching episode audio must make zero Gemini calls');
    assert.equal(updatedEp.audioProvider, 'user-upload');
    assert.equal(updatedEp.audioUrl, `/api/audio/${episode.id}`);
    assert.equal(updatedEp.totalDurationSec, 42.5);
    assert.ok(updatedEp.dialogue[0].endTimeSec > 0);
    assert.ok(updatedEp.dialogue[1].endTimeSec > updatedEp.dialogue[0].endTimeSec);

    // Verify exact original bytes & MIME type preserved on disk
    const resolvedMp3 = await getEpisodeAudioFile(uidA, episode.id);
    assert.ok(resolvedMp3);
    assert.equal(resolvedMp3.mimeType, 'audio/mpeg');
    assert.equal(resolvedMp3.ext, 'mp3');
    const savedMp3Bytes = await fs.readFile(resolvedMp3.filePath);
    assert.equal(Buffer.compare(savedMp3Bytes, originalMp3), 0);

    // Verify daily AI usage counters were NOT incremented
    const usageAfter = await getUserUsageSummary(uidA);
    assert.equal(usageAfter.podcast.used, usageBefore.podcast.used);
    assert.equal(usageAfter.audio.used, usageBefore.audio.used);

    // Verify storage stats count the non-WAV custom episode audio
    const stats = await getUserStorageStats(uidA);
    assert.equal(stats.episodeAudioCount, 1);

    // 2. Upload to Audio Voice Lab without Gemini -> attach original to episode
    const originalOgg = makeDummyOggBuffer(640);
    const labItem = await uploadAudioLabAssetWithoutAi(uidA, {
      buffer: originalOgg,
      originalName: 'vocal-take.ogg',
      mimeType: 'audio/ogg',
      sizeBytes: originalOgg.byteLength,
      durationSec: 18.2,
    });
    assert.equal(geminiCallCount, 0, 'Audio Voice Lab upload must make zero Gemini calls');
    assert.equal(labItem.detectedLanguage, 'Not analyzed');
    assert.equal(labItem.mimeType, 'audio/ogg');

    const labFile = await getAudioLabFilePath(uidA, labItem.id, 'original');
    assert.ok(labFile);
    assert.equal(labFile.mimeType, 'audio/ogg');
    assert.equal(Buffer.compare(await fs.readFile(labFile.filePath), originalOgg), 0);

    const attachedFromLab = await attachAudioLabAssetToEpisode(uidA, {
      episodeId: episode.id,
      assetId: labItem.id,
      durationSec: 18.2,
    });
    assert.equal(geminiCallCount, 0, 'Attaching Lab audio to episode must make zero Gemini calls');
    assert.equal(attachedFromLab.audioProvider, 'user-upload');

    const resolvedOgg = await getEpisodeAudioFile(uidA, episode.id);
    assert.ok(resolvedOgg);
    assert.equal(resolvedOgg.mimeType, 'audio/ogg');
    assert.equal(resolvedOgg.ext, 'ogg');
    assert.equal(Buffer.compare(await fs.readFile(resolvedOgg.filePath), originalOgg), 0);

    // 3. Security: User B cannot access or attach to User A's episode or Lab item
    assert.equal(await getEpisode(uidB, episode.id), null);
    assert.equal(await getEpisodeAudioFile(uidB, episode.id), null);
    await assert.rejects(
      () =>
        attachCustomAudioToEpisode(uidB, {
          episodeId: episode.id,
          buffer: buildWavFile(Buffer.alloc(200, 1), 24000, 1, 16),
          originalName: 'hijack.wav',
          mimeType: 'audio/wav',
          durationSec: 1,
        }),
      (err: { code?: string; statusCode?: number }) =>
        err.code === 'EPISODE_NOT_FOUND' && err.statusCode === 404
    );

    // 4. Security: Spoofed HTML/text file claiming audio/mpeg is rejected
    await assert.rejects(
      () =>
        attachCustomAudioToEpisode(uidA, {
          episodeId: episode.id,
          buffer: Buffer.from('<script>alert("xss")</script>not-audio', 'utf8'),
          originalName: 'evil.mp3',
          mimeType: 'audio/mpeg',
          durationSec: 5,
        }),
      (err: { code?: string; statusCode?: number }) =>
        err.code === 'INVALID_AUDIO_FILE' && err.statusCode === 400
    );

    // 5. Deleting episode removes custom audio and sidecar cleanly
    const deleted = await deleteEpisode(uidA, episode.id);
    assert.equal(deleted, true);
    assert.equal(await getEpisodeAudioFile(uidA, episode.id), null);
    assert.equal((await getUserStorageStats(uidA)).episodeAudioCount, 0);
  } finally {
    textClient.models.generateContent = origTextGen;
    ttsClient.models.generateContent = origTtsGen;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    await fs.rm(path.join(dataRoot, 'users', uidA), { recursive: true, force: true });
    await fs.rm(path.join(dataRoot, 'users', uidB), { recursive: true, force: true });
  }
});
