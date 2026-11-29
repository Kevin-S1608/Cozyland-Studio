import crypto from 'node:crypto';
import { ThinkingLevel, Type } from '@google/genai';
import {
  classifyGeminiError,
  generateTextWithFallback,
  getGeminiClient,
  getGeminiTtsClient,
  isModelUnavailable,
  MODELS,
  scheduleTtsCall,
  withRetry,
} from './ai.ts';
import { safeFetchUrlText, sanitizeText } from './security.ts';
import { saveEpisode, saveEpisodeAudio } from './storage.ts';
import { normalizeHostVoicePair } from '../src/lib/voiceDefaults.ts';
import type {
  AudioClassification,
  AudioSegmentDetail,
  CoverArtSpec,
  DialogueTurn,
  Episode,
  EpisodeChapter,
  EpisodePlan,
  GenerationProgressEvent,
  HostVoiceConfig,
  MusicProfileAnalysis,
  PodcastDuration,
  PodcastLanguage,
  PodcastStyle,
  QualityControlReport,
} from '../src/types/podcast.ts';

const LANGUAGE_GUIDANCE: Record<PodcastLanguage, string> = {
  English: 'Natural, vivid, conversational English.',
  Hinglish:
    'Natural urban Indian Hinglish in Roman/Latin script (blending everyday Hindi expressions seamlessly with English musical/technical terms, like two modern Mumbai/Bengaluru hosts). Avoid stiff phrasing or Tamil words.',
  Tanglish:
    'Natural spoken Tanglish strictly in Roman/Latin script ONLY (everyday Chennai Tamil conversational flow like "indha melody-oda feel vera level-la irukkum", "romba interesting-aa irukku", "paaru", "apdiya?", "semma") mixed naturally with English music & audio terms. NEVER output Tamil Unicode script (தமிழ்) and NEVER use Hindi/Hinglish words (yaar, bhai, kya, accha).',
  Hindi:
    'Natural conversational Hindi in Devanagari script with warm everyday phrasing. Keep well-known musical/technical terms approachable rather than overly Sanskritized.',
  Tamil:
    'Natural conversational spoken Tamil in Tamil script (iyalbana pechu Tamil tone, NOT stiff literary or mechanical textbook translation). Use warm everyday Tamil expressions that sound great when spoken aloud.',
  Telugu:
    'Natural conversational Telugu in Telugu script, warm and engaging like two articulate Telugu podcast hosts.',
  Bengali:
    'Natural conversational Bengali in Bengali script, expressive and culturally grounded.',
  Marathi:
    'Natural conversational Marathi in Devanagari script, friendly and articulate.',
  Kannada:
    'Natural conversational Kannada in Kannada script, clear and relatable.',
  Malayalam:
    'Natural conversational Malayalam in Malayalam script, warm and engaging.',
  Gujarati:
    'Natural conversational Gujarati in Gujarati script, friendly and lively.',
  Punjabi:
    'Natural conversational Punjabi in Gurmukhi script, warm and expressive.',
  Odia:
    'Natural conversational Odia in Odia script, clear and relatable.',
  Urdu:
    'Natural conversational Urdu in Urdu/Nastaliq script, eloquent yet accessible.',
  Assamese:
    'Natural conversational Assamese in Assamese script, warm and natural.',
};

const DURATION_TARGET: Record<
  PodcastDuration,
  {
    minTurns: number;
    maxTurns: number;
    minWords: number;
    targetWords: number;
    chapters: number;
    label: string;
  }
> = {
  short: {
    minTurns: 10,
    maxTurns: 14,
    minWords: 450,
    targetWords: 550,
    chapters: 3,
    label: '3–5 minute concise music deep-dive (~550 spoken words)',
  },
  medium: {
    minTurns: 20,
    maxTurns: 26,
    minWords: 1100,
    targetWords: 1350,
    chapters: 4,
    label: '8–12 minute balanced episode (~1,350 spoken words)',
  },
  long: {
    minTurns: 34,
    maxTurns: 44,
    minWords: 2000,
    targetWords: 2400,
    chapters: 5,
    label: '15–20 minute in-depth exploration (~2,400 spoken words)',
  },
};

const TARGET_SAMPLE_RATE = 24000;

function resampleMono16BitPcm(pcm: Buffer, srcRate: number, dstRate: number): Buffer {
  if (srcRate === dstRate || srcRate <= 0 || pcm.length < 4) return pcm;
  const srcSamples = Math.floor(pcm.length / 2);
  const dstSamples = Math.max(1, Math.round((srcSamples * dstRate) / srcRate));
  const out = Buffer.alloc(dstSamples * 2);
  const ratio = srcRate / dstRate;
  for (let i = 0; i < dstSamples; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.min(srcSamples - 1, Math.floor(srcPos));
    const idx1 = Math.min(srcSamples - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const s0 = pcm.readInt16LE(idx0 * 2);
    const s1 = pcm.readInt16LE(idx1 * 2);
    const interp = Math.round(s0 + (s1 - s0) * frac);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, interp)), i * 2);
  }
  return out;
}

export function extractWavPcm(wav: Buffer, mimeType?: string): Buffer {
  if (wav.length > 44 && wav.subarray(0, 4).toString('ascii') === 'RIFF') {
    let offset = 12;
    let sampleRate = TARGET_SAMPLE_RATE;
    let channels = 1;
    let bitsPerSample = 16;
    let dataPcm: Buffer | null = null;

    while (offset + 8 <= wav.length) {
      const chunkId = wav.subarray(offset, offset + 4).toString('ascii');
      const chunkSize = wav.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      const dataEnd = Math.min(wav.length, dataStart + chunkSize);

      if (chunkId === 'fmt ' && chunkSize >= 16 && dataStart + 16 <= wav.length) {
        channels = wav.readUInt16LE(dataStart + 2) || 1;
        sampleRate = wav.readUInt32LE(dataStart + 4) || TARGET_SAMPLE_RATE;
        bitsPerSample = wav.readUInt16LE(dataStart + 14) || 16;
      } else if (chunkId === 'data') {
        dataPcm = wav.subarray(dataStart, dataEnd);
        break;
      }
      offset = dataStart + chunkSize + (chunkSize % 2);
    }

    let pcm = dataPcm || wav.subarray(44);
    if (channels === 2 && bitsPerSample === 16 && pcm.length >= 4) {
      const monoSamples = Math.floor(pcm.length / 4);
      const mono = Buffer.alloc(monoSamples * 2);
      for (let i = 0; i < monoSamples; i++) {
        const l = pcm.readInt16LE(i * 4);
        const r = pcm.readInt16LE(i * 4 + 2);
        mono.writeInt16LE(Math.round((l + r) / 2), i * 2);
      }
      pcm = mono;
    }
    if (sampleRate !== TARGET_SAMPLE_RATE && bitsPerSample === 16) {
      pcm = resampleMono16BitPcm(pcm, sampleRate, TARGET_SAMPLE_RATE);
    }
    return pcm;
  }

  // Raw PCM without RIFF header (e.g. audio/L16;rate=16000 or audio/pcm;rate=24000)
  const rateMatch = mimeType?.match(/rate=(\d+)/i);
  const rawRate = rateMatch ? Number(rateMatch[1]) : TARGET_SAMPLE_RATE;
  if (rawRate && rawRate !== TARGET_SAMPLE_RATE && wav.length >= 4) {
    return resampleMono16BitPcm(wav, rawRate, TARGET_SAMPLE_RATE);
  }
  return wav;
}

export function buildWavFile(pcmData: Buffer, sampleRate = TARGET_SAMPLE_RATE, channels = 1, bitsPerSample = 16): Buffer {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmData.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmData.length, 40);
  return Buffer.concat([header, pcmData]);
}

export function parseGeminiJson<T>(rawText: string | undefined): T {
  const text = (rawText || '').trim();
  if (!text) {
    throw new Error('Gemini returned an empty structured response.');
  }
  const stripped = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(stripped) as T;
  } catch {
    const firstBrace = stripped.indexOf('{');
    const lastBrace = stripped.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(stripped.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error('Gemini returned malformed JSON output. Please retry.');
  }
}

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function buildVoiceStylePrompt(
  speaker: 'Riya' | 'Arjun',
  language: PodcastLanguage,
  config: HostVoiceConfig,
  emotionCue = 'natural'
): string {
  const persona =
    speaker === 'Riya'
      ? 'Young adult feminine studio host voice — warm, bright, expressive, clear, slightly playful, and relaxed modern co-host speaking naturally like a close friend (never stiff, elderly, robotic, or formal)'
      : 'Young adult masculine co-host voice — naturally deeper, warm, smooth, calm, confident, witty, and chill modern co-host speaking effortlessly like a close friend (never stiff, robotic, shrill, or formal)';
  const paceNote =
    config.speed < 0.92
      ? `unhurried, relaxed chill tempo (~${config.speed.toFixed(2)}x)`
      : config.speed > 1.08
      ? `lively, brisk conversational tempo (~${config.speed.toFixed(2)}x)`
      : `relaxed, natural conversational studio tempo (~${config.speed.toFixed(2)}x)`;
  const pauseNote =
    config.pauseStyle === 'Tight'
      ? 'snappy minimal pauses between thoughts'
      : config.pauseStyle === 'Thoughtful'
      ? 'easy, unhurried breath pauses after key points'
      : 'natural conversational breath pauses';
  const tanglishNote =
    language === 'Tanglish'
      ? ' Pronounce Romanized Tamil words smoothly with natural South Indian conversational cadence alongside clear English music terminology.'
      : '';
  const hintNote = config.pronunciationHint ? ` Pronunciation guidance: ${config.pronunciationHint}.` : '';
  return `${persona}. Language: ${language}. Delivery: ${config.deliveryStyle}. Expressiveness: ${config.expressiveness}. Energy: ${config.energy}. Emotion: ${emotionCue}. Pace: ${paceNote}. Pauses: ${pauseNote}.${tanglishNote}${hintNote}${
    config.calibrationNote ? ` Vocal character cue: ${config.calibrationNote}` : ''
  }`;
}

/**
 * Deterministic post-processor removing self-addressing, repetitive co-host name dropping,
 * robotic greetings/filler, and ensuring smooth alternating turns.
 */
