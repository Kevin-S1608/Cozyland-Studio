import {
  type DialogueTurn,
  type EnergyLevel,
  type ExpressivenessLevel,
  GEMINI_VOICE_NAMES,
  type GeminiVoiceName,
  type HostVoiceConfig,
  type PauseStyle,
  type VoiceDeliveryStyle,
} from '../types/podcast.ts';

export const DEFAULT_HOST_VOICE_CONFIG: { Riya: HostVoiceConfig; Arjun: HostVoiceConfig } = {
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

const VALID_VOICE_SET = new Set<string>(GEMINI_VOICE_NAMES);
const VALID_EXPRESSIVENESS = new Set<ExpressivenessLevel>(['Calm', 'Balanced', 'Expressive', 'Dramatic']);
const VALID_ENERGY = new Set<EnergyLevel>(['Relaxed', 'Warm', 'Upbeat', 'High-Energy']);
const VALID_DELIVERY = new Set<VoiceDeliveryStyle>([
  'Conversational',
  'Storyteller',
  'Journalist',
  'Educator',
  'Tech Analyst',
]);
const VALID_PAUSE = new Set<PauseStyle>(['Tight', 'Natural', 'Thoughtful']);

export function normalizeHostVoiceConfig(
  speaker: 'Riya' | 'Arjun',
  raw?: Partial<HostVoiceConfig> | null
): HostVoiceConfig {
  const fallback = DEFAULT_HOST_VOICE_CONFIG[speaker];
  if (!raw || typeof raw !== 'object') {
    return { ...fallback };
  }

  const voiceName: GeminiVoiceName =
    typeof raw.voiceName === 'string' && VALID_VOICE_SET.has(raw.voiceName)
      ? (raw.voiceName as GeminiVoiceName)
      : fallback.voiceName;

  const parsedSpeed = Number(raw.speed);
  const speed =
    Number.isFinite(parsedSpeed) && parsedSpeed >= 0.75 && parsedSpeed <= 1.35
      ? Number(parsedSpeed.toFixed(2))
      : fallback.speed;

  return {
    voiceName,
    speed,
    expressiveness:
      raw.expressiveness && VALID_EXPRESSIVENESS.has(raw.expressiveness)
        ? raw.expressiveness
        : fallback.expressiveness,
    energy: raw.energy && VALID_ENERGY.has(raw.energy) ? raw.energy : fallback.energy,
    deliveryStyle:
      raw.deliveryStyle && VALID_DELIVERY.has(raw.deliveryStyle)
        ? raw.deliveryStyle
        : fallback.deliveryStyle,
    pauseStyle:
      raw.pauseStyle && VALID_PAUSE.has(raw.pauseStyle) ? raw.pauseStyle : fallback.pauseStyle,
    pronunciationHint:
      typeof raw.pronunciationHint === 'string' && raw.pronunciationHint.trim()
        ? raw.pronunciationHint.trim().slice(0, 240)
        : undefined,
    customProfileId:
      typeof raw.customProfileId === 'string' && raw.customProfileId.trim()
        ? raw.customProfileId.trim().slice(0, 120)
        : undefined,
    calibrationNote:
      typeof raw.calibrationNote === 'string' && raw.calibrationNote.trim()
        ? raw.calibrationNote.trim().slice(0, 400)
        : undefined,
  };
}

export function normalizeHostVoicePair(raw?: {
  Riya?: Partial<HostVoiceConfig> | null;
  Arjun?: Partial<HostVoiceConfig> | null;
} | null): { Riya: HostVoiceConfig; Arjun: HostVoiceConfig } {
  return {
    Riya: normalizeHostVoiceConfig('Riya', raw?.Riya),
    Arjun: normalizeHostVoiceConfig('Arjun', raw?.Arjun),
  };
}

export function findActiveTurnAtTime(
  dialogue: DialogueTurn[],
  currentTimeSec: number
): DialogueTurn | undefined {
  if (!dialogue.length) return undefined;
  const hasTimedAudio = dialogue.some((t) => t.endTimeSec > 0 || t.durationSec > 0);
  if (!hasTimedAudio) return undefined;

  const exact = dialogue.find(
    (t) => t.endTimeSec > t.startTimeSec && currentTimeSec >= t.startTimeSec && currentTimeSec < t.endTimeSec
  );
  if (exact) return exact;

  // During inter-turn pauses or at exact boundaries, highlight the latest timed turn that has started
  for (let i = dialogue.length - 1; i >= 0; i--) {
    if (dialogue[i].endTimeSec > 0 && currentTimeSec >= dialogue[i].startTimeSec) {
      return dialogue[i];
    }
  }
  return dialogue.find((t) => t.endTimeSec > 0) || dialogue[0];
}
