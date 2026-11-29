import { GoogleGenAI } from '@google/genai';

export const MODELS = {
  TEXT: 'gemini-4-hydrogen',
  TEXT_FALLBACK: 'gemini-3.1-flash-lite',
  TTS_PODCAST: 'gemini-3.8-flash-tts',
  TTS_PREVIEW: 'gemini-3.8-flash-lite-tts',
  TRANSCRIBE: 'gemini-3.5-transcribe',
} as const;

let cachedClient: GoogleGenAI | null = null;
let cachedTtsClient: GoogleGenAI | null = null;

function requireGeminiApiKey(): string {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const err = new Error(
      'GEMINI_API_KEY is not configured. Add your Gemini API key in Settings > Secrets.'
    ) as Error & { statusCode?: number; code?: string };
    err.statusCode = 503;
    err.code = 'MISSING_API_KEY';
    throw err;
  }
  return apiKey;
}

export function getGeminiClient(): GoogleGenAI {
  const apiKey = requireGeminiApiKey();

  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedClient;
}

/**
 * Gemini 3.8 TTS models (`gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts`)
 * require the `v1beta` endpoint for `speechMetadata` and `speechConfig`
 * (including `multiSpeakerVoiceConfig`). @google/genai v3.x defaults to `v1`.
 */
export function getGeminiTtsClient(): GoogleGenAI {
  const apiKey = requireGeminiApiKey();

  if (!cachedTtsClient) {
    cachedTtsClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        apiVersion: 'v1beta',
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedTtsClient;
}

export function isGeminiConfigured(): boolean {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  return Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY');
}

export interface ClassifiedGeminiError {
  statusCode: number;
  code: string;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  quotaScope?: 'per-minute' | 'daily-or-hard' | 'unknown';
  isProjectWideQuota?: boolean;
}

function parseRetryDelayToMs(rawValue: unknown): number | undefined {
  if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue > 0) {
    return rawValue <= 300 ? Math.round(rawValue * 1000) : Math.round(rawValue);
  }
  if (typeof rawValue !== 'string') return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;

  const secMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?$/i);
  if (secMatch) {
    return Math.round(Number(secMatch[1]) * 1000);
  }
  const pureNum = Number(trimmed);
  if (Number.isFinite(pureNum) && pureNum > 0) {
    return Math.round(pureNum * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) return diff;
  }
  return undefined;
}

function extractHeaderValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const v = (headers as { get: (k: string) => string | null }).get(name);
    return v || undefined;
  }
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === target && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