export function sanitizeDialogueTurns(
  rawTurns: Array<{ speaker?: string; chapterId?: string; emotionCue?: string; text?: string }>,
  chapters: EpisodeChapter[]
): { turns: DialogueTurn[]; adjustmentsApplied: string[] } {
  const validChapterIds = new Set(chapters.map((c) => c.id));
  const fallbackChapterId = chapters[0]?.id || 'ch-1';
  const adjustments: string[] = [];

  let cohostMentions = 0;
  let removedSelfAddressCount = 0;
  let trimmedFillerCount = 0;

  const cleanedTurns: DialogueTurn[] = [];

  for (let i = 0; i < rawTurns.length; i++) {
    const raw = rawTurns[i];
    if (!raw.text || !raw.text.trim()) continue;
    const speaker: 'Riya' | 'Arjun' = raw.speaker === 'Arjun' ? 'Arjun' : 'Riya';
    const other: 'Riya' | 'Arjun' = speaker === 'Riya' ? 'Arjun' : 'Riya';

    let text = raw.text
      .replace(/^(Riya|Arjun)\s*:\s*/i, '')
      .replace(/\[(?:music|pause|sfx|laugh|applause|chuckle|sigh)[^\]]*\]/gi, '')
      .replace(/<(?:breath|laugh|gasp|sigh)>/gi, '')
      .replace(/\|(?:yeah|mhm|uh-huh|right)\|/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    // Prevent speakers from addressing themselves by own name anywhere
    const selfPatterns = [
      new RegExp(`^(?:Hey|Hi|Hello)?\\s*,?\\s*(?:I'm|I am|this is)\\s+${speaker}[,!.]*\\s*`, 'i'),
      new RegExp(`^${speaker}\\s+(?:here|speaking)[,!.]*\\s*`, 'i'),
      new RegExp(`^(?:Hey|Hi|Hello|Wait|Well|Look|Listen|So|Now)?\\s*,?\\s*${speaker}\\s*,\\s*`, 'i'),
      new RegExp(`\\b(?:as|for|like)\\s+${speaker}\\b`, 'gi'),
      new RegExp(`,\\s*${speaker}\\s*,`, 'gi'),
      new RegExp(`,\\s*${speaker}(?=[!?.]|$)`, 'gi'),
    ];
    for (const pat of selfPatterns) {
      if (pat.test(text)) {
        text = text.replace(pat, pat.source.startsWith(',\\s*') && pat.source.endsWith(',\\s*') ? ',' : '').trim();
        removedSelfAddressCount++;
      }
    }

    // Remove repetitive boilerplate filler greetings
    const fillerPatterns = [
      /^(?:That's (?:such )?a (?:great|fantastic|wonderful|really good|brilliant) question[!.,]*\s*)/i,
      /^(?:Thanks for asking that[!.,]*\s*)/i,
      /^(?:Welcome (?:back|everyone) to (?:another episode|Cozyland(?: Studio)?)[!.,]*\s*)/i,
      /^(?:Without further ado[!.,]*\s*)/i,
    ];
    for (const pat of fillerPatterns) {
      if (pat.test(text)) {
        text = text.replace(pat, '').trim();
        trimmedFillerCount++;
      }
    }

    // Limit co-host vocative mentions to at most 1 per episode to stop unnatural name repetition
    const otherLeadRegex = new RegExp(`^(?:Hey|Well|Look|Listen)?\\s*,?\\s*${other}\\s*,\\s*`, 'i');
    const otherTrailRegex = new RegExp(`,\\s*${other}(?=[!?.]|$)`, 'gi');
    const otherMidRegex = new RegExp(`,\\s*${other}\\s*,`, 'gi');
    if (otherLeadRegex.test(text) || otherTrailRegex.test(text) || otherMidRegex.test(text)) {
      cohostMentions++;
      if (cohostMentions > 1) {
        text = text
          .replace(otherLeadRegex, '')
          .replace(otherTrailRegex, '')
          .replace(otherMidRegex, ',')
          .replace(/^[,.\s]+/, '')
          .trim();
      }
    }

    if (!text) continue;
    if (/^[a-z]/.test(text)) {
      text = text.charAt(0).toUpperCase() + text.slice(1);
    }

    cleanedTurns.push({
      id: `turn-${cleanedTurns.length + 1}`,
      index: cleanedTurns.length,
      speaker,
      chapterId: raw.chapterId && validChapterIds.has(raw.chapterId) ? raw.chapterId : fallbackChapterId,
      emotionCue: raw.emotionCue || 'natural',
      text,
      startTimeSec: 0,
      endTimeSec: 0,
      durationSec: 0,
      audioStatus: 'pending',
    });
  }

  if (removedSelfAddressCount > 0) {
    adjustments.push(`Removed ${removedSelfAddressCount} self-name reference(s)`);
  }
  if (trimmedFillerCount > 0) {
    adjustments.push(`Trimmed ${trimmedFillerCount} repetitive filler opening(s)`);
  }
  if (cohostMentions > 1) {
    adjustments.push(`Reduced excessive co-host name repetition (${cohostMentions} -> 1)`);
  }

  return { turns: cleanedTurns, adjustmentsApplied: adjustments };
}

export function validateConversationalOpening(turns: DialogueTurn[]): {
  valid: boolean;
  alternatingStart: boolean;
  openingWords: number;
  openingRatio: number;
  issues: string[];
} {
  const issues: string[] = [];
  if (turns.length < 2) {
    issues.push('Episode dialogue has fewer than 2 turns.');
    return { valid: false, alternatingStart: false, openingWords: 0, openingRatio: 1, issues };
  }

  const alternatingStart = turns[0].speaker !== turns[1].speaker;
  if (!alternatingStart) {
    issues.push('First two opening turns were assigned to the same speaker instead of a two-host exchange.');
  }

  const totalWords = turns.reduce((sum, t) => sum + countWords(t.text), 0);
  const openingWords = countWords(turns[0].text) + countWords(turns[1].text);
  const openingRatio = totalWords > 0 ? openingWords / totalWords : 1;

  if (turns.length >= 6 && (openingWords > 170 || openingRatio > 0.35)) {
    issues.push(`Opening exchange is longer than expected (${openingWords} words, ${Math.round(openingRatio * 100)}% of episode).`);
  }

  const forbiddenOpeningRe =
    /(?:^(?:Riya|Arjun)\s*:|\[(?:music|pause|sfx|laugh|applause|chuckle|sigh)[^\]]*\]|<(?:breath|laugh|gasp|sigh)>|\b(?:I'm|I am|this is)\s+(?:Riya|Arjun)\b)/i;
  for (let i = 0; i < Math.min(4, turns.length); i++) {
    if (forbiddenOpeningRe.test(turns[i].text)) {
      issues.push(`Opening turn ${i + 1} contains stage directions, speaker label prefix, or self-introduction.`);
    }
  }

  return {
    valid: issues.length === 0,
    alternatingStart,
    openingWords,
    openingRatio,
    issues,
  };
}

async function resolveOptionalUrlContext(
  topicInput: string,
  referenceUrl?: string
): Promise<{ referenceContext: string; groundingUrls: Array<{ title: string; uri: string }> }> {
  const cleanTopic = sanitizeText(topicInput);
  let urlToFetch = referenceUrl ? sanitizeText(referenceUrl) : '';
  if (!urlToFetch && /^https?:\/\/\S+$/i.test(cleanTopic)) {
    urlToFetch = cleanTopic;
  }

  if (!urlToFetch) {
    return { referenceContext: '', groundingUrls: [] };
  }

  const fetched = await safeFetchUrlText(urlToFetch);
  return {
    referenceContext: `Reference URL (${fetched.url}) — Page Title: ${fetched.title}\nExtracted Content:\n${fetched.text}`,
    groundingUrls: [{ title: fetched.title, uri: fetched.url }],
  };
}

export async function runStageA(input: {
  topicInput: string;
  referenceUrl?: string;
  language: PodcastLanguage;
  duration: PodcastDuration;
  style: PodcastStyle;
  signal?: AbortSignal;
}): Promise<{ plan: EpisodePlan; referenceContext: string }> {
  const cleanTopic = sanitizeText(input.topicInput);
  const { referenceContext, groundingUrls } = await resolveOptionalUrlContext(
    cleanTopic,
    input.referenceUrl
  );
  getGeminiClient();
  const target = DURATION_TARGET[input.duration];
  const langRule = LANGUAGE_GUIDANCE[input.language];

  const response = await generateTextWithFallback(
    {
      contents: `You are the executive music producer for Cozyland Studio, an AI music & acoustics podcast featuring Riya and Arjun.
Topic: "${cleanTopic}"
Language: ${input.language} (${langRule})
Style: ${input.style}
Length: ${input.duration} (${target.label}, ${target.chapters} chapters)
${referenceContext ? `\nSource Context:\n${referenceContext}\n` : ''}
Create a complete, musically accurate podcast episode plan written naturally in ${input.language}. Emphasize musical concepts (history, genres, instruments, harmony/rhythm/acoustics, production, or cultural context where relevant). Never invent fake statistics or citations.`,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            subtitle: { type: Type.STRING },
            topicOverview: { type: Type.STRING },
            audienceLevel: { type: Type.STRING },
            introduction: { type: Type.STRING },
            chapters: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING },
                  title: { type: Type.STRING },
                  summary: { type: Type.STRING },
                },
                required: ['id', 'title', 'summary'],
              },
            },
            keyFacts: { type: Type.ARRAY, items: { type: Type.STRING } },
            practicalExamples: { type: Type.ARRAY, items: { type: Type.STRING } },
            interestingQuestions: { type: Type.ARRAY, items: { type: Type.STRING } },
            sourceNotes: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: [
            'title',
            'subtitle',
            'topicOverview',
            'audienceLevel',
            'introduction',
            'chapters',
            'keyFacts',
            'practicalExamples',
            'interestingQuestions',
            'sourceNotes',
          ],
        },
      },
    },
    { retries: 1, timeoutMs: 40000, signal: input.signal }
  );

  const raw = parseGeminiJson<{
    title?: string;
    subtitle?: string;
    topicOverview?: string;
    audienceLevel?: string;
    introduction?: string;
    chapters?: Array<{ id?: string; title?: string; summary?: string }>;
    keyFacts?: string[];
    practicalExamples?: string[];
    interestingQuestions?: string[];
    sourceNotes?: string[];
  }>(response.text);

  const chapters: EpisodeChapter[] = (raw.chapters || []).slice(0, target.chapters + 1).map((ch, idx) => ({
    id: ch.id || `ch-${idx + 1}`,
    title: ch.title || `Chapter ${idx + 1}`,
    summary: ch.summary || '',
    startTimeSec: 0,
    endTimeSec: 0,
  }));

  if (chapters.length === 0) {
    chapters.push({
      id: 'ch-1',
      title: 'Musical Foundations',
      summary: raw.topicOverview || cleanTopic,
      startTimeSec: 0,
      endTimeSec: 0,
    });
  }

  return {
    plan: {
      title: raw.title || cleanTopic,
      subtitle: raw.subtitle || 'A Cozyland Music & Sound Exploration',
      topicOverview: raw.topicOverview || cleanTopic,
      audienceLevel: raw.audienceLevel || 'Curious Music Listeners',
      language: input.language,
      style: input.style,
      duration: input.duration,
      introduction: raw.introduction || '',
      chapters,
      keyFacts: raw.keyFacts || [],
      practicalExamples: raw.practicalExamples || [],
      interestingQuestions: raw.interestingQuestions || [],
      sourceNotes: raw.sourceNotes || [],
      groundingUrls,
    },
    referenceContext,
  };
}

