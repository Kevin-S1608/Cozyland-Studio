export const SUPPORTED_LANGUAGES = [
  'English',
  'Hinglish',
  'Tanglish',
  'Hindi',
  'Tamil',
  'Telugu',
  'Bengali',
  'Marathi',
  'Kannada',
  'Malayalam',
  'Gujarati',
  'Punjabi',
  'Odia',
  'Urdu',
  'Assamese',
] as const;

export type PodcastLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const PODCAST_DURATIONS = ['short', 'medium', 'long'] as const;
export type PodcastDuration = (typeof PODCAST_DURATIONS)[number];

export const PODCAST_STYLES = [
  'Educational',
  'Conversational',
  'Professional',
  'Storytelling',
  'Technical deep dive',
  'Beginner friendly',
  'News and analysis',
  'Interview style',
] as const;
export type PodcastStyle = (typeof PODCAST_STYLES)[number];

export const GEMINI_VOICE_NAMES = [
  'Kore',
  'Zephyr',
  'Puck',
  'Charon',
  'Fenrir',
] as const;
export type GeminiVoiceName = (typeof GEMINI_VOICE_NAMES)[number];

export interface GeminiVoiceCatalogEntry {
  name: GeminiVoiceName;
  label: string;
  register: string;
  timbre: string;
  recommendedFor: 'Riya' | 'Arjun' | 'Either';
  description: string;
}

export const GEMINI_VOICE_CATALOG: GeminiVoiceCatalogEntry[] = [
  {
    name: 'Kore',
    label: 'Kore',
    register: 'Warm Alto',
    timbre: 'Warm, bright, expressive, clear',
    recommendedFor: 'Riya',
    description: 'Relaxed, expressive feminine studio voice suited for warm, playful modern music hosting.',
  },
  {
    name: 'Zephyr',
    label: 'Zephyr',
    register: 'Bright Soprano',
    timbre: 'Bright, crisp, playful, upbeat',
    recommendedFor: 'Riya',
    description: 'Light, energetic conversational cadence with clear diction for lively storytelling.',
  },
  {
    name: 'Charon',
    label: 'Charon',
    register: 'Deep Baritone',
    timbre: 'Smooth, deeper, calm, grounded',
    recommendedFor: 'Arjun',
    description: 'Naturally deeper, smooth, relaxed masculine presence with effortless chill co-host energy.',
  },
  {
    name: 'Fenrir',
    label: 'Fenrir',
    register: 'Rich Mid-Low',
    timbre: 'Warm, mid-low, witty, expressive',
    recommendedFor: 'Arjun',
    description: 'Smooth mid-low storytelling timbre with engaging conversational warmth and presence.',
  },
  {
    name: 'Puck',
    label: 'Puck',
    register: 'Dynamic Tenor',
    timbre: 'Curious, agile, witty, engaging',
    recommendedFor: 'Arjun',
    description: 'Lively co-host cadence suited for quick banter, curious follow-ups, and playful reactions.',
  },
];

export type ExpressivenessLevel = 'Calm' | 'Balanced' | 'Expressive' | 'Dramatic';
export type EnergyLevel = 'Relaxed' | 'Warm' | 'Upbeat' | 'High-Energy';
export type VoiceDeliveryStyle =
  | 'Conversational'
  | 'Storyteller'
  | 'Journalist'
  | 'Educator'
  | 'Tech Analyst';
export type PauseStyle = 'Tight' | 'Natural' | 'Thoughtful';

export interface HostVoiceConfig {
  voiceName: GeminiVoiceName;
  speed: number; // 0.85 to 1.25
  expressiveness: ExpressivenessLevel;
  energy: EnergyLevel;
  deliveryStyle: VoiceDeliveryStyle;
  pauseStyle?: PauseStyle;
  pronunciationHint?: string;
  customProfileId?: string;
  calibrationNote?: string;
}

export interface VoiceProfile {
  id: string;
  ownerUid?: string;
  name: string;
  assignedHost: 'Riya' | 'Arjun';
  config: HostVoiceConfig;
  isCustomCalibrated: boolean;
  calibrationSummary?: string;
  consentConfirmed?: boolean;
  sampleDurationSec?: number;
  createdAt: string;
  updatedAt?: string;
}

export interface EpisodeChapter {
  id: string;
  title: string;
  summary: string;
  startTimeSec: number;
  endTimeSec: number;
}