function extractGeminiErrorDetails(err: unknown): {
  statusCode: number;
  rawMessage: string;
  retryAfterMs?: number;
  quotaMetrics: string[];
  hasZeroLimit: boolean;
  hasDailyQuotaSignal: boolean;
  hasPerMinuteSignal: boolean;
} {
  const errObj = (err && typeof err === 'object' ? err : {}) as Record<string, unknown>;
  const nestedErr = (
    errObj.error && typeof errObj.error === 'object' ? errObj.error : {}
  ) as Record<string, unknown>;
  const responseObj = (
    errObj.response && typeof errObj.response === 'object' ? errObj.response : {}
  ) as Record<string, unknown>;

  let rawMessage =
    err instanceof Error
      ? err.message
      : typeof errObj.message === 'string' && errObj.message
      ? errObj.message
      : typeof nestedErr.message === 'string'
      ? nestedErr.message
      : String(err);

  let statusCode = Number(errObj.status || errObj.statusCode || nestedErr.code || responseObj.status || 0);
  let retryAfterMs =
    parseRetryDelayToMs(errObj.retryAfter) ||
    parseRetryDelayToMs(errObj.retryAfterMs) ||
    parseRetryDelayToMs(extractHeaderValue(errObj.headers, 'retry-after')) ||
    parseRetryDelayToMs(extractHeaderValue(responseObj.headers, 'retry-after'));

  const quotaMetrics: string[] = [];
  let hasZeroLimit = false;
  let hasDailyQuotaSignal = false;
  let hasPerMinuteSignal = false;

  const inspectDetails = (details: unknown) => {
    if (!Array.isArray(details)) return;
    for (const d of details) {
      if (!d || typeof d !== 'object') continue;
      const rec = d as Record<string, unknown>;
      if (rec.retryDelay && !retryAfterMs) {
        retryAfterMs = parseRetryDelayToMs(rec.retryDelay);
      }
      if (Array.isArray(rec.violations)) {
        for (const v of rec.violations) {
          if (!v || typeof v !== 'object') continue;
          const vRec = v as Record<string, unknown>;
          const metric = String(vRec.quotaMetric || vRec.quotaId || '');
          if (metric) quotaMetrics.push(metric);
          const qVal = vRec.quotaValue ?? vRec.limit;
          if (qVal !== undefined && Number(qVal) === 0) {
            hasZeroLimit = true;
          }
          if (/per.?day|daily/i.test(metric)) hasDailyQuotaSignal = true;
          if (/per.?minute|rpm|tpm/i.test(metric)) hasPerMinuteSignal = true;
        }
      }
    }
  };

  inspectDetails(errObj.details);
  inspectDetails(nestedErr.details);

  // @google/genai wraps HTTP JSON errors in err.message like: "got status: 429 Too Many Requests. {\"error\":{...}}"
  const firstBrace = rawMessage.indexOf('{');
  const lastBrace = rawMessage.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsedJson = JSON.parse(rawMessage.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
      const inner = (parsedJson.error && typeof parsedJson.error === 'object'
        ? parsedJson.error
        : parsedJson) as Record<string, unknown>;
      if (!statusCode && Number(inner.code)) {
        statusCode = Number(inner.code);
      }
      if (typeof inner.message === 'string' && inner.message.length > 0) {
        rawMessage = inner.message;
      }
      inspectDetails(inner.details);
    } catch {
      // Raw text isn't standalone JSON; fall back to regex parsing below
    }
  }

  if (!retryAfterMs) {
    const inlineRetryMatch = rawMessage.match(
      /(?:please\s+retry\s+in|retry\s+(?:in|after)|try\s+again\s+in)\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:ond)?s?|m|min(?:ute)?s?)/i
    );
    if (inlineRetryMatch) {
      const num = Number(inlineRetryMatch[1]);
      const unit = inlineRetryMatch[2].toLowerCase();
      if (Number.isFinite(num) && num > 0) {
        if (unit.startsWith('ms')) retryAfterMs = Math.round(num);
        else if (unit.startsWith('m')) retryAfterMs = Math.round(num * 60_000);
        else retryAfterMs = Math.round(num * 1000);
      }
    }
  }

  const combinedText = `${rawMessage} ${quotaMetrics.join(' ')}`;
  if (/limit:\s*0\b|"limit"\s*:\s*0\b|"quotaValue"\s*:\s*"0"/i.test(combinedText)) {
    hasZeroLimit = true;
  }
  if (/per.?day|daily\s+quota|requestsperday|generaterequestsperday/i.test(combinedText)) {
    hasDailyQuotaSignal = true;
  }
  if (/per.?minute|requestsperminute|tokensperminute|\b(?:rpm|tpm)\b/i.test(combinedText)) {
    hasPerMinuteSignal = true;
  }

  return {
    statusCode,
    rawMessage,
    retryAfterMs,
    quotaMetrics,
    hasZeroLimit,
    hasDailyQuotaSignal,
    hasPerMinuteSignal,
  };
}