async function extendDialogueForDuration(input: {
  plan: EpisodePlan;
  existingTurns: DialogueTurn[];
  target: (typeof DURATION_TARGET)[PodcastDuration];
  language: PodcastLanguage;
  style?: PodcastStyle;
  signal?: AbortSignal;
}): Promise<Array<{ speaker: 'Riya' | 'Arjun'; chapterId: string; emotionCue: string; text: string }>> {
  const { plan, existingTurns, target, language, style, signal } = input;
  const currentWords = existingTurns.reduce((sum, t) => sum + countWords(t.text), 0);
  const deficitWords = Math.max(300, Math.min(1100, target.targetWords - currentWords));
  const neededTurns = Math.max(6, Math.min(20, target.maxTurns - existingTurns.length));
  if (neededTurns <= 0) return [];
  const langRule = LANGUAGE_GUIDANCE[language];

  const coveredChapterCounts = new Map<string, number>();
  for (const ch of plan.chapters) coveredChapterCounts.set(ch.id, 0);
  for (const t of existingTurns) {
    coveredChapterCounts.set(t.chapterId, (coveredChapterCounts.get(t.chapterId) || 0) + 1);
  }
  const chaptersSummary = plan.chapters
    .map((c) => `${c.id} (${coveredChapterCounts.get(c.id) || 0} turns so far): ${c.title} — ${c.summary}`)
    .join('\n');

  const lastLines = existingTurns
    .slice(-3)
    .map((t) => `${t.speaker} (${t.chapterId}): ${t.text}`)
    .join('\n');

  const res = await generateTextWithFallback(
    {
      contents: `Continue this Cozyland music podcast conversation seamlessly so the full episode reaches its requested ${plan.duration} length (${target.label}).
Title: "${plan.title}"
Language: ${language} (${langRule})
Style: ${style || plan.style}
Chapters:\n${chaptersSummary}
Last spoken lines:\n${lastLines}

Write ${neededTurns} MORE rich conversational turns (~${deficitWords} words total) deepening the later chapters with real musical examples, sonic comparisons, and listener takeaways.
STRICT CONVERSATION RULES:
- Riya (warm, bright, expressive, playful music specialist) and Arjun (chill, smooth, witty, grounded co-host) talk like two close friends hanging out in a studio — spontaneous reactions, playful follow-ups, gentle disagreements, and genuine curiosity.
- Alternate naturally between Riya and Arjun, continuing cleanly from the last spoken speaker (${existingTurns[existingTurns.length - 1]?.speaker || 'Arjun'}).
- Speakers ("Riya" and "Arjun") must NEVER say their own name.
- Do NOT restart the episode or add another greeting/introduction (the opening exchange is already complete); avoid clichés like "That's a great question" and avoid overusing the other host's name.
- Each turn must directly react to and build upon the previous speaker's statement (~45–70 words per turn).
- Pure spoken prose in ${language} only.`,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            continuationTurns: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  speaker: { type: Type.STRING, enum: ['Riya', 'Arjun'] },
                  chapterId: { type: Type.STRING },
                  emotionCue: { type: Type.STRING },
                  text: { type: Type.STRING },
                },
                required: ['speaker', 'chapterId', 'emotionCue', 'text'],
              },
            },
          },
          required: ['continuationTurns'],
        },
      },
    },
    { retries: 1, baseDelayMs: 2000, timeoutMs: 55000, signal }
  );

  const parsed = parseGeminiJson<{
    continuationTurns?: Array<{ speaker?: string; chapterId?: string; emotionCue?: string; text?: string }>;
  }>(res.text);

  return (parsed.continuationTurns || [])
    .filter((t) => t.text && t.text.trim().length > 0)
    .map((t) => ({
      speaker: t.speaker === 'Arjun' ? 'Arjun' : 'Riya',
      chapterId: t.chapterId || plan.chapters[plan.chapters.length - 1].id,
      emotionCue: t.emotionCue || 'engaged',
      text: t.text!,
    }));
}

