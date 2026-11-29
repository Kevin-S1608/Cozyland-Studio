import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { DialogueTurn, Episode } from '../types/podcast';
import { apiDownloadWithAuth, apiFetchBlob } from '../lib/api';
import { getCachedAudioBlob, putCachedAudioBlob } from '../lib/localAudioCache';
import { formatTime } from '../lib/format';
import { findActiveTurnAtTime } from '../lib/voiceDefaults';
import { CoverArtwork } from './CoverArtwork';
import RIYA_AVATAR from '../assets/images/host_riya_avatar_160.webp';
import ARJUN_AVATAR from '../assets/images/host_arjun_avatar_160.webp';

export { formatTime };

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];

interface AudioPlayerBarProps {
  uid?: string;
  episode: Episode;
  currentTimeSec: number;
  isPlaying: boolean;
  seekTargetSec: number | null;
  onClearSeekTarget: () => void;
  onTimeUpdate: (sec: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onSeekTo: (sec: number, autoPlay?: boolean) => void;
  onOpenTranscript: () => void;
  onRetryAudio?: (episode: Episode) => void;
  isRetryingAudio?: boolean;
  onAnalyserReady?: (getter: (() => AnalyserNode | null) | null) => void;
}

export const AudioPlayerBar: React.FC<AudioPlayerBarProps> = ({
  uid,
  episode,
  currentTimeSec,
  isPlaying,
  seekTargetSec,
  onClearSeekTarget,
  onTimeUpdate,
  onPlayingChange,
  onSeekTo,
  onOpenTranscript,
  onRetryAudio,
  isRetryingAudio = false,
  onAnalyserReady,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const connectedElRef = useRef<HTMLAudioElement | null>(null);
  const rafRef = useRef<number>(0);

  const [duration, setDuration] = useState<number>(episode.totalDurationSec || 0);
  const [volume, setVolume] = useState<number>(0.9);
  const [muted, setMuted] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [canReloadAudio, setCanReloadAudio] = useState<boolean>(false);
  const [reloadNonce, setReloadNonce] = useState<number>(0);
  const [resolvedAudioSrc, setResolvedAudioSrc] = useState<string | null>(null);
  const [resolvedAudioMime, setResolvedAudioMime] = useState<string>('audio/wav');
  const [loadingAudio, setLoadingAudio] = useState<boolean>(false);
  const [downloadingWav, setDownloadingWav] = useState<boolean>(false);
  const pendingSeekRef = useRef<number | null>(null);

  const isCustomUpload = episode.audioProvider === 'user-upload';
  const isRealAudio =
    (episode.audioProvider === 'gemini-tts' || isCustomUpload) && Boolean(episode.audioUrl);

  const activeTurn: DialogueTurn | undefined = useMemo(
    () => findActiveTurnAtTime(episode.dialogue, currentTimeSec),
    [episode.dialogue, currentTimeSec]
  );

  const currentChapterIndex = useMemo(() => {
    if (!episode.plan.chapters.length) return 0;
    const idx = episode.plan.chapters.findIndex(
      (ch) => currentTimeSec >= ch.startTimeSec && currentTimeSec <= ch.endTimeSec + 0.5
    );
    return idx >= 0 ? idx : 0;
  }, [episode.plan.chapters, currentTimeSec]);

  useEffect(() => {
    pendingSeekRef.current = null;
    setDuration(episode.totalDurationSec || 0);
    setAudioError(null);
    setCanReloadAudio(false);
  }, [episode.id, episode.totalDurationSec, episode.audioUrl]);

  // Fetch authenticated backend audio stream and cache in user-isolated IndexedDB for free-tier resilience
  useEffect(() => {
    setResolvedAudioSrc(null);
    if (!isRealAudio) {
      setLoadingAudio(false);
      return;
    }

    const controller = new AbortController();
    let createdObjectUrl: string | null = null;
    let active = true;

    const loadAudioSource = async () => {
      setLoadingAudio(true);
      setAudioError(null);
      setCanReloadAudio(false);
      try {
        if (episode.audioUrl && episode.audioUrl.startsWith('/api')) {
          try {
            const { blob, objectUrl } = await apiFetchBlob(episode.audioUrl, controller.signal);
            if (!active) {
              URL.revokeObjectURL(objectUrl);
              return;
            }
            createdObjectUrl = objectUrl;
            setResolvedAudioSrc(objectUrl);
            setResolvedAudioMime(blob.type || 'audio/wav');
            setLoadingAudio(false);
            void putCachedAudioBlob(uid, 'episode', episode.id, blob);
            return;
          } catch (apiErr) {
            if ((apiErr as Error).name === 'AbortError' || controller.signal.aborted) return;
            const cachedBlob = await getCachedAudioBlob(uid, 'episode', episode.id);
            if (!active) return;
            if (cachedBlob) {
              const cachedUrl = URL.createObjectURL(cachedBlob);
              createdObjectUrl = cachedUrl;
              setResolvedAudioSrc(cachedUrl);
              setResolvedAudioMime(cachedBlob.type || 'audio/wav');
              setLoadingAudio(false);
              return;
            }
            const errStatus = (apiErr as { status?: number })?.status;
            const errCode = (apiErr as { code?: string })?.code;
            if (errStatus === 404 || errCode === 'AUDIO_NOT_FOUND') {
              setCanReloadAudio(false);
              throw new Error(
                isCustomUpload
                  ? 'Attached custom audio file is not on the server or local cache. Re-attach it in Transcript to restore playback.'
                  : 'Episode audio file is not on the server or local cache. Click "Re-synthesize Audio" or "Generate Studio AI Audio" in Transcript to regenerate it.'
              );
            }
            setCanReloadAudio(true);
            if (errStatus === 401) {
              throw new Error('Your session expired while loading audio. Click "Reload Audio" or sign in again.');
            }
            throw new Error(
              apiErr instanceof Error && apiErr.message
                ? apiErr.message
                : 'Unable to load audio stream from server. Click "Reload Audio" to try again.'
            );
          }
        }

        if (episode.audioUrl && !episode.audioUrl.startsWith('/api')) {
          setResolvedAudioSrc(episode.audioUrl);
        }
      } catch (err) {
        if (!active || controller.signal.aborted) return;
        setResolvedAudioSrc(null);
        setAudioError(err instanceof Error ? err.message : 'Unable to load audio stream.');
      } finally {
        if (active) setLoadingAudio(false);
      }
    };

    void loadAudioSource();

    return () => {
      active = false;
      controller.abort();
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
      }
    };
  }, [uid, episode.id, episode.audioUrl, episode.updatedAt, isRealAudio, reloadNonce]);

  // Connect Web Audio API AnalyserNode cleanly once per audio DOM element
  const ensureWebAudioAnalyser = () => {
    const audioEl = audioRef.current;
    if (!audioEl || connectedElRef.current === audioEl) return;
    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      const ctx =
        audioCtxRef.current && audioCtxRef.current.state !== 'closed'
          ? audioCtxRef.current
          : new Ctx();
      let analyser = analyserRef.current;
      if (!analyser || audioCtxRef.current !== ctx) {
        analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.78;
        analyser.connect(ctx.destination);
      }
      const source = ctx.createMediaElementSource(audioEl);
      source.connect(analyser);
      audioCtxRef.current = ctx;
      analyserRef.current = analyser;
      connectedElRef.current = audioEl;
      onAnalyserReady?.(() => analyserRef.current);
    } catch {
      // If Web Audio API is blocked, audio element still plays natively
    }
  };