export function classifyGeminiError(err: unknown): ClassifiedGeminiError {
  const errObj = err as { status?: number; statusCode?: number; code?: string; message?: string } | null;
  const details = extractGeminiErrorDetails(err);
  const numericStatus = details.statusCode;
  const raw = details.rawMessage;
  const lower = `${raw} ${String(errObj?.code || '')} ${details.quotaMetrics.join(' ')}`.toLowerCase();

  if (
    errObj?.code === 'MISSING_API_KEY' ||
    lower.includes('missing_api_key') ||
    lower.includes('gemini_api_key is not configured')
  ) {
    return {
      statusCode: 503,
      code: 'MISSING_API_KEY',
      message: 'Gemini API key is not configured on the server. Please set GEMINI_API_KEY in Settings > Secrets.',
      retryable: false,
    };
  }
  if (lower.includes('request cancelled by client') || errObj?.code === 'SYNTHESIS_IN_PROGRESS') {
    if (errObj?.code === 'SYNTHESIS_IN_PROGRESS') {
      return {
        statusCode: 409,
        code: 'SYNTHESIS_IN_PROGRESS',
        message: raw,
        retryable: false,
      };
    }
    return {
      statusCode: 499,
      code: 'REQUEST_CANCELLED',
      message: 'Request cancelled.',
      retryable: false,
    };
  }
  if (
    numericStatus === 401 ||
    lower.includes('api_key_invalid') ||
    lower.includes('invalid api key') ||
    (numericStatus === 400 && lower.includes('api key'))
  ) {
    return {
      statusCode: 400,
      code: 'API_KEY_INVALID',
      message: 'The configured Gemini API key appears invalid. Please verify it in Settings > Secrets.',
      retryable: false,
    };
  }
  if (numericStatus === 403 || lower.includes('permission_denied')) {
    return {
      statusCode: 403,
      code: 'PERMISSION_DENIED',
      message: 'Permission denied by Gemini API. Please check your API key permissions.',
      retryable: false,
    };
  }
  if (numericStatus === 400 || numericStatus === 404 || lower.includes('invalid_argument')) {
    return {
      statusCode: numericStatus || 400,
      code: numericStatus === 404 ? 'MODEL_NOT_FOUND' : 'INVALID_AI_REQUEST',
      message: `AI request rejected: ${raw.slice(0, 260)}`,
      retryable: false,
    };
  }
  if (
    numericStatus === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('429') ||
    lower.includes('quota') ||
    lower.includes('rate limit')
  ) {
    const isHardOrDaily =
      details.hasZeroLimit ||
      (details.hasDailyQuotaSignal && !details.hasPerMinuteSignal) ||
      (/billing|plan and billing/.test(lower) && !details.retryAfterMs && !details.hasPerMinuteSignal);

    const isProjectWideQuota =
      details.hasZeroLimit || /billing|plan and billing|project/.test(lower);

    const quotaScope: ClassifiedGeminiError['quotaScope'] = isHardOrDaily
      ? 'daily-or-hard'
      : details.hasPerMinuteSignal || details.retryAfterMs
      ? 'per-minute'
      : 'unknown';

    const retrySec = details.retryAfterMs ? Math.max(1, Math.ceil(details.retryAfterMs / 1000)) : null;

    const message = isHardOrDaily
      ? 'Gemini API daily or project quota for this model is exhausted (your script is saved). Check your Gemini API quota/billing or try again after quota resets.'
      : retrySec
      ? `Gemini API rate limit reached (suggested wait ~${retrySec}s). Your script is saved—please wait briefly and retry.`
      : 'Gemini API rate limit or quota reached. Please wait a moment and retry.';

    console.error(
      '[Cozyland AI Error]',
      JSON.stringify({
        status: numericStatus || 429,
        code: 'QUOTA_EXCEEDED',
        quotaScope,
        isProjectWideQuota,
        retryAfterMs: details.retryAfterMs,
        quotaMetrics: details.quotaMetrics,
        message: raw.slice(0, 400),
      })
    );

    return {
      statusCode: 429,
      code: 'QUOTA_EXCEEDED',
      message,
      retryable: !isHardOrDaily,
      retryAfterMs: details.retryAfterMs,
      quotaScope,
      isProjectWideQuota,
    };
  }

  console.error(
    '[Cozyland AI Error]',
    JSON.stringify({
      status: numericStatus || undefined,
      rawCode: errObj?.code,
      message: raw.slice(0, 400),
    })
  );

  if (
    numericStatus === 504 ||
    lower.includes('timeout') ||
    lower.includes('aborted') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset') ||
    lower.includes('socket hang up')
  ) {
    return {
      statusCode: 504,
      code: 'UPSTREAM_TIMEOUT',
      message: 'The AI request timed out. Your partial progress has been preserved so you can retry.',
      retryable: true,
    };
  }
  if (
    numericStatus === 503 ||
    lower.includes('503') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('high demand')
  ) {
    return {
      statusCode: 503,
      code: 'UPSTREAM_UNAVAILABLE',
      message: `The AI service is temporarily experiencing high demand: ${raw.slice(0, 180)}`,
      retryable: true,
      retryAfterMs: details.retryAfterMs,
    };
  }
  if (numericStatus >= 500 || lower.includes('500') || lower.includes('internal') || lower.includes('fetch failed')) {
    return {
      statusCode: 502,
      code: 'UPSTREAM_INTERNAL_ERROR',
      message: `Upstream AI request failed: ${raw.slice(0, 220)}`,
      retryable: true,
    };
  }

  return {
    statusCode: 500,
    code: 'AI_GENERATION_ERROR',
    message: raw || 'An unexpected AI generation error occurred.',
    retryable: true,
  };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new Error('Request cancelled by client'));
  }
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(new Error('Request cancelled by client'));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Global TTS pacing & per-model cooldown state so sequential or back-to-back requests never burst-exhaust RPM/daily quota
let ttsQueueTail: Promise<void> = Promise.resolve();
let lastTtsDispatchAt = 0;
let ttsCooldownUntil = 0;
const modelCooldownUntil = new Map<string, number>();
const hardDailyExhaustedModels = new Map<string, string>();
let projectQuotaExhaustedDateUtc: string | null = null;

function todayUtcKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function getTtsMinIntervalMs(): number {
  const raw = process.env.COZYLAND_TTS_PACING_MS;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 1100;
}

export function resetTtsQueueState(): void {
  ttsQueueTail = Promise.resolve();
  lastTtsDispatchAt = 0;
  ttsCooldownUntil = 0;
  modelCooldownUntil.clear();
  hardDailyExhaustedModels.clear();
  projectQuotaExhaustedDateUtc = null;
}

export function isModelUnavailable(model: string): boolean {
  const today = todayUtcKey();
  if (projectQuotaExhaustedDateUtc === today) return true;
  if (hardDailyExhaustedModels.get(model) === today) return true;
  return false;
}

export function markModelQuotaResult(model: string, classified: ClassifiedGeminiError): void {
  const today = todayUtcKey();
  if (classified.code !== 'QUOTA_EXCEEDED') return;
  if (!classified.retryable || classified.quotaScope === 'daily-or-hard') {
    hardDailyExhaustedModels.set(model, today);
    if (classified.isProjectWideQuota) {
      projectQuotaExhaustedDateUtc = today;
    }
    return;
  }
  const cooldownMs = Math.min(65000, classified.retryAfterMs || 4000);
  const until = Date.now() + cooldownMs;
  modelCooldownUntil.set(model, Math.max(modelCooldownUntil.get(model) || 0, until));
  ttsCooldownUntil = Math.max(ttsCooldownUntil, until);
}