export async function runUnifiedStageAB(input: {
  topicInput: string;
  referenceUrl?: string;
  language: PodcastLanguage;
  duration: PodcastDuration;
  style: PodcastStyle;
  existingPlan?: EpisodePlan;
  voiceConfig: { Riya: HostVoiceConfig; Arjun: HostVoiceConfig };
  onEvent?: (event: GenerationProgressEvent) => void;
  signal?: AbortSignal;
}): Promise<{
  plan: EpisodePlan;
  dialogue: DialogueTurn[];
  conclusion: string;
  qcReport: QualityControlReport;
  coverSpec: CoverArtSpec;
}> {
  const cleanTopic = sanitizeText(input.topicInput);

  input.onEvent?.({
    type: 'stage',
    stage: 'understanding',
    message: 'Analyzing musical topic and preparing studio blueprint...',
  });

  const { referenceContext, groundingUrls } = await resolveOptionalUrlContext(
    cleanTopic,
    input.referenceUrl
  );
  getGeminiClient();

  const target = DURATION_TARGET[input.duration];
  const langRule = LANGUAGE_GUIDANCE[input.language];

  input.onEvent?.({
    type: 'stage',
    stage: 'planning',
    message: `Structuring ${target.chapters} chapters for ${target.label} in ${input.language}...`,
  });

  const unifiedPrompt = `You are the executive music producer, scriptwriter, quality reviewer, and creative art director of Cozyland Studio (an AI music & acoustics podcast studio).
Topic Input: "${cleanTopic}"
Target Language: ${input.language} (${langRule})
Podcast Style: ${input.style}
Target Length: ${input.duration} — ${target.label}. You MUST produce at least ${target.minTurns} to ${target.maxTurns} substantive dialogue turns totaling ~${target.targetWords} spoken words (keep the initial greeting/intro turns crisp and conversational at ~15–45 words each, and make the main discussion turns rich at ~45–75 words each).
${referenceContext ? `\nReference Material:\n${referenceContext}\n` : ''}
${input.existingPlan ? `\nFollow this planned title & chapters: ${JSON.stringify(input.existingPlan)}\n` : ''}

Deliver ALL of the following in ONE cohesive JSON payload:
1. "plan":
   - title, subtitle, topicOverview, audienceLevel, introduction, chapters (${target.chapters} items with id "ch-1", "ch-2", ...), keyFacts (4-5 accurate facts/insights, NO fabricated stats), practicalExamples (2-3 real examples), interestingQuestions (2-3), sourceNotes.
   - ALL text fields must be written naturally in ${input.language}.
2. "dialogue":
   - ${target.minTurns} to ${target.maxTurns} rich, natural conversational turns alternating dynamically between:
     * "Riya" (young, warm, bright, expressive, slightly playful podcast host)
     * "Arjun" (young, smooth, chill, witty, grounded co-host with effortless curiosity and gentle friendly banter)
   - CONVERSATIONAL OPENING FLOW (First 2–4 turns ONLY, counted inside the ~${target.targetWords}-word total — keep the greeting brief and relevant so it never consumes too much of the requested duration):
     * Turn 1 (first host — vary across episodes whether Riya or Arjun opens): Begin with a short, warm, spontaneous greeting to your familiar co-host as two friends catching up in the studio to record (naturally written in ${input.language}; NEVER use robotic clichés like "Welcome back to another episode" or "Without further ado", and NEVER introduce yourself by name).
     * Turn 2 (the other host): Acknowledge the greeting with a brief, friendly response and natural rapport. Either smoothly introduce today's topic ("${cleanTopic}") at the end of Turn 2, OR keep Turn 2 as a quick warm back-and-forth so Turn 3 introduces "${cleanTopic}".
     * Topic Hook & Transition (Turn 2, 3, or 4): Immediately after the topic is introduced, the other host responds with genuine curiosity, a sharp observation, or a thoughtful opening question that transitions directly into the main discussion.
     * Vary greetings, studio moments, transitions, and opening questions across every episode so no opening ever feels like a fixed template.
   - CONVERSATION CHEMISTRY & RULES:
     * After the brief opening turns, dedicate the rest of the episode to engaging, informative exploration of "${cleanTopic}".
     * Sound like two close friends talking effortlessly — spontaneous reactions, gentle disagreements, witty observations, and concrete examples.
     * Speakers MUST NEVER say their own name (never "Hi I'm Riya", never "Arjun here") and should never repeatedly re-introduce themselves.
     * Mention the other host's name at most ONCE in the entire episode (and only if natural, such as in the brief greeting)—never repeat "Riya" or "Arjun" constantly.
     * Avoid hollow robotic praise ("That's a great question!", "Thanks for asking that!") and react directly to the previous speaker's thought.
     * Keep "text" 100% pure spoken prose in ${input.language}—no "Riya:" / "Arjun:" speaker prefixes, no narration, no bracketed or angle-bracket stage directions.
3. "conclusion": A complete, memorable closing takeaway in ${input.language}.
4. "qcReport": Self-audit confirming factual consistency, natural ${input.language} phrasing, speaker balance, complete conclusion, and adjustmentsApplied.
5. "coverSpec": 3 harmonious hex colors in palette, motif ("waves"|"neural"|"orbit"|"prism"|"bio"|"network"|"architecture"|"pulse"), badgeLabel, subtitleLine, visualStyle ("vibrant"|"editorial"|"neon"|"minimal").`;

  const response = await generateTextWithFallback(
    {
      contents: unifiedPrompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            plan: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                subtitle: { type: Type.STRING },
                topicOverview: { type: Type.STRING },
                audienceLevel: { type: Type.STRING },
                introduction: { type: Type.STRING },
                chapters: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      id: { type: Type.STRING },
                      title: { type: Type.STRING },
                      summary: { type: Type.STRING },
                    },
                    required: ['id', 'title', 'summary'],
                  },
                },
                keyFacts: { type: Type.ARRAY, items: { type: Type.STRING } },
                practicalExamples: { type: Type.ARRAY, items: { type: Type.STRING } },
                interestingQuestions: { type: Type.ARRAY, items: { type: Type.STRING } },
                sourceNotes: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: [
                'title',
                'subtitle',
                'topicOverview',
                'audienceLevel',
                'introduction',
                'chapters',
                'keyFacts',
                'practicalExamples',
                'interestingQuestions',
                'sourceNotes',
              ],
            },
            dialogue: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  speaker: { type: Type.STRING, enum: ['Riya', 'Arjun'] },
                  chapterId: { type: Type.STRING },
                  emotionCue: { type: Type.STRING },
                  text: { type: Type.STRING },
                },
                required: ['speaker', 'chapterId', 'emotionCue', 'text'],
              },
            },
            conclusion: { type: Type.STRING },
            qcReport: {
              type: Type.OBJECT,
              properties: {
                passed: { type: Type.BOOLEAN },
                factualConsistencyNote: { type: Type.STRING },
                languageNaturalnessNote: { type: Type.STRING },
                speakerBalanceOk: { type: Type.BOOLEAN },
                conclusionComplete: { type: Type.BOOLEAN },
                adjustmentsApplied: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: [
                'passed',
                'factualConsistencyNote',
                'languageNaturalnessNote',
                'speakerBalanceOk',
                'conclusionComplete',
                'adjustmentsApplied',
              ],
            },
            coverSpec: {
              type: Type.OBJECT,
              properties: {
                palette: { type: Type.ARRAY, items: { type: Type.STRING } },
                motif: {
                  type: Type.STRING,
                  enum: ['waves', 'neural', 'orbit', 'prism', 'bio', 'network', 'architecture', 'pulse'],
                },
                badgeLabel: { type: Type.STRING },
                subtitleLine: { type: Type.STRING },
                visualStyle: { type: Type.STRING, enum: ['vibrant', 'editorial', 'neon', 'minimal'] },
              },
              required: ['palette', 'motif', 'badgeLabel', 'subtitleLine', 'visualStyle'],
            },
          },
          required: ['plan', 'dialogue', 'conclusion', 'qcReport', 'coverSpec'],
        },
      },
    },
    { retries: 1, baseDelayMs: 2200, timeoutMs: 90000, signal: input.signal }
  );

  const parsed = parseGeminiJson<{
    plan?: {
      title?: string;
      subtitle?: string;
      topicOverview?: string;
      audienceLevel?: string;
      introduction?: string;
      chapters?: Array<{ id?: string; title?: string; summary?: string }>;
      keyFacts?: string[];
      practicalExamples?: string[];
      interestingQuestions?: string[];
      sourceNotes?: string[];
    };
    dialogue?: Array<{ speaker?: string; chapterId?: string; emotionCue?: string; text?: string }>;
    conclusion?: string;
    qcReport?: QualityControlReport;
    coverSpec?: CoverArtSpec;
  }>(response.text);

  const chapters: EpisodeChapter[] = (parsed.plan?.chapters || []).map((ch, idx) => ({
    id: ch.id || `ch-${idx + 1}`,
    title: ch.title || `Chapter ${idx + 1}`,
    summary: ch.summary || '',
    startTimeSec: 0,
    endTimeSec: 0,
  }));
  if (chapters.length === 0) {
    chapters.push({
      id: 'ch-1',
      title: 'Musical Foundations',
      summary: parsed.plan?.topicOverview || cleanTopic,
      startTimeSec: 0,
      endTimeSec: 0,
    });
  }

  const plan: EpisodePlan = input.existingPlan || {
    title: parsed.plan?.title || cleanTopic,
    subtitle: parsed.plan?.subtitle || 'A Cozyland Music & Sound Exploration',
    topicOverview: parsed.plan?.topicOverview || cleanTopic,
    audienceLevel: parsed.plan?.audienceLevel || 'Curious Music Listeners',
    language: input.language,
    style: input.style,
    duration: input.duration,
    introduction: parsed.plan?.introduction || '',
    chapters,
    keyFacts: parsed.plan?.keyFacts || [],
    practicalExamples: parsed.plan?.practicalExamples || [],
    interestingQuestions: parsed.plan?.interestingQuestions || [],
    sourceNotes: parsed.plan?.sourceNotes || [],
    groundingUrls,
  };

  input.onEvent?.({
    type: 'stage',
    stage: 'writing',
    message: `Generated initial ${plan.language} script for "${plan.title}"...`,
    plan,
  });
  input.onEvent?.({ type: 'plan', plan });

  const initialSanitized = sanitizeDialogueTurns(parsed.dialogue || [], plan.chapters);
  let dialogue = initialSanitized.turns;
  const extraAdjustments = [...initialSanitized.adjustmentsApplied];

  // Duration integrity check: automatically continue script up to 3 passes if below requested target
  let totalWords = dialogue.reduce((sum, t) => sum + countWords(t.text), 0);
  for (let pass = 0; pass < 3; pass++) {
    if (
      input.signal?.aborted ||
      dialogue.length >= target.maxTurns ||
      (totalWords >= target.minWords * 0.85 && dialogue.length >= target.minTurns)
    ) {
      break;
    }
    try {
      input.onEvent?.({
        type: 'stage',
        stage: 'writing',
        message: `Expanding dialogue depth to match requested ${input.duration} podcast length (${totalWords} -> ~${target.targetWords} words)...`,
      });
      const moreTurns = await extendDialogueForDuration({
        plan,
        existingTurns: dialogue,
        target,
        language: input.language,
        style: input.style,
        signal: input.signal,
      });
      if (moreTurns.length === 0) break;
      const merged = sanitizeDialogueTurns(
        [
          ...dialogue.map((d) => ({
            speaker: d.speaker,
            chapterId: d.chapterId,
            emotionCue: d.emotionCue,
            text: d.text,
          })),
          ...moreTurns,
        ],
        plan.chapters
      );
      dialogue = merged.turns;
      totalWords = dialogue.reduce((sum, t) => sum + countWords(t.text), 0);
      extraAdjustments.push(
        `Continuation pass ${pass + 1}: expanded depth to ${totalWords} words across ${dialogue.length} turns for ${input.duration} duration`
      );
    } catch {
      break;
    }
  }

  if (totalWords < target.minWords * 0.75) {
    extraAdjustments.push(
      `Note: Generated ${totalWords} words across ${dialogue.length} turns (shorter than ${target.targetWords}-word target)`
    );
  }

  for (const turn of dialogue) {
    input.onEvent?.({ type: 'dialogue_line', turn });
  }

  const riyaTurns = dialogue.filter((t) => t.speaker === 'Riya').length;
  const arjunTurns = dialogue.filter((t) => t.speaker === 'Arjun').length;
  const balanceOk = riyaTurns > 0 && arjunTurns > 0 && Math.abs(riyaTurns - arjunTurns) <= Math.max(4, dialogue.length * 0.4);
  const openingAudit = validateConversationalOpening(dialogue);
  if (!openingAudit.valid) {
    extraAdjustments.push(...openingAudit.issues);
  }

  const qcReport: QualityControlReport = {
    passed: (parsed.qcReport?.passed ?? true) && dialogue.length >= 2 && balanceOk && openingAudit.alternatingStart,
    factualConsistencyNote: parsed.qcReport?.factualConsistencyNote || 'Verified against grounded episode plan.',
    languageNaturalnessNote:
      parsed.qcReport?.languageNaturalnessNote ||
      `Reviewed for natural ${plan.language} cadence (${totalWords} words across ${dialogue.length} turns).`,
    speakerBalanceOk: balanceOk,
    conclusionComplete: Boolean(parsed.conclusion && parsed.conclusion.trim().length > 10),
    adjustmentsApplied: [...(parsed.qcReport?.adjustmentsApplied || []), ...extraAdjustments],
  };

  input.onEvent?.({
    type: 'stage',
    stage: 'quality_control',
    message: `Quality review completed (${totalWords} spoken words, ${dialogue.length} turns).`,
  });
  input.onEvent?.({ type: 'qc_report', qcReport, turns: dialogue });

  const paletteArr = parsed.coverSpec?.palette || ['#6D28D9', '#EC4899', '#22D3EE'];
  const coverSpec: CoverArtSpec = {
    palette: [paletteArr[0] || '#6D28D9', paletteArr[1] || '#EC4899', paletteArr[2] || '#22D3EE'],
    motif: parsed.coverSpec?.motif || 'waves',
    badgeLabel: parsed.coverSpec?.badgeLabel || plan.style,
    subtitleLine: parsed.coverSpec?.subtitleLine || plan.subtitle,
    visualStyle: parsed.coverSpec?.visualStyle || 'vibrant',
  };

  input.onEvent?.({
    type: 'stage',
    stage: 'cover_art',
    message: 'Prepared custom episode cover artwork direction.',
  });
  input.onEvent?.({ type: 'cover_spec', coverSpec });

  return {
    plan,
    dialogue,
    conclusion: parsed.conclusion || plan.introduction,
    qcReport,
    coverSpec,
  };
}

const TTS_BYTES_PER_SEC = TARGET_SAMPLE_RATE * 2;

function extractInlineAudioFromResponse(
  res: {
    candidates?: Array<{
      finishReason?: string;
      content?: {
        parts?: Array<{
          text?: string;
          inlineData?: { data?: string; mimeType?: string };
        }>;
      };
    }>;
    promptFeedback?: { blockReason?: string };
  },
  contextLabel: string
): Buffer {
  const candidate = res.candidates?.[0];
  const parts = candidate?.content?.parts || [];
  const audioPieces: Buffer[] = [];

  for (const part of parts) {
    const b64 = part.inlineData?.data;
    if (b64) {
      const raw = Buffer.from(b64, 'base64');
      const pcm = extractWavPcm(raw, part.inlineData?.mimeType);
      if (pcm.length > 0) {
        audioPieces.push(pcm);
      }
    }
  }

  if (audioPieces.length > 0) {
    return audioPieces.length === 1 ? audioPieces[0] : Buffer.concat(audioPieces);
  }

  const textNote = parts
    .map((p) => p.text)
    .filter(Boolean)
    .join(' ')
    .trim()
    .slice(0, 180);
  const blockReason = res.promptFeedback?.blockReason;
  const finishReason = candidate?.finishReason;
  const detail = [
    blockReason ? `blocked=${blockReason}` : '',
    finishReason ? `finishReason=${finishReason}` : '',
    textNote ? `text="${textNote}"` : '',
  ]
    .filter(Boolean)
    .join(', ');

  throw Object.assign(
    new Error(`No inline audio returned for ${contextLabel}${detail ? ` (${detail})` : ''}.`),
    { statusCode: 502, code: 'EMPTY_TTS_AUDIO' }
  );
}

const activeStageDEpisodes = new Set<string>();

export function prepareTurnTextForTts(rawText: string): string {
  const sanitized = sanitizeText(rawText).replace(/\s+/g, ' ').trim();
  let cleaned = sanitized;
  const leadingSpeakerLabelRe =
    /^(?:\*\*|__)?\s*\[?(?:Riya|Arjun)\]?\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*/i;
  while (leadingSpeakerLabelRe.test(cleaned)) {
    cleaned = cleaned.replace(leadingSpeakerLabelRe, '').trim();
  }
  return cleaned || sanitized;
}

