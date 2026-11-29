import type { GenerationProgressEvent, UserDailyUsageSummary } from '../types/podcast';

type TokenProvider = ((forceRefresh?: boolean) => Promise<string | null>) | null;

let tokenProvider: TokenProvider = null;

export function setAuthTokenProvider(provider: TokenProvider): void {
  tokenProvider = provider;
}

async function resolveBearerToken(forceRefresh = false): Promise<string | null> {
  if (!tokenProvider) return null;
  try {
    return await tokenProvider(forceRefresh);
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  status: number;
  code: string;
  isHtmlResponse: boolean;
  usage?: UserDailyUsageSummary;

  constructor(
    message: string,
    status = 500,
    code = 'API_ERROR',
    isHtmlResponse = false,
    usage?: UserDailyUsageSummary
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.isHtmlResponse = isHtmlResponse;
    this.usage = usage;
  }
}

async function parseSafeJson<T>(response: Response): Promise<T> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const rawText = await response.text();
  const trimmed = rawText.trimStart();

  const looksLikeHtml =
    contentType.includes('text/html') ||
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html');

  if (looksLikeHtml) {
    throw new ApiError(
      'The server returned an HTML page instead of JSON. Ensure the Cozyland Express backend is running and the API route is configured.',
      response.status || 502,
      'HTML_INSTEAD_OF_JSON',
      true
    );
  }

  let parsed: Record<string, unknown> | null = null;
  if (rawText.length > 0) {
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      throw new ApiError(
        `Invalid JSON response from server (HTTP ${response.status}).`,
        response.status || 500,
        'INVALID_JSON_RESPONSE'
      );
    }
  }

  if (!response.ok) {
    const errMsg =
      (parsed && typeof parsed.error === 'string' && parsed.error) ||
      `Request failed with status HTTP ${response.status}.`;
    const errCode = (parsed && typeof parsed.code === 'string' && parsed.code) || 'HTTP_ERROR';
    const usage =
      parsed && parsed.usage && typeof parsed.usage === 'object'
        ? (parsed.usage as UserDailyUsageSummary)
        : undefined;
    throw new ApiError(errMsg, response.status, errCode, false, usage);
  }

  return (parsed ?? {}) as T;
}

export async function apiJson<T>(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const { timeoutMs = 45000, signal: externalSignal, ...fetchOpts } = options;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const headers = new Headers(fetchOpts.headers);
    if (!(fetchOpts.body instanceof FormData) && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const hasExplicitAuth = headers.has('Authorization');
    if (!hasExplicitAuth) {
      const token = await resolveBearerToken(false);
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }
    }

    let response = await fetch(url, {
      ...fetchOpts,
      headers,
      signal: controller.signal,
    });

    if (response.status === 401 && !hasExplicitAuth && tokenProvider) {
      const refreshedToken = await resolveBearerToken(true);
      if (refreshedToken) {
        headers.set('Authorization', `Bearer ${refreshedToken}`);
        response = await fetch(url, {
          ...fetchOpts,
          headers,
          signal: controller.signal,
        });
      }
    }

    return await parseSafeJson<T>(response);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if ((err as Error).name === 'AbortError') {
      if (externalSignal?.aborted) {
        throw new ApiError('Request cancelled.', 499, 'REQUEST_CANCELLED');
      }
      throw new ApiError('Request timed out. Please try again.', 504, 'REQUEST_TIMEOUT');
    }
    throw new ApiError(
      err instanceof Error ? err.message : 'Network error connecting to Cozyland backend.',
      0,
      'NETWORK_ERROR'
    );
  } finally {
    window.clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function apiFetchBlob(
  url: string,
  signal?: AbortSignal
): Promise<{ blob: Blob; objectUrl: string }> {
  const headers = new Headers();
  const isApiUrl = url.startsWith('/api');
  if (isApiUrl) {
    const token = await resolveBearerToken(false);
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }

  let response = await fetch(url, { headers, signal });
  if (response.status === 401 && isApiUrl && tokenProvider) {
    const refreshedToken = await resolveBearerToken(true);
    if (refreshedToken) {
      headers.set('Authorization', `Bearer ${refreshedToken}`);
      response = await fetch(url, { headers, signal });
    }
  }

  if (!response.ok) {
    let message = `Failed to load audio stream (HTTP ${response.status}).`;
    try {
      const json = (await response.json()) as { error?: string };
      if (json?.error) message = json.error;
    } catch {
      // Ignore
    }
    throw new ApiError(message, response.status, 'AUDIO_FETCH_ERROR');
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html') || contentType.includes('application/json')) {
    throw new ApiError(
      'Audio endpoint returned an unexpected document instead of an audio stream.',
      502,
      'INVALID_AUDIO_STREAM',
      contentType.includes('text/html')
    );
  }

  const blob = await response.blob();
  if (blob.size < 45) {
    throw new ApiError(
      'Audio stream is empty or corrupted.',
      502,
      'EMPTY_AUDIO_STREAM'
    );
  }
  const objectUrl = URL.createObjectURL(blob);
  return { blob, objectUrl };
}

export async function apiDownloadWithAuth(url: string, filename: string): Promise<void> {
  const downloadUrl = url.includes('?') ? `${url}&download=1` : `${url}?download=1`;
  const { objectUrl } = await apiFetchBlob(downloadUrl);
  try {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
  }
}

export async function streamSse(
  url: string,
  body: unknown,
  onEvent: (evt: GenerationProgressEvent) => void,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<void> {
  const { timeoutMs = 180000, signal: externalSignal } = options;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    const token = await resolveBearerToken(false);
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (response.status === 401 && tokenProvider) {
      const refreshed = await resolveBearerToken(true);
      if (refreshed) {
        headers.Authorization = `Bearer ${refreshed}`;
        response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      }
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!response.ok || !contentType.includes('text/event-stream')) {
      await parseSafeJson(response);
      throw new ApiError(
        'Streaming endpoint did not return an event stream.',
        response.status,
        'BAD_SSE_RESPONSE'
      );
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new ApiError(
        'Browser does not support streaming response bodies.',
        500,
        'STREAM_UNSUPPORTED'
      );
    }

    const decoder = new TextDecoder();
    let buffer = '';
    const seenEventFingerprints = new Set<string>();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || '';

      for (const frame of frames) {
        if (!frame.trim()) continue;
        const lines = frame.split(/\r?\n/);
        let eventName = 'message';
        const dataLines: string[] = [];

        for (const line of lines) {
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }

        if (dataLines.length === 0) continue;
        const rawData = dataLines.join('\n');
        const fingerprint = `${eventName}:${rawData.slice(0, 160)}:${rawData.length}`;
        if (eventName === 'dialogue_line' && seenEventFingerprints.has(fingerprint)) {
          continue;
        }
        seenEventFingerprints.add(fingerprint);

        let parsed: GenerationProgressEvent | null = null;
        try {
          parsed = JSON.parse(rawData) as GenerationProgressEvent;
        } catch {
          // Ignore malformed keepalive comments
          continue;
        }
        if (parsed) {
          onEvent(parsed);
        }
      }
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if ((err as Error).name === 'AbortError') {
      if (externalSignal?.aborted) {
        throw new ApiError('Generation cancelled.', 499, 'REQUEST_CANCELLED');
      }
      throw new ApiError('Streaming connection timed out.', 504, 'STREAM_TIMEOUT');
    }
    throw new ApiError(
      err instanceof Error ? err.message : 'Lost connection to live generation stream.',
      0,
      'STREAM_NETWORK_ERROR'
    );
  } finally {
    window.clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}
