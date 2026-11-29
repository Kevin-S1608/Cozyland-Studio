import assert from 'node:assert/strict';
import test from 'node:test';
import { getGeminiClient, resetTtsQueueState } from '../ai.ts';
import {
  prepareTurnTextForTts,
  runUnifiedStageAB,
  sanitizeDialogueTurns,
  validateConversationalOpening,
} from '../podcastPipeline.ts';
import { DEFAULT_HOST_VOICE_CONFIG } from '../../src/lib/voiceDefaults.ts';
import type { EpisodeChapter } from '../../src/types/podcast.ts';

function buildMockTurns(count: number, topic: string, opener: 'Riya' | 'Arjun' = 'Riya') {
  const other = opener === 'Riya' ? 'Arjun' : 'Riya';
  const turns: Array<{ speaker: 'Riya' | 'Arjun'; chapterId: string; emotionCue: string; text: string }> = [
    {
      speaker: opener,
      chapterId: 'ch-1',
      emotionCue: 'warm',
      text: `Hey ${other}, how is your studio afternoon going? Felt like a slow coffee kind of day today.`,
    },
    {
      speaker: other,
      chapterId: 'ch-1',
      emotionCue: 'cheerful',
      text: `Honestly, couldn't be better! I've been waiting all week to unpack ${topic} with you.`,
    },
    {
      speaker: opener,
      chapterId: 'ch-1',
      emotionCue: 'curious',
      text: `Same here—what is the very first thing that surprises people when they look closely at ${topic}?`,
    },
  ];

  const fillerSentence =
    'When you compare how early acoustic pioneers shaped resonance, harmonic density, and rhythmic tension across live rooms, every tiny design decision changes how listeners emotionally experience the final recording in unexpected ways.';

  for (let i = turns.length; i < count; i++) {
    turns.push({
      speaker: i % 2 === 0 ? opener : other,
      chapterId: i < 6 ? 'ch-1' : i < 9 ? 'ch-2' : 'ch-3',
      emotionCue: 'engaged',
      text: `${fillerSentence} That perspective connects directly to segment ${i + 1} of our exploration on ${topic}.`,
    });
  }
  return turns;
}

test('validateConversationalOpening validates alternating brief openings and detects anomalies', () => {
  const chapters: EpisodeChapter[] = [
    { id: 'ch-1', title: 'Opening & Basics', summary: 'Intro', startTimeSec: 0, endTimeSec: 0 },
    { id: 'ch-2', title: 'Deep Dive', summary: 'Core ideas', startTimeSec: 0, endTimeSec: 0 },
    { id: 'ch-3', title: 'Takeaways', summary: 'Wrap up', startTimeSec: 0, endTimeSec: 0 },
  ];

  const { turns: validTurns } = sanitizeDialogueTurns(
    buildMockTurns(10, 'lo-fi tape saturation', 'Arjun'),
    chapters
  );
  const validAudit = validateConversationalOpening(validTurns);
  assert.equal(validAudit.valid, true);
  assert.equal(validAudit.alternatingStart, true);
  assert.ok(validAudit.openingRatio < 0.25);

  const sameSpeakerTurns = validTurns.map((t, i) => (i === 1 ? { ...t, speaker: validTurns[0].speaker } : t));
  const sameSpeakerAudit = validateConversationalOpening(sameSpeakerTurns);
  assert.equal(sameSpeakerAudit.valid, false);
  assert.equal(sameSpeakerAudit.alternatingStart, false);
});