export async function scheduleTtsCall<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
  model?: string
): Promise<T> {
  if (signal?.aborted) {
    throw new Error('Request cancelled by client');
  }
  if (model && isModelUnavailable(model)) {
    throw Object.assign(
      new Error(
        `Gemini API daily or project quota for ${model} is exhausted for today (UTC). Your script is saved—retry after quota resets.`
      ),
      { statusCode: 429, code: 'QUOTA_EXCEEDED' }
    );
  }

  const prevTail = ttsQueueTail;
  let releaseQueue!: () => void;
  ttsQueueTail = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });

  try {
    await prevTail;
    if (signal?.aborted) {
      throw new Error('Request cancelled by client');
    }

    const minInterval = getTtsMinIntervalMs();
    const now = Date.now();
    const earliestBySpacing = lastTtsDispatchAt > 0 ? lastTtsDispatchAt + minInterval : now;
    const perModelUntil = model ? modelCooldownUntil.get(model) || 0 : 0;
    const earliest = Math.max(now, earliestBySpacing, ttsCooldownUntil, perModelUntil);
    const waitMs = Math.max(0, earliest - now);
    if (waitMs > 0) {
      await abortableSleep(waitMs, signal);
    }

    lastTtsDispatchAt = Date.now();
    try {
      return await fn();
    } catch (err) {
      const classified = classifyGeminiError(err);
      if (classified.code === 'QUOTA_EXCEEDED') {
        markModelQuotaResult(model || MODELS.TTS_PODCAST, classified);
      }
      throw err;
    }
  } finally {
    releaseQueue();
  }
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  options: {
    retries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    onRetry?: (info: {
      attempt: number;
      retries: number;
      delayMs: number;
      classified: ClassifiedGeminiError;
    }) => void;
  } = {}
): Promise<T> {
  const {
    retries = 2,
    baseDelayMs = 2500,
    maxDelayMs = 65000,
    timeoutMs = 55000,
    signal,
    onRetry,
  } = options;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) {
      throw new Error('Request cancelled by client');
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const result = await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Upstream AI call timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          if (signal) {
            onAbort = () => {
              if (timer) clearTimeout(timer);
              reject(new Error('Request cancelled by client'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
          }
        }),
      ]);
      return result;
    } catch (err) {
      lastError = err;
      const classified = classifyGeminiError(err);
      if (!classified.retryable || attempt === retries || signal?.aborted) {
        throw err;
      }
      const expBackoff = baseDelayMs * Math.pow(2, attempt);
      const jitter = Math.floor(Math.random() * 650) + 150;
      const targetDelay = classified.retryAfterMs
        ? Math.max(expBackoff, classified.retryAfterMs) + jitter
        : expBackoff + jitter;
      const delayMs = Math.min(maxDelayMs, targetDelay);

      onRetry?.({ attempt: attempt + 1, retries, delayMs, classified });
      await abortableSleep(delayMs, signal);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }
  throw lastError;
}

export async function generateTextWithFallback(
  params: Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>,
  retryOptions: { retries?: number; baseDelayMs?: number; maxDelayMs?: number; timeoutMs?: number; signal?: AbortSignal } = {}
) {
  const ai = getGeminiClient();
  const primaryUnavailable = isModelUnavailable(MODELS.TEXT);
  let primaryErr: unknown;

  if (!primaryUnavailable) {
    try {
      return await withRetry(
        () =>
          ai.models.generateContent({
            ...params,
            model: MODELS.TEXT,
          }),
        { retries: 1, baseDelayMs: 1800, ...retryOptions }
      );
    } catch (err) {
      primaryErr = err;
      const classified = classifyGeminiError(err);
      if (classified.code === 'QUOTA_EXCEEDED') {
        markModelQuotaResult(MODELS.TEXT, classified);
      }
      const shouldFallback =
        !retryOptions.signal?.aborted &&
        !classified.isProjectWideQuota &&
        !isModelUnavailable(MODELS.TEXT_FALLBACK) &&
        (classified.code === 'UPSTREAM_UNAVAILABLE' ||
          (classified.code === 'QUOTA_EXCEEDED' && classified.retryable) ||
          classified.code === 'UPSTREAM_TIMEOUT');
      if (!shouldFallback) {
        throw err;
      }
    }
  } else if (isModelUnavailable(MODELS.TEXT_FALLBACK)) {
    throw Object.assign(
      new Error(
        'Gemini API daily or project quota for text models is exhausted for today (UTC). Check your Gemini API quota/billing or try again after quota resets.'
      ),
      { statusCode: 429, code: 'QUOTA_EXCEEDED' }
    );
  }

  const fallbackConfig = params.config ? { ...params.config } : undefined;
  if (fallbackConfig && 'thinkingConfig' in fallbackConfig) {
    delete (fallbackConfig as Record<string, unknown>).thinkingConfig;
  }

  try {
    return await withRetry(
      () =>
        ai.models.generateContent({
          ...params,
          config: fallbackConfig,
          model: MODELS.TEXT_FALLBACK,
        }),
      { retries: 1, baseDelayMs: 2000, ...retryOptions }
    );
  } catch (fallbackErr) {
    const classified = classifyGeminiError(fallbackErr);
    if (classified.code === 'QUOTA_EXCEEDED') {
      markModelQuotaResult(MODELS.TEXT_FALLBACK, classified);
    }
    throw primaryErr ?? fallbackErr;
  }
}