export interface EpisodePlan {
  title: string;
  subtitle: string;
  topicOverview: string;
  audienceLevel: string;
  language: PodcastLanguage;
  style: PodcastStyle;
  duration: PodcastDuration;
  introduction: string;
  chapters: EpisodeChapter[];
  keyFacts: string[];
  practicalExamples: string[];
  interestingQuestions: string[];
  sourceNotes: string[];
  groundingUrls: Array<{ title: string; uri: string }>;
}

export interface DialogueTurn {
  id: string;
  index: number;
  speaker: 'Riya' | 'Arjun';
  text: string;
  chapterId: string;
  emotionCue: string;
  startTimeSec: number;
  endTimeSec: number;
  durationSec: number;
  audioStatus: 'pending' | 'ready' | 'error' | 'fallback';
  errorMessage?: string;
}

export interface DailyQuotaStatus {
  used: number;
  limit: number;
  remaining: number;
  resetAtUtc: string;
}

export interface UserDailyUsageSummary {
  dateKeyUtc: string;
  timezone: 'UTC';
  resetAtUtc: string;
  podcast: DailyQuotaStatus;
  audio: DailyQuotaStatus;
  failedAudioEpisodeIds: string[];
}

export interface CoverArtSpec {
  palette: [string, string, string];
  motif: 'waves' | 'neural' | 'orbit' | 'prism' | 'bio' | 'network' | 'architecture' | 'pulse';
  badgeLabel: string;
  subtitleLine: string;
  visualStyle: 'vibrant' | 'editorial' | 'neon' | 'minimal';
}

export interface QualityControlReport {
  passed: boolean;
  factualConsistencyNote: string;
  languageNaturalnessNote: string;
  speakerBalanceOk: boolean;
  conclusionComplete: boolean;
  adjustmentsApplied: string[];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  groundedSources?: string[];
}

export interface Episode {
  id: string;
  ownerUid?: string;
  topicInput: string;
  referenceUrl?: string;
  createdAt: string;
  updatedAt: string;
  plan: EpisodePlan;
  dialogue: DialogueTurn[];
  conclusion: string;
  qcReport: QualityControlReport;
  coverSpec: CoverArtSpec;
  coverImageDataUrl?: string;
  audioUrl?: string;
  totalDurationSec: number;
  audioProvider: 'gemini-tts' | 'user-upload' | 'browser-fallback' | 'none';
  voiceConfig: {
    Riya: HostVoiceConfig;
    Arjun: HostVoiceConfig;
  };
  chatHistory: ChatMessage[];
}

export type AudioClassification = 'speech' | 'music' | 'instrumental' | 'mixed' | 'other';

export interface AudioSegmentDetail {
  id: string;
  speakerLabel: string;
  text: string;
  startSec?: number;
  endSec?: number;
  pauseAfterSec?: number;
}

export interface MusicProfileAnalysis {
  isMusicOrInstrumental: boolean;
  styleOrTradition: string;
  moodAndFeel: string;
  perceivedInstruments: string[];
  tempoImpression: string;
  harmonicSummary: string;
  commentaryBrief: string;
  honestLimitationsNote: string;
}

export interface AudioLabAnalysisResult {
  id: string;
  ownerUid?: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  classification: AudioClassification;
  detectedLanguage: string;
  transcript: string;
  segments: AudioSegmentDetail[];
  musicProfile?: MusicProfileAnalysis;
  limitationsNote?: string;
  originalAudioUrl: string;
  generatedAudioUrl?: string;
  translatedLanguage?: PodcastLanguage;
  translatedText?: string;
  createdAt: string;
}

export type PipelineStageId =
  | 'understanding'
  | 'planning'
  | 'writing'
  | 'quality_control'
  | 'cover_art'
  | 'audio_hosts'
  | 'audio_combining'
  | 'finalizing';

export interface GenerationProgressEvent {
  type:
    | 'stage'
    | 'plan'
    | 'dialogue_line'
    | 'qc_report'
    | 'cover_spec'
    | 'audio_progress'
    | 'done'
    | 'error';
  stage?: PipelineStageId;
  message?: string;
  plan?: EpisodePlan;
  turn?: DialogueTurn;
  turns?: DialogueTurn[];
  conclusion?: string;
  qcReport?: QualityControlReport;
  coverSpec?: CoverArtSpec;
  completedSegments?: number;
  totalSegments?: number;
  episode?: Episode;
  usage?: UserDailyUsageSummary;
  error?: string;
  code?: string;
}