export async function synthesizeSingleTurnSpeech(
  turn: Pick<DialogueTurn, 'speaker' | 'text' | 'emotionCue'>,
  language: PodcastLanguage,
  hostConfig: HostVoiceConfig,
  signal?: AbortSignal,
  options?: {
    skipPreviewOnQuota?: boolean;
    onRetryNotice?: (message: string) => void;
  }
): Promise<{ pcm: Buffer; modelUsed: string }> {
  const ai = getGeminiTtsClient();
  const cleanLine = prepareTurnTextForTts(turn.text);
  const stylePrompt = buildVoiceStylePrompt(turn.speaker, language, hostConfig, turn.emotionCue);

  // Single-speaker mode: speechMetadata must ONLY pass `style` (never `speaker` without multiSpeakerVoiceConfig)
  const makeRequest = (model: string, includeMetadata = true) =>
    scheduleTtsCall(
      () =>
        ai.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [
                includeMetadata
                  ? {
                      text: cleanLine,
                      speechMetadata: {
                        style: stylePrompt,
                      },
                    }
                  : {
                      text: cleanLine,
                    },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: hostConfig.voiceName,
                },
              },
            },
          },
        }),
      signal,
      model
    );

  let primaryErr: unknown;
  try {
    const res = await withRetry(() => makeRequest(MODELS.TTS_PODCAST, true), {
      retries: 2,
      baseDelayMs: 2500,
      maxDelayMs: 65000,
      timeoutMs: 40000,
      signal,
      onRetry: ({ delayMs, attempt, retries }) => {
        const waitSec = Math.max(1, Math.ceil(delayMs / 1000));
        options?.onRetryNotice?.(
          `Rate limit reached on ${turn.speaker}; waiting ${waitSec}s before retry (${attempt}/${retries})...`
        );
      },
    });
    const pcm = extractInlineAudioFromResponse(res, `${MODELS.TTS_PODCAST} (${turn.speaker})`);
    if (pcm.length >= 800) {
      return { pcm, modelUsed: MODELS.TTS_PODCAST };
    }
    primaryErr = new Error(`Audio returned by ${MODELS.TTS_PODCAST} for ${turn.speaker} was unexpectedly short.`);
  } catch (err) {
    primaryErr = err;
    const classified = classifyGeminiError(err);
    if (
      classified.code === 'MISSING_API_KEY' ||
      classified.code === 'API_KEY_INVALID' ||
      classified.code === 'PERMISSION_DENIED' ||
      classified.isProjectWideQuota ||
      (classified.code === 'QUOTA_EXCEEDED' && (!classified.retryable || options?.skipPreviewOnQuota)) ||
      isModelUnavailable(MODELS.TTS_PREVIEW) ||
      signal?.aborted
    ) {
      throw err;
    }
  }

  // Secondary distinct-speaker synthesis on flash-lite-tts using the EXACT configured prebuilt voiceName
  const primaryClassified = classifyGeminiError(primaryErr);
  if (isModelUnavailable(MODELS.TTS_PREVIEW)) {
    throw primaryErr instanceof Error ? primaryErr : new Error(primaryClassified.message);
  }
  try {
    const liteRes = await withRetry(() => makeRequest(MODELS.TTS_PREVIEW, true), {
      retries: primaryClassified.code === 'QUOTA_EXCEEDED' ? 0 : 1,
      baseDelayMs: 2200,
      maxDelayMs: 65000,
      timeoutMs: 32000,
      signal,
    });
    const pcm = extractInlineAudioFromResponse(liteRes, `${MODELS.TTS_PREVIEW} (${turn.speaker})`);
    if (pcm.length >= 800) {
      return { pcm, modelUsed: MODELS.TTS_PREVIEW };
    }
    throw new Error(`Audio returned by ${MODELS.TTS_PREVIEW} for ${turn.speaker} was unexpectedly short.`);
  } catch (liteErr) {
    const liteClassified = classifyGeminiError(liteErr);
    // If speechMetadata.style triggered a 400 validation error for specific text/script, retry with voiceConfig only
    if (
      !signal?.aborted &&
      (liteClassified.code === 'INVALID_AI_REQUEST' ||
        primaryClassified.code === 'INVALID_AI_REQUEST')
    ) {
      try {
        const plainRes = await withRetry(() => makeRequest(MODELS.TTS_PREVIEW, false), {
          retries: 0,
          timeoutMs: 28000,
          signal,
        });
        const pcm = extractInlineAudioFromResponse(plainRes, `${MODELS.TTS_PREVIEW} plain (${turn.speaker})`);
        if (pcm.length >= 800) {
          return { pcm, modelUsed: MODELS.TTS_PREVIEW };
        }
      } catch {
        // Fall through to structured error
      }
    }

    console.error(
      `[Cozyland TTS] Both ${MODELS.TTS_PODCAST} and ${MODELS.TTS_PREVIEW} failed for ${turn.speaker} (${hostConfig.voiceName}):`,
      liteErr instanceof Error ? liteErr.message : String(liteErr)
    );
    throw primaryErr instanceof Error ? primaryErr : liteErr;
  }
}

export async function synthesizeChapterAudio(
  turns: DialogueTurn[],
  language: PodcastLanguage,
  rawVoiceConfig: { Riya: HostVoiceConfig; Arjun: HostVoiceConfig },
  signal?: AbortSignal
): Promise<Buffer> {
  const result = await synthesizeBatchWithTimings(turns, language, rawVoiceConfig, signal);
  return result.combinedPcm;
}

export async function synthesizeBatchWithTimings(
  turns: DialogueTurn[],
  language: PodcastLanguage,
  rawVoiceConfig: { Riya: HostVoiceConfig; Arjun: HostVoiceConfig },
  signal?: AbortSignal,
  options?: {
    allowMultiSpeaker?: boolean;
    onTurnProgress?: (turnIndex: number, turnTotal: number, speaker: 'Riya' | 'Arjun') => void;
    onRetryNotice?: (message: string) => void;
  }
): Promise<{
  combinedPcm: Buffer;
  mode: 'multi-speaker' | 'per-turn';
  disableMultiSpeaker?: boolean;
  turnPcms?: Buffer[];
  pauseBuffers?: Buffer[];
}> {
  const ai = getGeminiTtsClient();
  const voiceConfig = normalizeHostVoicePair(rawVoiceConfig);
  const hasRiya = turns.some((t) => t.speaker === 'Riya');
  const hasArjun = turns.some((t) => t.speaker === 'Arjun');
  const distinctVoices = voiceConfig.Riya.voiceName !== voiceConfig.Arjun.voiceName;
  const tryMultiSpeaker = options?.allowMultiSpeaker !== false;
  let disableMultiSpeaker = false;

  // Multi-speaker TTS requires 2 distinct speakers configured and both speakers present in the batch
  if (tryMultiSpeaker && hasRiya && hasArjun && turns.length >= 2 && distinctVoices) {
    const parts = turns.map((turn) => ({
      text: prepareTurnTextForTts(turn.text),
      speechMetadata: {
        speaker: turn.speaker,
        style: buildVoiceStylePrompt(turn.speaker, language, voiceConfig[turn.speaker], turn.emotionCue),
      },
    }));

    try {
      const res = await withRetry(
        () =>
          scheduleTtsCall(
            () =>
              ai.models.generateContent({
                model: MODELS.TTS_PODCAST,
                contents: [{ role: 'user', parts }],
                config: {
                  responseModalities: ['AUDIO'],
                  speechConfig: {
                    multiSpeakerVoiceConfig: {
                      speakerVoiceConfigs: [
                        {
                          speaker: 'Riya',
                          voiceConfig: {
                            prebuiltVoiceConfig: { voiceName: voiceConfig.Riya.voiceName },
                          },
                        },
                        {
                          speaker: 'Arjun',
                          voiceConfig: {
                            prebuiltVoiceConfig: { voiceName: voiceConfig.Arjun.voiceName },
                          },
                        },
                      ],
                    },
                  },
                },
              }),
            signal,
            MODELS.TTS_PODCAST
          ),
        {
          retries: 2,
          baseDelayMs: 3000,
          maxDelayMs: 65000,
          timeoutMs: 60000,
          signal,
          onRetry: ({ delayMs, attempt, retries }) => {
            const waitSec = Math.max(1, Math.ceil(delayMs / 1000));
            options?.onRetryNotice?.(
              `Gemini TTS rate limit hit; waiting ${waitSec}s before retry (${attempt}/${retries})...`
            );
          },
        }
      );
      const pcm = extractInlineAudioFromResponse(res, `${MODELS.TTS_PODCAST} multi-speaker batch`);
      if (pcm.length < 1600) {
        throw Object.assign(new Error('Multi-speaker synthesized segment audio was empty or too short.'), {
          statusCode: 502,
          code: 'EMPTY_TTS_AUDIO',
        });
      }
      return { combinedPcm: pcm, mode: 'multi-speaker' };
    } catch (primaryErr) {
      const classified = classifyGeminiError(primaryErr);
      // Never trigger a per-turn 4x-8x retry storm on 429 quota/rate-limit or auth/key errors
      if (
        classified.code === 'QUOTA_EXCEEDED' ||
        classified.code === 'MISSING_API_KEY' ||
        classified.code === 'API_KEY_INVALID' ||
        classified.code === 'PERMISSION_DENIED' ||
        signal?.aborted
      ) {
        throw primaryErr;
      }
      if (
        classified.code === 'INVALID_AI_REQUEST' ||
        classified.code === 'MODEL_NOT_FOUND' ||
        classified.code === 'EMPTY_TTS_AUDIO'
      ) {
        disableMultiSpeaker = true;
      }
      console.warn(
        `[Cozyland TTS] Multi-speaker batch failed (${classified.code}: ${classified.message}); synthesizing per-turn with distinct Riya (${voiceConfig.Riya.voiceName}) & Arjun (${voiceConfig.Arjun.voiceName}) voices.`
      );
    }
  }

  // Ordered per-turn distinct-speaker synthesis: guarantees Riya & Arjun ALWAYS use their exact configured Gemini voices
  const turnPcms: Buffer[] = [];
  const pauseBuffers: Buffer[] = [];
  const pieces: Buffer[] = [];

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const hostCfg = voiceConfig[turn.speaker];
    options?.onTurnProgress?.(i + 1, turns.length, turn.speaker);
    const { pcm } = await synthesizeSingleTurnSpeech(turn, language, hostCfg, signal, {
      skipPreviewOnQuota: true,
      onRetryNotice: options?.onRetryNotice,
    });
    turnPcms.push(pcm);
    pieces.push(pcm);

    if (i < turns.length - 1) {
      const pauseSec =
        hostCfg.pauseStyle === 'Tight' ? 0.14 : hostCfg.pauseStyle === 'Thoughtful' ? 0.42 : 0.24;
      const pauseBuf = Buffer.alloc(Math.floor(pauseSec * TTS_BYTES_PER_SEC));
      pauseBuffers.push(pauseBuf);
      pieces.push(pauseBuf);
    }
  }

  return {
    combinedPcm: Buffer.concat(pieces),
    mode: 'per-turn',
    disableMultiSpeaker,
    turnPcms,
    pauseBuffers,
  };
}