  // Handle seek requests from transcript or chapters
  useEffect(() => {
    if (seekTargetSec === null) return;
    if (isRealAudio && audioRef.current) {
      const clamped = Math.max(0, Math.min(seekTargetSec, duration || 9999));
      if (audioRef.current.readyState >= 1) {
        audioRef.current.currentTime = clamped;
        pendingSeekRef.current = null;
      } else {
        pendingSeekRef.current = clamped;
      }
    }
    onTimeUpdate(seekTargetSec);
    onClearSeekTarget();
  }, [seekTargetSec, isRealAudio, duration, onTimeUpdate, onClearSeekTarget]);

  // Sync play/pause state with real <audio> element
  useEffect(() => {
    const audioEl = audioRef.current;
    if (!isRealAudio || !audioEl || !resolvedAudioSrc) return;

    audioEl.playbackRate = playbackRate;
    audioEl.volume = muted ? 0 : volume;

    if (isPlaying) {
      ensureWebAudioAnalyser();
      if (audioCtxRef.current?.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => undefined);
      }
      audioEl.play().catch((err) => {
        setAudioError(err instanceof Error ? err.message : 'Playback blocked by browser.');
        onPlayingChange(false);
      });
    } else {
      audioEl.pause();
    }
  }, [isPlaying, isRealAudio, playbackRate, volume, muted, resolvedAudioSrc]);

  // Stop playback if an episode without real Gemini studio audio is selected
  useEffect(() => {
    if (!isRealAudio && isPlaying) {
      onPlayingChange(false);
    }
  }, [isRealAudio, isPlaying, onPlayingChange]);

  // Real Audio Waveform Canvas Visualizer driven by AnalyserNode
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const bars = 28;
    const freqData = new Uint8Array(32);

    const draw = () => {
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      if (analyserRef.current && isPlaying && isRealAudio) {
        analyserRef.current.getByteFrequencyData(freqData);
      } else {
        freqData.fill(0);
      }

      const barW = Math.max(2, Math.floor((w - (bars - 1) * 2) / bars));
      for (let i = 0; i < bars; i++) {
        const val = analyserRef.current && isPlaying && isRealAudio ? freqData[i % freqData.length] : 0;
        const norm = val / 255;
        const barH = Math.max(3, Math.round(norm * (h - 4)));
        const x = i * (barW + 2);
        const y = Math.round((h - barH) / 2);

        const grad = ctx.createLinearGradient(0, y, 0, y + barH);
        grad.addColorStop(0, '#22D3EE');
        grad.addColorStop(1, '#8B5CF6');
        ctx.fillStyle = isPlaying ? grad : 'rgba(139, 92, 246, 0.25)';
        ctx.fillRect(x, y, barW, barH);
      }

      if (isPlaying) {
        rafRef.current = requestAnimationFrame(draw);
      }
    };

    draw();
    return () => cancelAnimationFrame(rafRef.current);
  }, [isPlaying, isRealAudio]);

  // Cleanup audio context on unmount
  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current);
      onAnalyserReady?.(null);
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        audioCtxRef.current.close().catch(() => undefined);
      }
    };
  }, [onAnalyserReady]);

  const handlePrevChapter = () => {
    const chapters = episode.plan.chapters;
    if (!chapters.length) return;
    const targetIdx = Math.max(0, currentChapterIndex - 1);
    onSeekTo(chapters[targetIdx].startTimeSec, true);
  };

  const handleNextChapter = () => {
    const chapters = episode.plan.chapters;
    if (!chapters.length) return;
    const targetIdx = Math.min(chapters.length - 1, currentChapterIndex + 1);
    onSeekTo(chapters[targetIdx].startTimeSec, true);
  };

  const cycleSpeed = () => {
    const idx = SPEEDS.indexOf(playbackRate);
    setPlaybackRate(SPEEDS[(idx + 1) % SPEEDS.length]);
  };

  const inferDownloadExt = (mime: string): string => {
    const clean = mime.split(';')[0].trim().toLowerCase();
    if (clean === 'audio/mpeg' || clean === 'audio/mp3') return 'mp3';
    if (clean === 'audio/mp4' || clean === 'audio/x-m4a' || clean === 'audio/m4a' || clean === 'audio/aac') return 'm4a';
    if (clean === 'audio/flac' || clean === 'audio/x-flac') return 'flac';
    if (clean === 'audio/webm') return 'webm';
    if (clean === 'audio/ogg') return 'ogg';
    return 'wav';
  };

  const handleDownloadAudio = async () => {
    if (downloadingWav) return;
    setDownloadingWav(true);
    setAudioError(null);
    const ext = inferDownloadExt(resolvedAudioMime);
    const filename = `cozyland-${episode.id}.${ext}`;
    try {
      if (episode.audioUrl && episode.audioUrl.startsWith('/api')) {
        try {
          await apiDownloadWithAuth(episode.audioUrl, filename);
          return;
        } catch (err) {
          if (!resolvedAudioSrc) throw err;
        }
      }
      if (resolvedAudioSrc) {
        const a = document.createElement('a');
        a.href = resolvedAudioSrc;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
    } catch (err) {
      setAudioError(err instanceof Error ? err.message : 'Unable to download episode audio.');
    } finally {
      setDownloadingWav(false);
    }
  };

  const speaker = activeTurn?.speaker || 'Riya';
  const totalSec = duration || episode.totalDurationSec || 1;

  return (
    <div
      role="region"
      aria-label="Podcast audio player"
      className="sticky bottom-0 z-30 border-t border-[#E5DFF5] dark:border-white/10 bg-white/95 dark:bg-[#0D1020]/95 backdrop-blur-md px-4 py-2.5 shadow-lg"
    >
      {isRealAudio && resolvedAudioSrc && (
        <audio
          ref={audioRef}
          src={resolvedAudioSrc}
          crossOrigin="anonymous"
          preload="metadata"
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDuration(d);
            if (pendingSeekRef.current !== null) {
              e.currentTarget.currentTime = Math.min(pendingSeekRef.current, d || 9999);
              pendingSeekRef.current = null;
            }
          }}
          onTimeUpdate={(e) => onTimeUpdate(e.currentTarget.currentTime)}
          onEnded={() => onPlayingChange(false)}
          onError={() => setAudioError('Unable to play episode audio stream.')}
        />
      )}

      <div className="max-w-7xl mx-auto flex flex-col lg:flex-row lg:items-center gap-3">
        {/* Left: Cover + Active Host + Title */}
        <div className="flex items-center gap-3 min-w-0 lg:w-72 shrink-0">
          <button
            type="button"
            onClick={onOpenTranscript}
            className="shrink-0 focus-visible:outline-2 focus-visible:outline-[#8B5CF6] rounded-lg"
            title="Open transcript & player"
          >
            <CoverArtwork episode={episode} size="sm" />
          </button>

          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={onOpenTranscript}
              className="text-left font-display font-semibold text-sm text-[#18122B] dark:text-white truncate block w-full hover:text-[#6D28D9] dark:hover:text-[#C4B5FD] transition-colors"
            >
              {episode.plan.title}
            </button>
            <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 mt-0.5">
              <img
                src={speaker === 'Riya' ? RIYA_AVATAR : ARJUN_AVATAR}
                alt={speaker}
                width={16}
                height={16}
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
                className="w-4 h-4 rounded-full object-cover"
              />
              <span
                className={
                  speaker === 'Riya'
                    ? 'text-[#BE185D] dark:text-[#F472B6] font-medium'
                    : 'text-[#0E7490] dark:text-[#22D3EE] font-medium'
                }
              >
                {speaker}
              </span>
              <span aria-hidden="true">·</span>
              <span className="truncate">
                {isCustomUpload
                  ? `${episode.plan.language} · Custom Audio`
                  : isRealAudio
                    ? episode.plan.language
                    : `${episode.plan.language} · Audio not generated`}
              </span>
            </div>
          </div>
        </div>

        {/* Center: Controls + Scrubber + Real Waveform */}
        <div className="flex-1 flex flex-col gap-1.5 min-w-0">
          <div className="flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={handlePrevChapter}
              className="p-2 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-[#F1ECFA] dark:hover:bg-white/10 transition-colors"
              aria-label="Previous chapter"
              title="Previous chapter"
            >
              <SkipBack className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => onPlayingChange(!isPlaying)}
              disabled={!isRealAudio || loadingAudio}
              className="w-10 h-10 rounded-full bg-gradient-to-r from-[#6D28D9] to-[#BE185D] text-white flex items-center justify-center shadow-md hover:opacity-95 disabled:opacity-40 transition-opacity"
              aria-label={isPlaying ? 'Pause episode' : 'Play episode'}
            >
              {loadingAudio ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : isPlaying ? (
                <Pause className="w-4 h-4" />
              ) : (
                <Play className="w-4 h-4 ml-0.5" />
              )}
            </button>

            <button
              type="button"
              onClick={handleNextChapter}
              className="p-2 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-[#F1ECFA] dark:hover:bg-white/10 transition-colors"
              aria-label="Next chapter"
              title="Next chapter"
            >
              <SkipForward className="w-4 h-4" />
            </button>

            {/* Real Web Audio AnalyserNode Waveform */}
            <canvas
              ref={canvasRef}
              width={132}
              height={26}
              className="hidden sm:block rounded bg-[#F5F2FC] dark:bg-white/5 px-1"
              aria-label="Live audio frequency waveform"
            />
          </div>

          <div className="flex items-center gap-2.5">
            <span className="font-mono-tabular text-[11px] text-slate-600 dark:text-slate-300 w-10 text-right shrink-0">
              {formatTime(currentTimeSec)}
            </span>
            <input
              type="range"
              min={0}
              max={totalSec}
              step={0.1}
              value={Math.min(currentTimeSec, totalSec)}
              onChange={(e) => onSeekTo(Number(e.target.value), isPlaying)}
              aria-label="Seek episode timeline"
              className="w-full h-1.5 accent-[#8B5CF6] cursor-pointer"
            />
            <span className="font-mono-tabular text-[11px] text-slate-600 dark:text-slate-300 w-10 shrink-0">
              {formatTime(duration)}
            </span>
          </div>
          {audioError && (
            <div className="flex flex-wrap items-center justify-center gap-2 text-center">
              <p className="text-[11px] text-rose-600 dark:text-rose-400">{audioError}</p>
              {canReloadAudio && (
                <button
                  type="button"
                  disabled={loadingAudio}
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold border border-[#E5DFF5] dark:border-white/20 text-[#5B21B6] dark:text-[#C4B5FD] hover:border-[#8B5CF6] disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw className={`w-3 h-3 ${loadingAudio ? 'animate-spin' : ''}`} />
                  Reload Audio
                </button>
              )}
              {onRetryAudio && (
                <button
                  type="button"
                  disabled={isRetryingAudio}
                  onClick={() => onRetryAudio(episode)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-[#6D28D9] text-white hover:bg-[#5B21B6] disabled:opacity-50 whitespace-nowrap"
                >
                  {isRetryingAudio ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3 h-3" />
                  )}
                  {isRetryingAudio ? 'Synthesizing...' : 'Re-synthesize Audio'}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Right: Speed, Volume, Download (accessible across desktop and mobile without overflow) */}
        <div className="flex flex-wrap items-center justify-center lg:justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={cycleSpeed}
            className="px-2.5 py-1.5 rounded-lg text-xs font-mono-tabular font-medium border border-[#E5DFF5] dark:border-white/10 text-slate-700 dark:text-slate-200 hover:border-[#8B5CF6] transition-colors whitespace-nowrap"
            title="Change playback speed"
          >
            {playbackRate}x
          </button>

          <button
            type="button"
            onClick={() => setMuted((m) => !m)}
            className="p-2 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-[#F1ECFA] dark:hover:bg-white/10 transition-colors"
            aria-label={muted ? 'Unmute audio' : 'Mute audio'}
          >
            {muted || volume === 0 ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          </button>

          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onChange={(e) => {
              setMuted(false);
              setVolume(Number(e.target.value));
            }}
            aria-label="Audio volume"
            className="w-20 h-1.5 accent-[#22D3EE] cursor-pointer"
          />

          {isRealAudio && (
            <button
              type="button"
              onClick={handleDownloadAudio}
              disabled={downloadingWav}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-[#E5DFF5] dark:border-white/10 text-slate-700 dark:text-slate-200 hover:border-[#22D3EE] disabled:opacity-50 transition-colors whitespace-nowrap"
              title="Download episode audio"
            >
              {downloadingWav ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0E7490] dark:text-[#22D3EE]" />
              ) : (
                <Download className="w-3.5 h-3.5 text-[#0E7490] dark:text-[#22D3EE]" />
              )}
              {isCustomUpload ? inferDownloadExt(resolvedAudioMime).toUpperCase() : 'WAV'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
