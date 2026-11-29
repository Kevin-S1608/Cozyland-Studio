import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { getGeminiTtsClient, resetTtsQueueState } from '../ai.ts';
import {
  buildWavFile,
  createNewEpisodeShell,
  prepareTurnTextForTts,
  runStageD,
  synthesizeBatchWithTimings,
  synthesizeSingleTurnSpeech,
} from '../podcastPipeline.ts';
import type { DialogueTurn, HostVoiceConfig } from '../../src/types/podcast.ts';

const TEST_VOICE_CONFIG: { Riya: HostVoiceConfig; Arjun: HostVoiceConfig } = {
  Riya: {
    voiceName: 'Kore',
    speed: 1.0,
    expressiveness: 'Expressive',
    energy: 'Warm',
    deliveryStyle: 'Conversational',
    pauseStyle: 'Natural',
  },
  Arjun: {
    voiceName: 'Charon',
    speed: 1.0,
    expressiveness: 'Expressive',
    energy: 'Relaxed',
    deliveryStyle: 'Conversational',
    pauseStyle: 'Natural',
  },
};

interface CapturedTtsRequest {
  model: string;
  contents: Array<{
    role: string;
    parts: Array<{
      text: string;
      speechMetadata?: { speaker?: string; style?: string };
    }>;
  }>;
  config: {
    responseModalities?: string[];
    speechConfig?: {
      voiceConfig?: { prebuiltVoiceConfig?: { voiceName: string } };
      multiSpeakerVoiceConfig?: {
        speakerVoiceConfigs?: Array<{
          speaker: string;
          voiceConfig: { prebuiltVoiceConfig: { voiceName: string } };
        }>;
      };
    };
  };
}

test('prepareTurnTextForTts strips leading speaker prefixes while preserving dialogue text', () => {
  assert.equal(
    prepareTurnTextForTts('Riya: Welcome to the acoustic deep dive.'),
    'Welcome to the acoustic deep dive.'
  );
  assert.equal(
    prepareTurnTextForTts('  **Arjun:**   That harmonic shimmer sounds incredible!'),
    'That harmonic shimmer sounds incredible!'
  );
  assert.equal(
    prepareTurnTextForTts('[Riya]: Arjun: Exactly, let us break down why.'),
    'Exactly, let us break down why.'
  );
  assert.equal(
    prepareTurnTextForTts('Notice how the sustain rings out cleanly.'),
    'Notice how the sustain rings out cleanly.'
  );
});