export async function runStageD(
  uid: string,
  input: {
    episode: Episode;
    onProgress?: (completed: number, total: number, message: string) => void;
    signal?: AbortSignal;
  }
): Promise<Episode> {
  const { episode } = input;
  const lockKey = `${uid}::${episode.id}`;
  if (activeStageDEpisodes.has(lockKey)) {
    throw Object.assign(
      new Error('Audio synthesis is already running for this episode. Please wait for it to finish.'),
      { statusCode: 409, code: 'SYNTHESIS_IN_PROGRESS' }
    );
  }
  activeStageDEpisodes.add(lockKey);

  try {
    const voiceConfig = normalizeHostVoicePair(episode.voiceConfig);
    const turns = episode.dialogue.map((t) => ({ ...t }));
    const chapters = episode.plan.chapters.map((c) => ({ ...c }));

    // Pack consecutive turns into balanced multi-speaker batches (<= 4 turns and <= 280 words)
    // so short/medium/long episodes minimize TTS RPM calls without splitting into 1-turn orphans at chapter seams.
    const batches: Array<{ chapterId: string; chapterTitle: string; turns: DialogueTurn[]; words: number }> = [];
    for (const turn of turns) {
      const turnWords = countWords(turn.text);
      const last = batches[batches.length - 1];
      if (last && last.turns.length < 4 && last.words + turnWords <= 280) {
        last.turns.push(turn);
        last.words += turnWords;
      } else {
        const ch = chapters.find((c) => c.id === turn.chapterId);
        batches.push({
          chapterId: turn.chapterId,
          chapterTitle: ch?.title || `Segment ${batches.length + 1}`,
          turns: [turn],
          words: turnWords,
        });
      }
    }

    const pauseSec =
      voiceConfig.Riya.pauseStyle === 'Tight'
        ? 0.16
        : voiceConfig.Riya.pauseStyle === 'Thoughtful'
        ? 0.45
        : 0.3;
    const BATCH_PAUSE_BUFFER = Buffer.alloc(Math.floor(pauseSec * TTS_BYTES_PER_SEC));

    const combinedParts: Buffer[] = [];
    let cursorSec = 0;
    let perTurnBatchCount = 0;
    let multiSpeakerBatchCount = 0;
    let allowMultiSpeaker = true;

    for (let i = 0; i < batches.length; i++) {
      if (input.signal?.aborted) {
        throw new Error('Request cancelled by client');
      }
      const batch = batches[i];
      input.onProgress?.(
        i,
        batches.length,
        `Synthesizing segment ${i + 1} of ${batches.length}: ${batch.chapterTitle}...`
      );

      try {
        const synth = await synthesizeBatchWithTimings(
          batch.turns,
          episode.plan.language,
          voiceConfig,
          input.signal,
          {
            allowMultiSpeaker,
            onTurnProgress: (turnIdx, turnTotal, speaker) => {
              input.onProgress?.(
                i,
                batches.length,
                `Synthesizing ${speaker} voice (${turnIdx}/${turnTotal}) in segment ${i + 1} of ${batches.length}...`
              );
            },
            onRetryNotice: (msg) => {
              input.onProgress?.(i, batches.length, msg);
            },
          }
        );

        if (synth.disableMultiSpeaker) {
          allowMultiSpeaker = false;
        }

        if (synth.mode === 'per-turn' && synth.turnPcms && synth.turnPcms.length === batch.turns.length) {
          perTurnBatchCount++;
          let localCursor = cursorSec;
          for (let tIdx = 0; tIdx < batch.turns.length; tIdx++) {
            const turn = batch.turns[tIdx];
            const turnDur = synth.turnPcms[tIdx].length / TTS_BYTES_PER_SEC;
            turn.startTimeSec = Number(localCursor.toFixed(3));
            turn.durationSec = Number(turnDur.toFixed(3));
            turn.endTimeSec = Number((localCursor + turnDur).toFixed(3));
            turn.audioStatus = 'ready';
            turn.errorMessage = undefined;
            localCursor += turnDur;

            if (synth.pauseBuffers && tIdx < synth.pauseBuffers.length) {
              localCursor += synth.pauseBuffers[tIdx].length / TTS_BYTES_PER_SEC;
            }
          }
        } else {
          multiSpeakerBatchCount++;
          const batchDurationSec = synth.combinedPcm.length / TTS_BYTES_PER_SEC;
          const totalChars = batch.turns.reduce((acc, t) => acc + Math.max(8, t.text.length), 0);
          let localCursor = cursorSec;
          for (const turn of batch.turns) {
            const share = Math.max(8, turn.text.length) / totalChars;
            const turnDur = batchDurationSec * share;
            turn.startTimeSec = Number(localCursor.toFixed(3));
            turn.durationSec = Number(turnDur.toFixed(3));
            turn.endTimeSec = Number((localCursor + turnDur).toFixed(3));
            turn.audioStatus = 'ready';
            turn.errorMessage = undefined;
            localCursor += turnDur;
          }
        }

        combinedParts.push(synth.combinedPcm);
        cursorSec += synth.combinedPcm.length / TTS_BYTES_PER_SEC;
        if (i < batches.length - 1) {
          combinedParts.push(BATCH_PAUSE_BUFFER);
          cursorSec += BATCH_PAUSE_BUFFER.length / TTS_BYTES_PER_SEC;
        }

        input.onProgress?.(
          i + 1,
          batches.length,
          `Synthesized segment ${i + 1} of ${batches.length}: ${batch.chapterTitle}...`
        );
      } catch (err) {
        const classified = classifyGeminiError(err);
        for (const turn of batch.turns) {
          turn.audioStatus = 'error';
          turn.errorMessage = classified.message;
        }
        // Preserve generated script and chapters cleanly with no stale audioUrl
        await saveEpisode(uid, {
          ...episode,
          ownerUid: uid,
          voiceConfig,
          dialogue: turns,
          audioProvider: 'none',
          audioUrl: undefined,
          totalDurationSec: 0,
          qcReport: {
            ...episode.qcReport,
            adjustmentsApplied: [
              ...(episode.qcReport.adjustmentsApplied || []),
              `Audio synthesis halted at segment ${i + 1} (${classified.code}): ${classified.message}`,
            ],
          },
        });
        throw err;
      }
    }

    const masterPcm = Buffer.concat(combinedParts);
    if (masterPcm.length < 3200) {
      throw Object.assign(new Error('Synthesized Gemini studio audio master was unexpectedly empty.'), {
        statusCode: 502,
        code: 'EMPTY_TTS_AUDIO',
      });
    }

    for (const ch of chapters) {
      const chTurns = turns.filter((t) => t.chapterId === ch.id && t.durationSec > 0);
      if (chTurns.length > 0) {
        ch.startTimeSec = chTurns[0].startTimeSec;
        ch.endTimeSec = chTurns[chTurns.length - 1].endTimeSec;
      }
    }

    const actualDurationSec = Number((masterPcm.length / TTS_BYTES_PER_SEC).toFixed(2));
    const masterWav = buildWavFile(masterPcm, TARGET_SAMPLE_RATE, 1, 16);
    const audioUrl = await saveEpisodeAudio(uid, episode.id, masterWav);

    const synthNote =
      perTurnBatchCount > 0 && multiSpeakerBatchCount === 0
        ? `Synthesized turn-by-turn with distinct studio voices: Riya (${voiceConfig.Riya.voiceName}) & Arjun (${voiceConfig.Arjun.voiceName}).`
        : perTurnBatchCount > 0
        ? `Synthesized with Gemini 3.8 multi-speaker & per-turn voice assembly: Riya (${voiceConfig.Riya.voiceName}) & Arjun (${voiceConfig.Arjun.voiceName}).`
        : null;

    const finalEpisode: Episode = {
      ...episode,
      ownerUid: uid,
      voiceConfig,
      plan: {
        ...episode.plan,
        chapters,
      },
      dialogue: turns,
      audioUrl,
      totalDurationSec: actualDurationSec,
      audioProvider: 'gemini-tts',
      qcReport: synthNote
        ? {
            ...episode.qcReport,
            adjustmentsApplied: [...(episode.qcReport.adjustmentsApplied || []), synthNote],
          }
        : episode.qcReport,
    };

    return await saveEpisode(uid, finalEpisode);
  } finally {
    activeStageDEpisodes.delete(lockKey);
  }
}

// Kept empty: legacy estimateFallbackTimings removed to prevent silent degradation to single browser TTS voice

export async function runGroundedEpisodeChat(episode: Episode, question: string): Promise<{
  answer: string;
  groundedSources: string[];
}> {
  getGeminiClient();
  const transcriptText = episode.dialogue
    .map((t) => `[${t.startTimeSec.toFixed(1)}s · ${t.speaker} · ${t.chapterId}]: ${t.text}`)
    .join('\n');

  const chaptersText = episode.plan.chapters
    .map((c) => `${c.id}: ${c.title} — ${c.summary}`)
    .join('\n');

  const prompt = `You are Cozyland's episode assistant answering a listener's question strictly using the generated podcast episode content below.
Episode Title: ${episode.plan.title}
Language: ${episode.plan.language}
Overview: ${episode.plan.topicOverview}
Key Facts: ${episode.plan.keyFacts.join('; ')}
Practical Examples: ${episode.plan.practicalExamples.join('; ')}
Chapters:\n${chaptersText}
Source Notes: ${episode.plan.sourceNotes.join('; ')}
Transcript:\n${transcriptText}
Conclusion: ${episode.conclusion}

Listener Question: "${sanitizeText(question)}"

Rules:
- Answer clearly and helpfully, grounded ONLY in the episode transcript, facts, chapters, and source notes above.
- If the listener asks something NOT covered in this episode, explicitly state that it wasn't covered in this episode rather than inventing details.
- Cite which chapter or host statement supports your answer when relevant.
- Respond in ${episode.plan.language} (or match the user's question language if they asked in English).`;

  const res = await generateTextWithFallback(
    {
      contents: prompt,
      config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
    },
    { retries: 1, timeoutMs: 25000 }
  );

  const groundedSources = episode.plan.groundingUrls.map((g) => g.title);
  return {
    answer: res.text || 'I could not generate an answer from the episode transcript.',
    groundedSources,
  };
}