test('sanitizeDialogueTurns preserves friendly opening while stripping self-names, stage directions, and robotic clichés', () => {
  const chapters: EpisodeChapter[] = [
    { id: 'ch-1', title: 'Intro', summary: 'Intro', startTimeSec: 0, endTimeSec: 0 },
  ];

  const { turns } = sanitizeDialogueTurns(
    [
      {
        speaker: 'Riya',
        chapterId: 'ch-1',
        emotionCue: 'warm',
        text: "Riya: Hi, I'm Riya! [laugh] Hey Arjun, glad we finally carved out time today.",
      },
      {
        speaker: 'Arjun',
        chapterId: 'ch-1',
        emotionCue: 'upbeat',
        text: 'Arjun: Welcome back to another episode! Good to see you, Riya—today we are exploring how vinyl mastering works.',
      },
      {
        speaker: 'Riya',
        chapterId: 'ch-1',
        emotionCue: 'curious',
        text: '<breath> Wait, what actually happens inside the cutting lathe before a record ever gets pressed?',
      },
    ],
    chapters
  );

  assert.equal(turns.length, 3);
  assert.equal(turns[0].speaker, 'Riya');
  assert.equal(turns[1].speaker, 'Arjun');
  assert.equal(turns[2].speaker, 'Riya');
  assert.equal(turns[0].text, 'Hey Arjun, glad we finally carved out time today.');
  assert.ok(!turns[0].text.includes("I'm Riya"));
  assert.ok(!turns[0].text.includes('[laugh]'));
  assert.ok(!turns[1].text.includes('Welcome back to another episode'));
  assert.ok(!turns[2].text.includes('<breath>'));
  assert.equal(/\b(?:Riya|Arjun)\s*:/i.test(prepareTurnTextForTts(turns[0].text)), false);
  assert.equal(/\b(?:Riya|Arjun)\s*:/i.test(prepareTurnTextForTts(turns[1].text)), false);
});

test('runUnifiedStageAB prompts for varied, natural language-aware openings within duration targets across topics and languages', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-dummy-gemini-key';
  resetTtsQueueState();

  const textClient = getGeminiClient() as unknown as {
    models: {
      generateContent: (req: { model: string; contents: string }) => Promise<{ text: string }>;
    };
  };
  const origGenerateContent = textClient.models.generateContent.bind(textClient.models);
  const capturedPrompts: string[] = [];

  textClient.models.generateContent = async (req: { model: string; contents: string }) => {
    capturedPrompts.push(req.contents);
    const turns = buildMockTurns(12, 'Urban Gardening', 'Riya');
    return {
      text: JSON.stringify({
        plan: {
          title: 'Urban Gardening Essentials',
          subtitle: 'Balcony soil and light',
          topicOverview: 'Growing herbs and vegetables in compact spaces.',
          audienceLevel: 'Curious Listeners',
          introduction: 'A friendly studio conversation on growing food in small city spaces.',
          chapters: [
            { id: 'ch-1', title: 'Getting Started', summary: 'Light and containers' },
            { id: 'ch-2', title: 'Soil & Watering', summary: 'Drainage and nutrients' },
            { id: 'ch-3', title: 'First Harvest', summary: 'Easy starter crops' },
          ],
          keyFacts: ['Container drainage prevents root rot.'],
          practicalExamples: ['South-facing balcony basil pots'],
          interestingQuestions: ['Which herbs thrive indoors year-round?'],
          sourceNotes: [],
        },
        dialogue: turns,
        conclusion: 'Start with two easy herbs and watch how your light shifts across the day.',
        qcReport: {
          passed: true,
          factualConsistencyNote: 'Accurate',
          languageNaturalnessNote: 'Natural studio flow',
          speakerBalanceOk: true,
          conclusionComplete: true,
          adjustmentsApplied: [],
        },
        coverSpec: {
          palette: ['#1E3A2F', '#34D399', '#FDE68A'],
          motif: 'bio',
          badgeLabel: 'Conversational',
          subtitleLine: 'Balcony soil and light',
          visualStyle: 'vibrant',
        },
      }),
    };
  };

  try {
    const result = await runUnifiedStageAB({
      topicInput: 'Urban Gardening',
      language: 'Tanglish',
      duration: 'short',
      style: 'Conversational',
      voiceConfig: DEFAULT_HOST_VOICE_CONFIG,
    });

    assert.ok(capturedPrompts.length >= 1);
    const prompt = capturedPrompts[0];
    assert.ok(prompt.includes('CONVERSATIONAL OPENING FLOW'));
    assert.ok(prompt.includes('vary across episodes whether Riya or Arjun opens'));
    assert.ok(prompt.includes('never consumes too much of the requested duration'));
    assert.ok(prompt.includes('Target Language: Tanglish'));
    assert.ok(prompt.includes('Urban Gardening'));

    assert.equal(result.plan.language, 'Tanglish');
    assert.equal(result.plan.duration, 'short');
    assert.ok(result.dialogue.length >= 10 && result.dialogue.length <= 14);
    assert.equal(result.dialogue[0].speaker, 'Riya');
    assert.equal(result.dialogue[1].speaker, 'Arjun');
    assert.equal(validateConversationalOpening(result.dialogue).valid, true);
    assert.equal(result.qcReport.passed, true);
  } finally {
    textClient.models.generateContent = origGenerateContent;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});