test('multi-speaker and single-turn TTS payloads never send "Riya:" or "Arjun:" in spoken text while preserving speaker metadata, voices, order, and saved transcript labels', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevPacing = process.env.COZYLAND_TTS_PACING_MS;
  const testUid = `test-tts-labels-${Date.now()}`;
  const dataRoot = process.env.COZYLAND_DATA_DIR
    ? path.resolve(process.env.COZYLAND_DATA_DIR)
    : path.resolve(process.cwd(), '.cozyland-data');

  process.env.GEMINI_API_KEY = 'test-dummy-gemini-key';
  process.env.COZYLAND_TTS_PACING_MS = '0';
  resetTtsQueueState();

  const ttsClient = getGeminiTtsClient() as unknown as {
    models: {
      generateContent: (req: CapturedTtsRequest) => Promise<unknown>;
    };
  };
  const origGenerateContent = ttsClient.models.generateContent.bind(ttsClient.models);
  const capturedRequests: CapturedTtsRequest[] = [];
  const fakeWavBase64 = buildWavFile(Buffer.alloc(24000, 7), 24000, 1, 16).toString('base64');

  ttsClient.models.generateContent = async (req: CapturedTtsRequest) => {
    capturedRequests.push(req);
    return {
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [{ inlineData: { mimeType: 'audio/wav', data: fakeWavBase64 } }],
          },
        },
      ],
    };
  };

  try {
    const turns: DialogueTurn[] = [
      {
        id: 'turn-1',
        index: 0,
        speaker: 'Riya',
        chapterId: 'ch-1',
        emotionCue: 'warm',
        text: 'Riya: Notice how a grand piano soundboard radiates warm low frequencies.',
        startTimeSec: 0,
        endTimeSec: 0,
        durationSec: 0,
        audioStatus: 'pending',
      },
      {
        id: 'turn-2',
        index: 1,
        speaker: 'Arjun',
        chapterId: 'ch-1',
        emotionCue: 'curious',
        text: 'Arjun: And the spruce wood grain actually shapes that decay curve!',
        startTimeSec: 0,
        endTimeSec: 0,
        durationSec: 0,
        audioStatus: 'pending',
      },
    ];

    // 1. Multi-speaker batch payload check
    const batchRes = await synthesizeBatchWithTimings(turns, 'English', TEST_VOICE_CONFIG);
    assert.equal(batchRes.mode, 'multi-speaker');
    assert.equal(capturedRequests.length, 1);

    const msReq = capturedRequests[0];
    const msParts = msReq.contents[0].parts;
    assert.equal(msParts.length, 2);

    assert.equal(msParts[0].text, 'Notice how a grand piano soundboard radiates warm low frequencies.');
    assert.equal(msParts[0].speechMetadata?.speaker, 'Riya');
    assert.equal(msParts[1].text, 'And the spruce wood grain actually shapes that decay curve!');
    assert.equal(msParts[1].speechMetadata?.speaker, 'Arjun');

    for (const part of msParts) {
      assert.equal(/\b(?:Riya|Arjun)\s*:/i.test(part.text), false);
      assert.equal(/\b(?:Riya|Arjun)\s*:/i.test(part.speechMetadata?.style || ''), false);
    }

    assert.deepEqual(msReq.config.speechConfig?.multiSpeakerVoiceConfig?.speakerVoiceConfigs, [
      { speaker: 'Riya', voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
      { speaker: 'Arjun', voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Charon' } } },
    ]);

    // 2. Single-turn fallback payload check
    capturedRequests.length = 0;
    await synthesizeSingleTurnSpeech(turns[1], 'English', TEST_VOICE_CONFIG.Arjun);
    assert.equal(capturedRequests.length, 1);
    const singleReq = capturedRequests[0];
    const singlePart = singleReq.contents[0].parts[0];
    assert.equal(singlePart.text, 'And the spruce wood grain actually shapes that decay curve!');
    assert.equal(/\b(?:Riya|Arjun)\s*:/i.test(singlePart.text), false);
    assert.equal(singleReq.config.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName, 'Charon');

    // 3. Full Stage D preserves saved transcript speaker labels and computes timings
    capturedRequests.length = 0;
    const episodeShell = createNewEpisodeShell({
      ownerUid: testUid,
      topicInput: 'Piano acoustics',
      plan: {
        title: 'Piano Acoustics',
        subtitle: 'Soundboard resonance',
        topicOverview: 'How piano soundboards project tone.',
        audienceLevel: 'General',
        language: 'English',
        style: 'Conversational',
        duration: 'short',
        introduction: 'Opening',
        chapters: [{ id: 'ch-1', title: 'Soundboards', summary: 'Resonance', startTimeSec: 0, endTimeSec: 0 }],
        keyFacts: ['Spruce tops vibrate efficiently.'],
        practicalExamples: ['Concert grand bass register'],
        interestingQuestions: ['Why does spruce work so well?'],
        sourceNotes: [],
        groundingUrls: [],
      },
      dialogue: turns,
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
        palette: ['#112233', '#445566', '#778899'],
        motif: 'waves',
        badgeLabel: 'Conversational',
        subtitleLine: 'Soundboard resonance',
        visualStyle: 'vibrant',
      },
      voiceConfig: TEST_VOICE_CONFIG,
    });

    const completed = await runStageD(testUid, { episode: episodeShell });
    assert.equal(completed.audioProvider, 'gemini-tts');
    assert.ok(completed.totalDurationSec > 0);
    assert.equal(completed.dialogue[0].speaker, 'Riya');
    assert.equal(completed.dialogue[1].speaker, 'Arjun');
    assert.ok(completed.dialogue[0].endTimeSec > completed.dialogue[0].startTimeSec);
    assert.ok(completed.dialogue[1].endTimeSec > completed.dialogue[1].startTimeSec);
    assert.equal(/\b(?:Riya|Arjun)\s*:/i.test(capturedRequests[0].contents[0].parts[0].text), false);
    assert.equal(/\b(?:Riya|Arjun)\s*:/i.test(capturedRequests[0].contents[0].parts[1].text), false);
  } finally {
    ttsClient.models.generateContent = origGenerateContent;
    resetTtsQueueState();
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    if (prevPacing === undefined) delete process.env.COZYLAND_TTS_PACING_MS;
    else process.env.COZYLAND_TTS_PACING_MS = prevPacing;
    await fs.rm(path.join(dataRoot, 'users', testUid), { recursive: true, force: true });
  }
});