export async function runVoicePreview(input: {
  speaker: 'Riya' | 'Arjun';
  language: PodcastLanguage;
  voiceConfig: HostVoiceConfig;
  sampleText?: string;
}): Promise<{ audioBase64: string; mimeType: string; sampleTextUsed: string; note?: string }> {
  getGeminiClient();
  const defaultLines: Record<PodcastLanguage, { Riya: string; Arjun: string }> = {
    English: {
      Riya: 'Okay, listen to how wild this is — a single guitar string isn’t just playing one note, it’s actually shimmering with dozens of hidden overtones at once!',
      Arjun: 'Wait, seriously? So that warm glow you hear on a late-night acoustic track is basically all those tiny harmonics stacking together naturally.',
    },
    Hinglish: {
      Riya: 'Suno na, ek simple acoustic guitar string sirf ek note nahi bajati — uske saath itne saare subtle overtones ek saath ring karte hain!',
      Arjun: 'Wait, matlab raat ke chill acoustic track mein jo woh warm feel aata hai, woh literally unhi harmonics ka magic hota hai!',
    },
    Tanglish: {
      Riya: 'Seri paaru, oru chinna guitar string-la kooda oru note mattum illa — neraiya subtle overtones onna serndhu andha warm feel-a tharudhu!',
      Arjun: 'Aama la! Late-night acoustic song kekkum bodhu oru chill glow varudhe, athukku pinnadi ivlo sweet acoustic science irukka!',
    },
    Tamil: {
      Riya: 'Cozyland Studio-க்கு அன்புடன் வரவேற்கிறோம்! இன்னைக்கு இசையின் நாதமும் தாளமும் எப்படி உருவாகிறது என்பதை ரொம்ப எளிமையா பேசப் போறோம்.',
      Arjun: 'ஆமா, ஒரே ஸ்வரம் வீணையிலயும் பியானோவிலயும் ஏன் வெவ்வேறு உணர்வைத் தருதுனு தெரிஞ்சுக்கலாம்!',
    },
    Hindi: {
      Riya: 'कोज़ीलैंड स्टूडियो में आपका स्वागत है! आज हम संगीत के सुर, ताल और ध्वनि तरंगों को बेहद आसान भाषा में समझेंगे।',
      Arjun: 'वाह, यानी एक ही स्वर अलग-अलग वाद्ययंत्रों पर इतना अलग क्यों सुनाई देता है, आज यही राज़ खुलेगा!',
    },
    Telugu: {
      Riya: 'కోజీల్యాండ్ స్టూడియోకి స్వాగతం! ఈరోజు మనం సంగీతంలోని రాగాలు, తాళం మరియు శబ్ద తరంగాల గురించి తెలుసుకుందాం.',
      Arjun: 'అవును, ఒకే స్వరం వివిధ వాయిద్యాలలో ఎందుకు భిన్నంగా వినిపిస్తుందో చాలా ఆసక్తికరంగా తెలుసుకుందాం!',
    },
    Bengali: {
      Riya: 'কোজিল্যান্ড স্টুডিওতে স্বাগতম! আজ আমরা সুর, ছন্দ আর বাদ্যযন্ত্রের ধ্বনি বিজ্ঞান খুব সহজভাবে আলোচনা করব।',
      Arjun: 'দারুণ! একই সুর পিয়ানো আর গিটারে কেন এত আলাদা শোনায়, চলো আজ সেটাই বুঝে নিই!',
    },
    Marathi: {
      Riya: 'कोझीलँड स्टुडिओमध्ये तुमचे स्वागत आहे! आज आपण संगीतातील सूर, ताल आणि ध्वनी लहरी सोप्या शब्दांत समजून घेणार आहोत.',
      Arjun: 'मस्तच! एकच स्वर वेगवेगळ्या वाद्यांवर इतका वेगळा का ऐकू येतो, हे आज आपण पाहूया!',
    },
    Kannada: {
      Riya: 'ಕೋಜಿಲ್ಯಾಂಡ್ ಸ್ಟುಡಿಯೋಗೆ ಸ್ವಾಗತ! ಇಂದು ನಾವು ಸಂಗೀತದ ಸ್ವರ, ತಾಳ ಮತ್ತು ಧ್ವನಿ ತರಂಗಗಳನ್ನು ಸರಳವಾಗಿ ತಿಳಿದುಕೊಳ್ಳೋಣ.',
      Arjun: 'ಹೌದು, ಒಂದೇ ಸ್ವರ ಬೇರೆ ಬೇರೆ ವಾದ್ಯಗಳಲ್ಲಿ ಯಾಕೆ ವಿಭಿನ್ನವಾಗಿ ಕೇಳಿಸುತ್ತದೆ ಅನ್ನೋದು ತುಂಬಾ ಕುತೂಹಲಕಾರಿ!',
    },
    Malayalam: {
      Riya: 'കോസിലാൻഡ് സ്റ്റുഡിയോയിലേക്ക് സ്വാഗതം! ഇന്ന് നമുക്ക് സംഗീതത്തിലെ താളവും സ്വരങ്ങളും ശബ്ദതരംഗങ്ങളും ലളിതമായി സംസാരിക്കാം.',
      Arjun: 'ശരിയാണ്, ഒരേ സ്വരം ഓരോ വാദ്യോപകരണത്തിലും ഇത്ര വ്യത്യസ്തമായി കേൾക്കുന്നത് എന്തുകൊണ്ടാണെന്ന് നോക്കാം!',
    },
    Gujarati: {
      Riya: 'કોઝીલેન્ડ સ્ટુડિયોમાં તમારું સ્વાગત છે! આજે આપણે સંગીતના સૂર, તાલ અને ધ્વનિ તરંગો સરળ ભાષામાં સમજીશું.',
      Arjun: 'ખરેખર મજા આવશે! એક જ સૂર અલગ-અલગ વાદ્યો પર આટલો અલગ કેમ સંભળાય છે તે આજે જાણીએ!',
    },
    Punjabi: {
      Riya: 'ਕੋਜ਼ੀਲੈਂਡ ਸਟੂਡੀਓ ਵਿੱਚ ਤੁਹਾਡਾ ਸੁਆਗਤ ਹੈ! ਅੱਜ ਅਸੀਂ ਸੰਗੀਤ ਦੇ ਸੁਰ, ਤਾਲ ਅਤੇ ਆਵਾਜ਼ ਦੀਆਂ ਲਹਿਰਾਂ ਨੂੰ ਸੌਖੇ ਤਰੀਕੇ ਨਾਲ ਸਮਝਾਂਗੇ।',
      Arjun: 'ਬਿਲਕੁਲ! ਇੱਕੋ ਸੁਰ ਵੱਖ-ਵੱਖ ਸਾਜ਼ਾਂ ਤੇ ਇੰਨਾ ਵੱਖਰਾ ਕਿਉਂ ਲੱਗਦਾ ਹੈ, ਅੱਜ ਇਸ ਬਾਰੇ ਗੱਲ ਕਰਾਂਗੇ!',
    },
    Odia: {
      Riya: 'କୋଜିଲ୍ୟାଣ୍ଡ ଷ୍ଟୁଡିଓକୁ ସ୍ୱାଗତ! ଆଜି ଆମେ ସଙ୍ଗୀତର ସ୍ୱର, ତାଳ ଏବଂ ଧ୍ୱନି ତରଙ୍ଗକୁ ସହଜ ଭାଷାରେ ଆଲୋଚନା କରିବା।',
      Arjun: 'ବଢ଼ିଆ! ଗୋଟିଏ ସ୍ୱର ଭିନ୍ନ ଭିନ୍ନ ବାଦ୍ୟଯନ୍ତ୍ରରେ କାହିଁକି ଅଲଗା ଶୁଣାଯାଏ, ଆଜି ତାହା ଜାଣିବା!',
    },
    Urdu: {
      Riya: 'کوزی لینڈ اسٹوڈیو میں خوش آمدید! آج ہم موسیقی کے سر، تال اور آواز کی لہروں کو آسان انداز میں سمجھیں گے۔',
      Arjun: 'واہ، یعنی ایک ہی سر مختلف سازوں پر اتنا الگ کیوں سنائی دیتا ہے، آج ہم اس کی سائنس جانیں گے!',
    },
    Assamese: {
      Riya: 'কজীলেণ্ড ষ্টুডিঅলৈ স্বাগতম! আজি আমি সংগীতৰ সুৰ, তাল আৰু শব্দ তৰংগ সহজকৈ আলোচনা কৰিম।',
      Arjun: 'বঢ়িয়া! একেটা সুৰেই বিভিন্ন বাদ্যযন্ত্ৰত কিয় বেলেগ বেলেগ শুনা যায়, আজি তাকেই বুজি লওঁ আহক!',
    },
  };

  const text =
    input.sampleText && input.sampleText.trim().length > 0
      ? sanitizeText(input.sampleText)
      : defaultLines[input.language]?.[input.speaker] || defaultLines.English[input.speaker];

  const { pcm } = await synthesizeSingleTurnSpeech(
    {
      speaker: input.speaker,
      text,
      emotionCue: input.speaker === 'Riya' ? 'warm, bright, slightly playful' : 'chill, smooth, relaxed, witty',
    },
    input.language,
    input.voiceConfig
  );
  const normalizedWav = buildWavFile(pcm, TARGET_SAMPLE_RATE, 1, 16);

  return {
    audioBase64: normalizedWav.toString('base64'),
    mimeType: 'audio/wav',
    sampleTextUsed: text,
    note:
      input.language === 'Tanglish'
        ? 'Tanglish uses Romanized Tamil + English with Gemini studio voice pronunciation guidance; occasional regional word stress may lean slightly English-accented.'
        : undefined,
  };
}

export async function analyzeAuthorizedVoiceSample(input: {
  audioBuffer: Buffer;
  mimeType: string;
  assignedHost: 'Riya' | 'Arjun';
}): Promise<{
  transcript: string;
  recommendedVoiceName: 'Kore' | 'Zephyr' | 'Puck' | 'Charon' | 'Fenrir';
  calibrationSummary: string;
  calibrationNote: string;
  recommendedEnergy: 'Relaxed' | 'Warm' | 'Upbeat' | 'High-Energy';
  recommendedSpeed: number;
}> {
  const ai = getGeminiClient();
  const base64Audio = input.audioBuffer.toString('base64');

  const transcribeRes = await withRetry(
    () =>
      ai.models.generateContent({
        model: MODELS.TRANSCRIBE,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: input.mimeType,
                data: base64Audio,
              },
            },
            {
              text: 'Transcribe this short voice sample accurately.',
            },
          ],
        },
      }),
    { retries: 1, timeoutMs: 25000 }
  );

  const transcript = transcribeRes.text?.trim() || 'Sample speech recognized';

  const analysisRes = await generateTextWithFallback(
    {
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: input.mimeType,
              data: base64Audio,
            },
          },
          {
            text: `Listen to this authorized voice sample for podcast host "${input.assignedHost}".
Map its vocal pitch register, warmth, energy, and speaking pace to the closest available Gemini studio voice from:
- Kore (Warm Alto: clear, expressive, nurturing)
- Zephyr (Bright Soprano: crisp, upbeat, articulate)
- Puck (Dynamic Tenor: curious, agile, engaging)
- Charon (Deep Baritone: grounded, resonant, calm)
- Fenrir (Rich Mid-Low: storytelling, vivid, bold)

Return JSON with recommendedVoiceName, calibrationSummary, calibrationNote, recommendedEnergy, and recommendedSpeed (0.88 to 1.15).`,
          },
        ],
      },
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            recommendedVoiceName: {
              type: Type.STRING,
              enum: ['Kore', 'Zephyr', 'Puck', 'Charon', 'Fenrir'],
            },
            calibrationSummary: { type: Type.STRING },
            calibrationNote: { type: Type.STRING },
            recommendedEnergy: {
              type: Type.STRING,
              enum: ['Relaxed', 'Warm', 'Upbeat', 'High-Energy'],
            },
            recommendedSpeed: { type: Type.NUMBER },
          },
          required: [
            'recommendedVoiceName',
            'calibrationSummary',
            'calibrationNote',
            'recommendedEnergy',
            'recommendedSpeed',
          ],
        },
      },
    },
    { retries: 1, timeoutMs: 25000 }
  );

  const parsed = parseGeminiJson<{
    recommendedVoiceName?: 'Kore' | 'Zephyr' | 'Puck' | 'Charon' | 'Fenrir';
    calibrationSummary?: string;
    calibrationNote?: string;
    recommendedEnergy?: 'Relaxed' | 'Warm' | 'Upbeat' | 'High-Energy';
    recommendedSpeed?: number;
  }>(analysisRes.text);

  return {
    transcript,
    recommendedVoiceName: parsed.recommendedVoiceName || (input.assignedHost === 'Riya' ? 'Kore' : 'Charon'),
    calibrationSummary:
      parsed.calibrationSummary ||
      'Analyzed vocal cadence, warmth, and pacing to match the closest Gemini studio voice.',
    calibrationNote: parsed.calibrationNote || 'Balanced warm conversational cadence',
    recommendedEnergy: parsed.recommendedEnergy || 'Warm',
    recommendedSpeed: Math.max(0.85, Math.min(1.2, Number(parsed.recommendedSpeed) || 1.0)),
  };
}

/**
 * Audio Voice Lab — Multimodal Audio Understanding:
 * Classifies speech vs music vs instrumental vs mixed, transcribes REAL speech without
 * hallucinating speech in instrumental music, detects language & segments, and provides
 * honestly bounded musical analysis when music/instrumental audio is detected.
 */
export async function analyzeUploadedAudioLab(input: {
  audioBuffer: Buffer;
  mimeType: string;
}): Promise<{
  classification: AudioClassification;
  detectedLanguage: string;
  transcript: string;
  segments: AudioSegmentDetail[];
  musicProfile?: MusicProfileAnalysis;
  limitationsNote?: string;
}> {
  const ai = getGeminiClient();
  const base64Audio = input.audioBuffer.toString('base64');

  const analysisRes = await generateTextWithFallback(
    {
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: input.mimeType,
              data: base64Audio,
            },
          },
          {
            text: `Carefully listen to this uploaded audio file and analyze it honestly.
RULES:
1. Classify accurately as: "speech" (spoken dialogue/monologue), "instrumental" (pure music/instruments, NO vocals/speech), "music" (sung vocals + music), "mixed" (speech + music), or "other".
2. CRITICAL ANTI-HALLUCINATION RULE: If the audio is pure instrumental or contains NO clear spoken words, set "transcript" to "" (empty string) and "segments" to []. NEVER invent spoken words in instrumental music!
3. If spoken or sung words exist, transcribe them faithfully in "transcript" and break into speaker/pause "segments".
4. If classification is "music", "instrumental", or "mixed", populate "musicProfile" honestly (styleOrTradition, moodAndFeel, perceivedInstruments, tempoImpression like "slow ~65-75 feel" or "moderate", harmonicSummary, commentaryBrief, honestLimitationsNote noting Gemini listening gives qualitative acoustic impressions rather than beat-exact DSP BPM/pitch tuner measurement).`,
          },
        ],
      },
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            classification: {
              type: Type.STRING,
              enum: ['speech', 'music', 'instrumental', 'mixed', 'other'],
            },
            detectedLanguage: { type: Type.STRING },
            transcript: { type: Type.STRING },
            segments: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING },
                  speakerLabel: { type: Type.STRING },
                  text: { type: Type.STRING },
                  startSec: { type: Type.NUMBER },
                  endSec: { type: Type.NUMBER },
                  pauseAfterSec: { type: Type.NUMBER },
                },
                required: ['id', 'speakerLabel', 'text'],
              },
            },
            musicProfile: {
              type: Type.OBJECT,
              properties: {
                isMusicOrInstrumental: { type: Type.BOOLEAN },
                styleOrTradition: { type: Type.STRING },
                moodAndFeel: { type: Type.STRING },
                perceivedInstruments: { type: Type.ARRAY, items: { type: Type.STRING } },
                tempoImpression: { type: Type.STRING },
                harmonicSummary: { type: Type.STRING },
                commentaryBrief: { type: Type.STRING },
                honestLimitationsNote: { type: Type.STRING },
              },
              required: [
                'isMusicOrInstrumental',
                'styleOrTradition',
                'moodAndFeel',
                'perceivedInstruments',
                'tempoImpression',
                'harmonicSummary',
                'commentaryBrief',
                'honestLimitationsNote',
              ],
            },
            limitationsNote: { type: Type.STRING },
          },
          required: ['classification', 'detectedLanguage', 'transcript', 'segments'],
        },
      },
    },
    { retries: 1, timeoutMs: 45000 }
  );

  const parsed = parseGeminiJson<{
    classification?: AudioClassification;
    detectedLanguage?: string;
    transcript?: string;
    segments?: AudioSegmentDetail[];
    musicProfile?: MusicProfileAnalysis;
    limitationsNote?: string;
  }>(analysisRes.text);

  const classification: AudioClassification = parsed.classification || 'speech';
  let transcript = (parsed.transcript || '').trim();

  // Secondary verification with dedicated transcription model ONLY when speech/vocals/mixed detected
  if (
    (classification === 'speech' || classification === 'mixed' || classification === 'music') &&
    transcript.length < 4
  ) {
    try {
      const trRes = await withRetry(
        () =>
          ai.models.generateContent({
            model: MODELS.TRANSCRIBE,
            contents: {
              parts: [
                { inlineData: { mimeType: input.mimeType, data: base64Audio } },
                {
                  text: 'Transcribe ONLY clearly audible spoken words. If there is only instrumental music or silence with no intelligible speech, reply strictly with NONE.',
                },
              ],
            },
          }),
        { retries: 1, timeoutMs: 25000 }
      );
      const t = (trRes.text || '').trim();
      if (t && t.toUpperCase() !== 'NONE') {
        transcript = t;
      }
    } catch {
      // Keep primary result
    }
  }

  return {
    classification,
    detectedLanguage: parsed.detectedLanguage || (classification === 'instrumental' ? 'Instrumental (No speech)' : 'Unknown'),
    transcript: classification === 'instrumental' ? '' : transcript,
    segments: classification === 'instrumental' ? [] : parsed.segments || [],
    musicProfile: parsed.musicProfile,
    limitationsNote:
      parsed.limitationsNote ||
      (classification === 'instrumental'
        ? 'Instrumental audio contains no spoken transcript. You can analyze its musical character and generate Cozyland host commentary to play alongside it.'
        : undefined),
  };
}

export async function translateAudioLabText(input: {
  text: string;
  targetLanguage: PodcastLanguage;
}): Promise<{ translatedText: string }> {
  getGeminiClient();
  const langRule = LANGUAGE_GUIDANCE[input.targetLanguage];
  const res = await generateTextWithFallback(
    {
      contents: `Translate and naturally adapt the following spoken transcript into ${input.targetLanguage}.
Language rules: ${langRule}
Preserve musical terminology accurately and return ONLY the translated spoken text with no labels or commentary.

Source text:
"${sanitizeText(input.text)}"`,
      config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
    },
    { retries: 1, timeoutMs: 25000 }
  );

  return {
    translatedText: res.text?.trim() || input.text,
  };
}

export async function synthesizeAudioLabSpeech(input: {
  text: string;
  language: PodcastLanguage;
  voiceConfig: HostVoiceConfig;
  speakerLabel: 'Riya' | 'Arjun';
}): Promise<{ wavBuffer: Buffer; durationSec: number }> {
  const cleanText = sanitizeText(input.text);
  const { pcm } = await synthesizeSingleTurnSpeech(
    {
      speaker: input.speakerLabel,
      text: cleanText,
      emotionCue: 'clear studio narration',
    },
    input.language,
    input.voiceConfig
  );
  const wavBuffer = buildWavFile(pcm, TARGET_SAMPLE_RATE, 1, 16);
  const durationSec = Number((pcm.length / TTS_BYTES_PER_SEC).toFixed(2));
  return { wavBuffer, durationSec };
}

export async function generateMusicCommentaryTrack(input: {
  musicProfile: MusicProfileAnalysis;
  language: PodcastLanguage;
  focusNote?: string;
  voiceConfig: { Riya: HostVoiceConfig; Arjun: HostVoiceConfig };
}): Promise<{
  dialogue: DialogueTurn[];
  wavBuffer: Buffer;
  durationSec: number;
}> {
  getGeminiClient();
  const langRule = LANGUAGE_GUIDANCE[input.language];
  const res = await generateTextWithFallback(
    {
      contents: `Write a lively, short 6-turn Cozyland Studio commentary script by Riya and Arjun reacting to an uploaded piece of music with these observed characteristics:
Style/Tradition: ${input.musicProfile.styleOrTradition}
Mood & Feel: ${input.musicProfile.moodAndFeel}
Perceived Instruments: ${input.musicProfile.perceivedInstruments.join(', ')}
Tempo Impression: ${input.musicProfile.tempoImpression}
Harmonic Summary: ${input.musicProfile.harmonicSummary}
Brief: ${input.musicProfile.commentaryBrief}
${input.focusNote ? `User Focus Request: ${sanitizeText(input.focusNote)}` : ''}

Language: ${input.language} (${langRule})
Rules:
- Alternate between Riya and Arjun (6 turns, ~30–40 words each).
- Never address self by own name, never invent exact BPM or unsupported key signatures not verified above.
- Pure spoken prose in ${input.language}.`,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            turns: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  speaker: { type: Type.STRING, enum: ['Riya', 'Arjun'] },
                  emotionCue: { type: Type.STRING },
                  text: { type: Type.STRING },
                },
                required: ['speaker', 'emotionCue', 'text'],
              },
            },
          },
          required: ['turns'],
        },
      },
    },
    { retries: 1, timeoutMs: 35000 }
  );

  const parsed = parseGeminiJson<{
    turns?: Array<{ speaker?: string; emotionCue?: string; text?: string }>;
  }>(res.text);
  const dummyChapter: EpisodeChapter[] = [
    { id: 'ch-1', title: 'Track Commentary', summary: '', startTimeSec: 0, endTimeSec: 0 },
  ];
  const { turns } = sanitizeDialogueTurns(
    (parsed.turns || []).map((t) => ({ ...t, chapterId: 'ch-1' })),
    dummyChapter
  );
  if (turns.length === 0) {
    throw new Error('Could not generate commentary script.');
  }

  const pcm = await synthesizeChapterAudio(turns, input.language, input.voiceConfig);
  const wavBuffer = buildWavFile(pcm, 24000, 1, 16);
  const durationSec = Number((pcm.length / 48000).toFixed(2));

  return { dialogue: turns, wavBuffer, durationSec };
}

export function createNewEpisodeShell(input: {
  ownerUid?: string;
  topicInput: string;
  referenceUrl?: string;
  plan: EpisodePlan;
  dialogue: DialogueTurn[];
  conclusion: string;
  qcReport: QualityControlReport;
  coverSpec: CoverArtSpec;
  voiceConfig: { Riya: HostVoiceConfig; Arjun: HostVoiceConfig };
}): Episode {
  const now = new Date().toISOString();
  return {
    id: `ep-${crypto.randomUUID().slice(0, 10)}`,
    ownerUid: input.ownerUid,
    topicInput: input.topicInput,
    referenceUrl: input.referenceUrl,
    createdAt: now,
    updatedAt: now,
    plan: input.plan,
    dialogue: input.dialogue,
    conclusion: input.conclusion,
    qcReport: input.qcReport,
    coverSpec: input.coverSpec,
    totalDurationSec: 0,
    audioProvider: 'none',
    voiceConfig: input.voiceConfig,
    chatHistory: [],
  };
}
