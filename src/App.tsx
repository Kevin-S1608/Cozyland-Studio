import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileText,
  Library,
  LogIn,
  LogOut,
  Menu,
  Mic2,
  Moon,
  PlusCircle,
  Settings,
  ShieldAlert,
  Sparkles,
  Sun,
  X,
} from 'lucide-react';
import { ApiError, apiFetchBlob, apiJson, streamSse } from './lib/api';
import { useAuth } from './contexts/AuthContext';
import {
  bootstrapUserWorkspace,
  deleteAudioLabItemFromFirestore,
  deleteEpisodeFromFirestore,
  deleteVoiceProfileFromFirestore,
  formatFirestoreUiError,
  loadEpisodesFromFirestore,
  loadUserPreferences,
  loadVoiceProfilesFromFirestore,
  saveUserPreferences,
  saveVoiceProfileToFirestore,
  upsertAudioLabItemInFirestore,
  upsertEpisodeInFirestore,
} from './lib/firestoreStore';
import { deleteCachedAudioBlob, putCachedAudioBlob } from './lib/localAudioCache';
import {
  DEFAULT_HOST_VOICE_CONFIG,
  normalizeHostVoicePair,
} from './lib/voiceDefaults';
import type { UserStorageStats } from './components/LibrarySettingsViews';
import { type LiveGenerationState, StudioCreateView } from './components/StudioCreateView';
import type {
  AudioLabAnalysisResult,
  Episode,
  HostVoiceConfig,
  PodcastDuration,
  PodcastLanguage,
  PodcastStyle,
  UserDailyUsageSummary,
  VoiceProfile,
} from './types/podcast';

const AudioPlayerBar = lazy(() =>
  import('./components/AudioPlayerBar').then((m) => ({ default: m.AudioPlayerBar }))
);
const TranscriptChatView = lazy(() =>
  import('./components/TranscriptChatView').then((m) => ({ default: m.TranscriptChatView }))
);
const VoiceStudioView = lazy(() =>
  import('./components/VoiceStudioView').then((m) => ({ default: m.VoiceStudioView }))
);
const LibraryView = lazy(() =>
  import('./components/LibrarySettingsViews').then((m) => ({ default: m.LibraryView }))
);
const SettingsView = lazy(() =>
  import('./components/LibrarySettingsViews').then((m) => ({ default: m.SettingsView }))
);

type WorkspaceTab = 'studio' | 'transcript' | 'voices' | 'library' | 'settings';

const DEFAULT_VOICE_CONFIG = DEFAULT_HOST_VOICE_CONFIG;

const INITIAL_LIVE_STATE: LiveGenerationState = {
  isGenerating: false,
  stage: null,
  statusMessage: '',
  plan: null,
  turns: [],
  qcReport: null,
  audioProgress: null,
  partialEpisode: null,
  error: null,
};

export default function App() {
  const {
    user,
    loading: authLoading,
    firebaseConfigured,
    projectId,
    authError,
    profileError,
    clearAuthError,
    clearProfileError,
    ensureUserProfile,
    signInWithGoogle,
    signOutUser,
  } = useAuth();

  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('cozyland_theme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      // Ignore storage access errors
    }
    return 'dark';
  });

  const [activeTab, setActiveTab] = useState<WorkspaceTab>('studio');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [defaultLanguage, setDefaultLanguage] = useState<PodcastLanguage>(() => {
    try {
      return (localStorage.getItem('cozyland_default_lang') as PodcastLanguage) || 'English';
    } catch {
      return 'English';
    }
  });
  const [defaultDuration, setDefaultDuration] = useState<PodcastDuration>(() => {
    try {
      return (localStorage.getItem('cozyland_default_dur') as PodcastDuration) || 'short';
    } catch {
      return 'short';
    }
  });
  const [defaultStyle, setDefaultStyle] = useState<PodcastStyle>(() => {
    try {
      return (localStorage.getItem('cozyland_default_style') as PodcastStyle) || 'Conversational';
    } catch {
      return 'Conversational';
    }
  });

  const [voiceConfig, setVoiceConfig] = useState<{ Riya: HostVoiceConfig; Arjun: HostVoiceConfig }>(() => {
    try {
      const raw = localStorage.getItem('cozyland_voice_config');
      if (raw) return normalizeHostVoicePair(JSON.parse(raw));
    } catch {
      // Ignore
    }
    return DEFAULT_VOICE_CONFIG;
  });

  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const [voiceProfiles, setVoiceProfiles] = useState<VoiceProfile[]>([]);
  const [initialLoading, setInitialLoading] = useState(false);
  const [initialError, setInitialError] = useState<string | null>(null);
  const [cloudSyncError, setCloudSyncError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [currentEpisodeId, setCurrentEpisodeId] = useState<string | null>(null);
  const [currentTimeSec, setCurrentTimeSec] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [seekTargetSec, setSeekTargetSec] = useState<number | null>(null);

  const [liveState, setLiveState] = useState<LiveGenerationState>(INITIAL_LIVE_STATE);
  const [isRetryingAudio, setIsRetryingAudio] = useState(false);
  const [legacyImporting, setLegacyImporting] = useState(false);
  const [legacyImportMessage, setLegacyImportMessage] = useState<string | null>(null);
  const [storageStats, setStorageStats] = useState<UserStorageStats | null>(null);
  const [usageSummary, setUsageSummary] = useState<UserDailyUsageSummary | null>(null);
  const [serverPersistenceMode, setServerPersistenceMode] = useState<'persistent-dir' | 'ephemeral-local' | null>(null);

  const generationAbortRef = useRef<AbortController | null>(null);
  const profilesLoadedRef = useRef(false);
  const prefsHydratedRef = useRef(false);

  const refreshUsage = useCallback(async () => {
    try {
      const res = await apiJson<{ usage: UserDailyUsageSummary }>('/api/usage');
      if (res.usage) setUsageSummary(res.usage);
    } catch {
      // Keep last known usage snapshot cleanly
    }
  }, []);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileMenuOpen]);

  // Sync theme to document root & localStorage
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem('cozyland_theme', theme);
    } catch {
      // Ignore
    }
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem('cozyland_default_lang', defaultLanguage);
      localStorage.setItem('cozyland_default_dur', defaultDuration);
      localStorage.setItem('cozyland_default_style', defaultStyle);
      localStorage.setItem('cozyland_voice_config', JSON.stringify(voiceConfig));
    } catch {
      // Ignore
    }
    if (user?.uid && firebaseConfigured && prefsHydratedRef.current && !profileError) {
      void (async () => {
        try {
          await ensureUserProfile();
        } catch {
          // ensureUserProfile surfaces profileError; stop dependent Firestore write
          return;
        }
        try {
          await saveUserPreferences(user.uid, {
            theme,
            defaultLanguage,
            defaultDuration,
            defaultStyle,
            voiceConfig,
          });
        } catch (err) {
          setCloudSyncError(formatFirestoreUiError(err, 'saving studio preferences'));
        }
      })();
    }
  }, [
    theme,
    defaultLanguage,
    defaultDuration,
    defaultStyle,
    voiceConfig,
    user?.uid,
    firebaseConfigured,
    profileError,
    ensureUserProfile,
  ]);

  // Strict per-user library load on authentication state change
  useEffect(() => {
    if (authLoading) return;

    if (!user) {
      setEpisodes([]);
      setVoiceProfiles([]);
      setCurrentEpisodeId(null);
      setIsPlaying(false);
      setInitialError(null);
      setCloudSyncError(null);
      setUsageSummary(null);
      setInitialLoading(false);
      profilesLoadedRef.current = false;
      prefsHydratedRef.current = false;
      return;
    }

    let active = true;
    setInitialLoading(true);
    setInitialError(null);

    (async () => {
      try {
        const result = await bootstrapUserWorkspace({
          uid: user.uid,
          firebaseConfigured,
          ensureUserProfile,
          loadApiEpisodes: async () => {
            const res = await apiJson<{ episodes: Episode[] }>('/api/episodes');
            return res.episodes || [];
          },
          loadApiUsage: async () => {
            const res = await apiJson<{ usage?: UserDailyUsageSummary }>('/api/usage');
            return res.usage;
          },
          loadFirestoreEpisodes: loadEpisodesFromFirestore,
          loadFirestorePreferences: loadUserPreferences,
        });

        if (!active) return;

        if (result.usage) {
          setUsageSummary(result.usage);
        }

        if (result.profileReady) {
          if (result.preferences) {
            setTheme(result.preferences.theme);
            setDefaultLanguage(result.preferences.defaultLanguage);
            setDefaultDuration(result.preferences.defaultDuration);
            setDefaultStyle(result.preferences.defaultStyle);
            if (result.preferences.voiceConfig) {
              setVoiceConfig(normalizeHostVoicePair(result.preferences.voiceConfig));
            }
          }
          setCloudSyncError(result.preferencesError);
          setInitialError(result.episodesError);
          prefsHydratedRef.current = true;
        } else {
          // Stop dependent Firestore reads/writes when ensureUserProfile() failed;
          // AuthContext keeps profileError separate so preferences errors cannot overwrite it.
          prefsHydratedRef.current = false;
        }

        setEpisodes(result.episodes);
        if (result.episodes.length > 0) {
          setCurrentEpisodeId((prev) => prev || result.episodes[0].id);
        }
      } catch (err) {
        if (active) {
          setInitialError(err instanceof Error ? err.message : 'Unable to load your studio episodes.');
        }
      } finally {
        if (active) setInitialLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [user, authLoading, firebaseConfigured, reloadNonce, ensureUserProfile]);

  useEffect(() => {
    if (!user || activeTab !== 'voices' || profilesLoadedRef.current) return;
    profilesLoadedRef.current = true;
    (async () => {
      let profileReady = !firebaseConfigured;
      if (firebaseConfigured) {
        if (profileError) {
          profilesLoadedRef.current = false;
          return;
        }
        try {
          await ensureUserProfile();
          profileReady = true;
        } catch {
          profilesLoadedRef.current = false;
          return;
        }
      }

      const [apiRes, fsProfilesRes] = await Promise.allSettled([
        apiJson<{ profiles: VoiceProfile[] }>('/api/voice/profiles'),
        firebaseConfigured && profileReady
          ? loadVoiceProfilesFromFirestore(user.uid)
          : Promise.resolve([] as VoiceProfile[]),
      ]);

      if (fsProfilesRes.status === 'rejected') {
        setCloudSyncError(
          formatFirestoreUiError(fsProfilesRes.reason, 'loading voice presets')
        );
      }
      const fsProfiles = fsProfilesRes.status === 'fulfilled' ? fsProfilesRes.value : [];
      const apiProfiles = apiRes.status === 'fulfilled' ? apiRes.value.profiles || [] : [];
      const byId = new Map<string, VoiceProfile>();
      for (const p of fsProfiles) byId.set(p.id, p);
      for (const p of apiProfiles) byId.set(p.id, p);
      setVoiceProfiles(Array.from(byId.values()));
    })().catch(() => {
      profilesLoadedRef.current = false;
    });
  }, [activeTab, user, firebaseConfigured, profileError, ensureUserProfile]);

  useEffect(() => {
    if (activeTab !== 'settings') {
      if (!user) setStorageStats(null);
      return;
    }
    apiJson<{ persistenceMode?: 'persistent-dir' | 'ephemeral-local' }>('/api/health')
      .then((h) => {
        if (h.persistenceMode) setServerPersistenceMode(h.persistenceMode);
      })
      .catch(() => undefined);

    if (!user) {
      setStorageStats(null);
      return;
    }
    apiJson<UserStorageStats>('/api/storage/stats')
      .then((stats) => setStorageStats(stats))
      .catch(() => undefined);
    void refreshUsage();
  }, [activeTab, user, episodes.length, refreshUsage]);

  const currentEpisode = useMemo(
    () => episodes.find((e) => e.id === currentEpisodeId) || null,
    [episodes, currentEpisodeId]
  );

  const syncEpisodeToCloud = useCallback(
    async (ep: Episode): Promise<Episode> => {
      if (!user?.uid || !firebaseConfigured) return ep;
      const nextEp = { ...ep, ownerUid: user.uid };
      await ensureUserProfile();
      try {
        await upsertEpisodeInFirestore(user.uid, nextEp);
        setCloudSyncError(null);
        return nextEp;
      } catch (err) {
        const message = formatFirestoreUiError(
          err,
          `saving episode "${ep.plan?.title || ep.id}"`
        );
        setCloudSyncError(message);
        throw err;
      }
    },
    [user?.uid, firebaseConfigured, ensureUserProfile]
  );

  const upsertEpisode = useCallback(
    async (ep: Episode): Promise<Episode> => {
      const normalized = user?.uid ? { ...ep, ownerUid: user.uid } : ep;
      setEpisodes((prev) => [normalized, ...prev.filter((item) => item.id !== normalized.id)]);
      setCurrentEpisodeId(normalized.id);
      if (user?.uid && firebaseConfigured) {
        try {
          return await syncEpisodeToCloud(normalized);
        } catch {
          // Error banner surfaced via cloudSyncError
        }
      }
      return normalized;
    },
    [user?.uid, firebaseConfigured, syncEpisodeToCloud]
  );

  const handleSeekTo = useCallback((sec: number, autoPlay = false) => {
    setSeekTargetSec(sec);
    setCurrentTimeSec(sec);
    if (autoPlay) setIsPlaying(true);
  }, []);

  const warmCacheEpisodeAudio = useCallback(async (uid: string | undefined, ep: Episode) => {
    if (
      !uid ||
      (ep.audioProvider !== 'gemini-tts' && ep.audioProvider !== 'user-upload') ||
      !ep.audioUrl?.startsWith('/api')
    ) {
      return;
    }
    try {
      const { blob, objectUrl } = await apiFetchBlob(ep.audioUrl);
      URL.revokeObjectURL(objectUrl);
      await putCachedAudioBlob(uid, 'episode', ep.id, blob);
    } catch {
      // AudioPlayerBar will load/retry on demand if background warm-cache fails
    }
  }, []);

  const runAudioStage = useCallback(
    async (episodeShell: Episode, signal: AbortSignal): Promise<Episode> => {
      let finalizedEpisode: Episode | null = null;
      await streamSse(
        '/api/stage-d-stream',
        {
          episodeId: episodeShell.id,
          language: episodeShell.plan.language,
          turns: episodeShell.dialogue.map((t) => ({
            id: t.id,
            index: t.index,
            speaker: t.speaker,
            text: t.text,
            chapterId: t.chapterId,
            emotionCue: t.emotionCue,
          })),
          voiceConfig: episodeShell.voiceConfig,
          episodeSnapshot: {
            topicInput: episodeShell.topicInput,
            referenceUrl: episodeShell.referenceUrl,
            createdAt: episodeShell.createdAt,
            plan: episodeShell.plan,
            conclusion: episodeShell.conclusion,
            qcReport: episodeShell.qcReport,
            coverSpec: episodeShell.coverSpec,
          },
        },
        (evt) => {
          if (evt.usage) {
            setUsageSummary(evt.usage);
          }
          if (evt.type === 'stage' || evt.type === 'audio_progress') {
            setLiveState((prev) => ({
              ...prev,
              stage: evt.stage || 'audio_hosts',
              statusMessage: evt.message || prev.statusMessage,
              audioProgress:
                typeof evt.completedSegments === 'number' && typeof evt.totalSegments === 'number'
                  ? { completed: evt.completedSegments, total: evt.totalSegments }
                  : prev.audioProgress,
            }));
          } else if (evt.type === 'done' && evt.episode) {
            finalizedEpisode = evt.episode;
          } else if (evt.type === 'error') {
            throw new Error(evt.error || 'Audio generation failed.');
          }
        },
        { timeoutMs: episodeShell.plan.duration === 'long' ? 600000 : 420000, signal }
      );
      const resolved = finalizedEpisode as Episode | null;
      if (!resolved) {
        throw new Error(
          'Audio stream closed before completing synthesis. Click "Retry Audio Only" to resume.'
        );
      }
      return resolved;
    },
    []
  );

  const handleGenerate = async (params: {
    topicInput: string;
    referenceUrl: string;
    language: PodcastLanguage;
    duration: PodcastDuration;
    style: PodcastStyle;
  }) => {
    if (liveState.isGenerating) return;
    if (!user) {
      await signInWithGoogle();
      return;
    }

    generationAbortRef.current?.abort();
    const controller = new AbortController();
    generationAbortRef.current = controller;
    const requestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

    setIsPlaying(false);
    setCurrentTimeSec(0);
    setLiveState({
      ...INITIAL_LIVE_STATE,
      isGenerating: true,
      stage: 'understanding',
      statusMessage: 'Connecting to Cozyland AI pipeline...',
    });

    let stageBEpisode: Episode | null = null;

    try {
      await streamSse(
        '/api/stage-b-stream',
        {
          ...params,
          requestId,
          voiceConfig,
        },
        (evt) => {
          if (evt.usage) {
            setUsageSummary(evt.usage);
          }
          if (evt.type === 'stage') {
            setLiveState((prev) => ({
              ...prev,
              stage: evt.stage || prev.stage,
              statusMessage: evt.message || prev.statusMessage,
              plan: evt.plan || prev.plan,
            }));
          } else if (evt.type === 'plan' && evt.plan) {
            setLiveState((prev) => ({ ...prev, plan: evt.plan! }));
          } else if (evt.type === 'dialogue_line' && evt.turn) {
            setLiveState((prev) => ({
              ...prev,
              turns: [...prev.turns.filter((t) => t.id !== evt.turn!.id), evt.turn!],
            }));
          } else if (evt.type === 'qc_report') {
            setLiveState((prev) => ({
              ...prev,
              qcReport: evt.qcReport || prev.qcReport,
              turns: evt.turns || prev.turns,
            }));
          } else if (evt.type === 'done' && evt.episode) {
            stageBEpisode = evt.episode;
          } else if (evt.type === 'error') {
            throw new Error(evt.error || 'Script generation failed.');
          }
        },
        { timeoutMs: 220000, signal: controller.signal }
      );

      if (!stageBEpisode) {
        throw new Error('Episode script generation did not complete.');
      }

      await upsertEpisode(stageBEpisode);
      setLiveState((prev) => ({
        ...prev,
        partialEpisode: stageBEpisode,
        stage: 'audio_hosts',
        statusMessage: 'Synthesizing host speech for Riya and Arjun...',
      }));

      const finalEpisode = await runAudioStage(stageBEpisode, controller.signal);
      if (finalEpisode.audioProvider !== 'gemini-tts' || !finalEpisode.audioUrl) {
        await upsertEpisode(finalEpisode);
        throw new Error(
          'Studio host audio synthesis did not produce a Gemini multi-host WAV master. Your script was saved—click "Retry Audio Only" to synthesize Riya and Arjun voices.'
        );
      }
      await upsertEpisode(finalEpisode);
      void warmCacheEpisodeAudio(user.uid, finalEpisode);

      setLiveState((prev) => ({
        ...prev,
        isGenerating: false,
        stage: 'finalizing',
        statusMessage: 'Podcast episode ready!',
        partialEpisode: finalEpisode,
      }));
      setActiveTab('transcript');
    } catch (err) {
      if (err instanceof ApiError && err.usage) {
        setUsageSummary(err.usage);
      }
      const msg = err instanceof Error ? err.message : 'Generation interrupted.';
      setLiveState((prev) => ({
        ...prev,
        isGenerating: false,
        error: msg,
        partialEpisode: stageBEpisode || prev.partialEpisode,
      }));
    } finally {
      void refreshUsage();
    }
  };

  const handleCancelGeneration = () => {
    generationAbortRef.current?.abort();
    setLiveState((prev) => ({
      ...prev,
      isGenerating: false,
      statusMessage: 'Generation cancelled.',
      error: prev.partialEpisode
        ? 'Audio generation cancelled. Your generated script was preserved.'
        : 'Generation cancelled.',
    }));
  };

  const handleRetryAudio = async (ep: Episode) => {
    if (isRetryingAudio || liveState.isGenerating) return;
    generationAbortRef.current?.abort();
    const controller = new AbortController();
    generationAbortRef.current = controller;

    setIsRetryingAudio(true);
    setLiveState((prev) => ({
      ...prev,
      isGenerating: true,
      error: null,
      stage: 'audio_hosts',
      statusMessage: `Retrying speech synthesis for "${ep.plan.title}"...`,
      partialEpisode: ep,
    }));

    try {
      const updated = await runAudioStage({ ...ep, voiceConfig }, controller.signal);
      const finalized: Episode = {
        ...updated,
        chatHistory: updated.chatHistory?.length ? updated.chatHistory : ep.chatHistory,
        coverImageDataUrl: updated.coverImageDataUrl ?? ep.coverImageDataUrl,
      };
      if (finalized.audioProvider !== 'gemini-tts' || !finalized.audioUrl) {
        await upsertEpisode(finalized);
        throw new Error(
          'Studio host audio synthesis did not produce a Gemini multi-host WAV master. Please retry.'
        );
      }
      await upsertEpisode(finalized);
      void warmCacheEpisodeAudio(user?.uid, finalized);
      setLiveState((prev) => ({
        ...prev,
        isGenerating: false,
        stage: 'finalizing',
        statusMessage: 'Audio synthesis completed!',
        partialEpisode: finalized,
      }));
    } catch (err) {
      if (err instanceof ApiError && err.usage) {
        setUsageSummary(err.usage);
      }
      setLiveState((prev) => ({
        ...prev,
        isGenerating: false,
        error: err instanceof Error ? err.message : 'Retry failed.',
      }));
    } finally {
      setIsRetryingAudio(false);
      void refreshUsage();
    }
  };

  const handleUploadEpisodeAudio = useCallback(
    async (ep: Episode, file: File, durationSec: number) => {
      const form = new FormData();
      form.append('audio', file);
      form.append('durationSec', String(durationSec || 0));
      form.append(
        'episodeSnapshot',
        JSON.stringify({
          topicInput: ep.topicInput,
          referenceUrl: ep.referenceUrl,
          createdAt: ep.createdAt,
          plan: ep.plan,
          dialogue: ep.dialogue,
          conclusion: ep.conclusion,
          qcReport: ep.qcReport,
          coverSpec: ep.coverSpec,
          voiceConfig: ep.voiceConfig,
          chatHistory: ep.chatHistory,
        })
      );

      const res = await apiJson<{ episode: Episode }>(`/api/episodes/${ep.id}/audio`, {
        method: 'POST',
        body: form,
        timeoutMs: 60000,
      });

      const updated: Episode = {
        ...res.episode,
        chatHistory: res.episode.chatHistory?.length ? res.episode.chatHistory : ep.chatHistory,
        coverImageDataUrl: res.episode.coverImageDataUrl ?? ep.coverImageDataUrl,
      };
      if (user?.uid) {
        await putCachedAudioBlob(user.uid, 'episode', updated.id, file);
      }
      await upsertEpisode(updated);
    },
    [user?.uid, upsertEpisode]
  );

  const handleAttachLabAudioToEpisode = useCallback(
    async (ep: Episode, assetId: string, durationSec: number) => {
      const res = await apiJson<{ episode: Episode }>(`/api/episodes/${ep.id}/audio/from-lab`, {
        method: 'POST',
        body: JSON.stringify({
          assetId,
          durationSec: durationSec || 0,
          episodeSnapshot: {
            topicInput: ep.topicInput,
            referenceUrl: ep.referenceUrl,
            createdAt: ep.createdAt,
            plan: ep.plan,
            dialogue: ep.dialogue,
            conclusion: ep.conclusion,
            qcReport: ep.qcReport,
            coverSpec: ep.coverSpec,
            voiceConfig: ep.voiceConfig,
            chatHistory: ep.chatHistory,
          },
        }),
        timeoutMs: 60000,
      });

      const updated: Episode = {
        ...res.episode,
        chatHistory: res.episode.chatHistory?.length ? res.episode.chatHistory : ep.chatHistory,
        coverImageDataUrl: res.episode.coverImageDataUrl ?? ep.coverImageDataUrl,
      };
      await upsertEpisode(updated);
      void warmCacheEpisodeAudio(user?.uid, updated);
    },
    [user?.uid, upsertEpisode, warmCacheEpisodeAudio]
  );

  const handleImportLegacyWorkspace = async () => {
    if (!user || legacyImporting) return;
    setLegacyImporting(true);
    setLegacyImportMessage(null);
    try {
      const summary = await apiJson<{
        importedEpisodes: number;
        importedProfiles: number;
        alreadyImported: boolean;
      }>('/api/migration/import-legacy', { method: 'POST' });

      const epRes = await apiJson<{ episodes: Episode[] }>('/api/episodes');
      const imported = epRes.episodes || [];
      setEpisodes((prev) => {
        const byId = new Map<string, Episode>();
        for (const e of prev) byId.set(e.id, e);
        for (const e of imported) byId.set(e.id, e);
        return Array.from(byId.values()).sort(
          (a, b) =>
            (Date.parse(b.updatedAt || b.createdAt || '') || 0) -
            (Date.parse(a.updatedAt || a.createdAt || '') || 0)
        );
      });
      for (const ep of imported) {
        if (firebaseConfigured) await syncEpisodeToCloud(ep);
      }

      setLegacyImportMessage(
        summary.alreadyImported
          ? 'Legacy workspace items were already imported into your account.'
          : `Imported ${summary.importedEpisodes} episode(s) and ${summary.importedProfiles} voice preset(s) into your account.`
      );
    } catch (err) {
      setLegacyImportMessage(err instanceof Error ? err.message : 'Legacy import failed.');
    } finally {
      setLegacyImporting(false);
    }
  };

  const handleOpenEpisode = (ep: Episode) => {
    setCurrentEpisodeId(ep.id);
    setCurrentTimeSec(0);
    setIsPlaying(false);
    setActiveTab('transcript');
    setMobileMenuOpen(false);
  };

  const navItems: Array<{ id: WorkspaceTab; label: string; icon: React.ReactNode }> = [
    { id: 'studio', label: 'Studio', icon: <Sparkles className="w-4 h-4" /> },
    { id: 'transcript', label: 'Transcript', icon: <FileText className="w-4 h-4" /> },
    { id: 'voices', label: 'Voice Studio', icon: <Mic2 className="w-4 h-4" /> },
    { id: 'library', label: 'Library', icon: <Library className="w-4 h-4" /> },
    { id: 'settings', label: 'Settings', icon: <Settings className="w-4 h-4" /> },
  ];

  return (
    <div className="min-h-screen flex flex-col bg-[#F8F7FC] text-[#18122B] dark:bg-[#090B14] dark:text-[#F5F3FF] transition-colors">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 h-16 px-4 sm:px-6 border-b border-[#E5DFF5] dark:border-white/10 bg-white/95 dark:bg-[#0D1020]/95 backdrop-blur-md flex items-center justify-between gap-6">
        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            className="lg:hidden p-2 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-[#F3EEFF] dark:hover:bg-white/10"
            aria-label="Toggle navigation menu"
            aria-expanded={mobileMenuOpen}
          >
            {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('studio')}
            className="font-display font-bold text-xl tracking-tight bg-gradient-to-r from-[#5B21B6] via-[#BE185D] to-[#0E7490] dark:from-[#C4B5FD] dark:via-[#F472B6] dark:to-[#22D3EE] bg-clip-text text-transparent whitespace-nowrap shrink-0"
          >
            Cozyland
          </button>
        </div>

        <nav aria-label="Primary" className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-700 dark:text-slate-300">
          {navItems.slice(0, 4).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              aria-current={activeTab === item.id ? 'page' : undefined}
              className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors ${
                activeTab === item.id
                  ? 'border-[#8B5CF6] text-[#5B21B6] dark:text-white font-semibold'
                  : 'border-transparent hover:text-[#18122B] dark:hover:text-white'
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            className="p-2 rounded-xl border border-[#E5DFF5] dark:border-white/10 text-slate-600 dark:text-slate-300 hover:border-[#8B5CF6] transition-colors"
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
            title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
          >
            {theme === 'dark' ? <Sun className="w-4 h-4 text-[#FB923C]" /> : <Moon className="w-4 h-4 text-[#6D28D9]" />}
          </button>

          {user ? (
            <div className="flex items-center gap-2">
              <span className="hidden sm:inline text-xs font-medium text-slate-700 dark:text-slate-200 max-w-[140px] truncate">
                {user.displayName || user.email}
              </span>
              <button
                type="button"
                onClick={signOutUser}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border border-[#E5DFF5] dark:border-white/15 text-slate-700 dark:text-slate-200 hover:border-rose-400 whitespace-nowrap"
                title="Sign out"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={signInWithGoogle}
              disabled={authLoading}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border border-[#8B5CF6]/40 bg-[#F3EEFF] dark:bg-[#1E193E] text-[#5B21B6] dark:text-white hover:opacity-95 whitespace-nowrap"
            >
              <LogIn className="w-3.5 h-3.5" />
              Sign In
            </button>
          )}

          <button
            type="button"
            onClick={() => setActiveTab('studio')}
            className="hidden sm:inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-gradient-to-r from-[#6D28D9] to-[#1D4ED8] text-white hover:opacity-95 transition-opacity whitespace-nowrap shrink-0"
          >
            <PlusCircle className="w-3.5 h-3.5" />
            Create Episode
          </button>
        </div>
      </header>

      {/* Main Body */}
      <div className="flex-1 flex min-w-0">
        <aside aria-label="Workspace navigation" className="hidden lg:flex w-60 shrink-0 flex-col border-r border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#0D1020] p-4 justify-between">
          <div className="space-y-1">
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[#F3EEFF] dark:bg-[#1E193E] text-[#5B21B6] dark:text-white font-semibold'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-[#F8F7FC] dark:hover:bg-white/5 hover:text-[#18122B] dark:hover:text-white'
                  }`}
                >
                  <span className={active ? 'text-[#6D28D9] dark:text-[#22D3EE]' : ''}>
                    {item.icon}
                  </span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>

          {currentEpisode && (
            <div className="rounded-xl border border-[#E5DFF5] dark:border-white/10 bg-[#FAF8FF] dark:bg-white/[0.03] p-3.5 space-y-1.5">
              <div className="text-[11px] font-medium text-[#5B21B6] dark:text-[#C4B5FD]">
                Active Episode
              </div>
              <div className="font-display font-semibold text-xs text-[#18122B] dark:text-white line-clamp-2">
                {currentEpisode.plan.title}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-300">
                {currentEpisode.plan.language} · {currentEpisode.dialogue.length} turns
              </div>
            </div>
          )}
        </aside>

        {mobileMenuOpen && (
          <div className="fixed inset-0 z-40 lg:hidden flex">
            <div className="fixed inset-0 bg-black/50" onClick={() => setMobileMenuOpen(false)} />
            <nav aria-label="Mobile workspace" className="relative z-50 w-64 bg-white dark:bg-[#0D1020] border-r border-[#E5DFF5] dark:border-white/10 p-4 space-y-1.5">
              <div className="font-display font-bold text-lg text-[#5B21B6] dark:text-white px-3 py-2">
                Cozyland Studio
              </div>
              {navItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-current={activeTab === item.id ? 'page' : undefined}
                  onClick={() => {
                    setActiveTab(item.id);
                    setMobileMenuOpen(false);
                  }}
                  className={`w-full flex items-center gap-3 px-3.5 py-3 rounded-xl text-sm font-medium ${
                    activeTab === item.id
                      ? 'bg-[#F3EEFF] dark:bg-[#1E193E] text-[#5B21B6] dark:text-white'
                      : 'text-slate-700 dark:text-slate-300'
                  }`}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              ))}
            </nav>
          </div>
        )}

        <main className="flex-1 min-w-0 p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto w-full">
          {!firebaseConfigured && (
            <div className="mb-6 rounded-xl border border-amber-400/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Firebase Web App config for project <strong>{projectId}</strong> is not added yet. Paste your registered Web App keys into <code className="font-mono-tabular">firebase-applet-config.json</code> or <code className="font-mono-tabular">VITE_FIREBASE_*</code> env variables to enable Spark Google Sign-In and Cloud Firestore sync.
              </span>
            </div>
          )}

          {authError && (
            <div className="mb-6 rounded-xl border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
              <span>{authError}</span>
              <button type="button" onClick={clearAuthError} className="underline shrink-0">
                Dismiss
              </button>
            </div>
          )}

          {profileError && (
            <div className="mb-6 rounded-xl border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
              <span>{profileError}</span>
              <div className="flex items-center gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    clearProfileError();
                    setReloadNonce((n) => n + 1);
                  }}
                  className="underline font-semibold"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={clearProfileError}
                  className="underline"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {cloudSyncError && (
            <div className="mb-6 rounded-xl border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
              <span>{cloudSyncError}</span>
              <button
                type="button"
                onClick={() => setCloudSyncError(null)}
                className="underline shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {initialError && (
            <div className="mb-6 rounded-xl border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-4 py-3 text-sm text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
              <span>{initialError}</span>
              <button
                type="button"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="underline text-xs font-semibold shrink-0"
              >
                Retry
              </button>
            </div>
          )}

          {activeTab === 'studio' && (
            <StudioCreateView
              defaultLanguage={defaultLanguage}
              defaultDuration={defaultDuration}
              defaultStyle={defaultStyle}
              liveState={liveState}
              recentEpisodes={episodes}
              episodesLoading={initialLoading}
              episodesLoadError={initialError || profileError}
              onRetryLoadEpisodes={() => setReloadNonce((n) => n + 1)}
              isSignedIn={Boolean(user)}
              usageSummary={usageSummary}
              onSignIn={signInWithGoogle}
              onGenerate={handleGenerate}
              onCancelGeneration={handleCancelGeneration}
              onRetryAudio={handleRetryAudio}
              onOpenEpisode={handleOpenEpisode}
            />
          )}

          {activeTab !== 'studio' && !user && activeTab !== 'settings' ? (
            <SignInRequiredCard
              firebaseConfigured={firebaseConfigured}
              projectId={projectId}
              onSignIn={signInWithGoogle}
            />
          ) : initialLoading && activeTab !== 'studio' ? (
            <WorkspaceSkeleton />
          ) : (
            <>
              {activeTab === 'transcript' &&
                (currentEpisode ? (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    {(() => {
                      const matchesLiveEpisode = liveState.partialEpisode?.id === currentEpisode.id;
                      return (
                        <TranscriptChatView
                          episode={currentEpisode}
                          currentTimeSec={currentTimeSec}
                          isPlaying={isPlaying}
                          onSeekTo={handleSeekTo}
                          onPlayingChange={setIsPlaying}
                          onEpisodeUpdate={upsertEpisode}
                          onRetryAudio={handleRetryAudio}
                          onUploadAudio={handleUploadEpisodeAudio}
                          isRetryingAudio={isRetryingAudio && matchesLiveEpisode}
                          audioRetryStatus={matchesLiveEpisode ? liveState.statusMessage : undefined}
                          audioRetryError={matchesLiveEpisode ? liveState.error : null}
                          usageSummary={usageSummary}
                        />
                      );
                    })()}
                  </Suspense>
                ) : (
                  <EmptyEpisodeNotice onGoStudio={() => setActiveTab('studio')} />
                ))}

              {activeTab === 'voices' && (
                <Suspense fallback={<WorkspaceSkeleton />}>
                  <VoiceStudioView
                    uid={user?.uid}
                    voiceConfig={voiceConfig}
                    onVoiceConfigChange={setVoiceConfig}
                    profiles={voiceProfiles}
                    onProfilesChange={setVoiceProfiles}
                    onProfileSaved={(prof) => {
                      if (user?.uid && firebaseConfigured) {
                        void ensureUserProfile()
                          .then(() =>
                            saveVoiceProfileToFirestore(user.uid, prof).catch((err) =>
                              setCloudSyncError(formatFirestoreUiError(err, 'saving voice preset'))
                            )
                          )
                          .catch(() => undefined);
                      }
                    }}
                    onProfileDeleted={(pid) => {
                      if (user?.uid && firebaseConfigured) {
                        deleteVoiceProfileFromFirestore(user.uid, pid).catch((err) =>
                          setCloudSyncError(formatFirestoreUiError(err, 'deleting voice preset'))
                        );
                      }
                    }}
                    onAudioLabItemChanged={(item: AudioLabAnalysisResult) => {
                      if (user?.uid && firebaseConfigured) {
                        void ensureUserProfile()
                          .then(() =>
                            upsertAudioLabItemInFirestore(user.uid, item).catch((err) =>
                              setCloudSyncError(
                                formatFirestoreUiError(err, 'saving Audio Voice Lab item')
                              )
                            )
                          )
                          .catch(() => undefined);
                      }
                    }}
                    onAudioLabItemDeleted={(assetId) => {
                      if (user?.uid && firebaseConfigured) {
                        deleteAudioLabItemFromFirestore(user.uid, assetId).catch((err) =>
                          setCloudSyncError(
                            formatFirestoreUiError(err, 'deleting Audio Voice Lab item')
                          )
                        );
                      }
                    }}
                    episodes={episodes}
                    onAttachLabAudioToEpisode={handleAttachLabAudioToEpisode}
                    defaultLanguage={defaultLanguage}
                  />
                </Suspense>
              )}

              {activeTab === 'library' && (
                <Suspense fallback={<WorkspaceSkeleton />}>
                  <LibraryView
                    episodes={episodes}
                    loadError={initialError || profileError}
                    onRetryLoad={() => setReloadNonce((n) => n + 1)}
                    onOpenEpisode={handleOpenEpisode}
                    onEpisodeUpdated={upsertEpisode}
                    onEpisodeDeleted={(id) => {
                      setEpisodes((prev) => prev.filter((e) => e.id !== id));
                      if (currentEpisodeId === id) {
                        setIsPlaying(false);
                        setCurrentEpisodeId(null);
                      }
                      if (user?.uid) {
                        void deleteCachedAudioBlob(user.uid, 'episode', id);
                        if (firebaseConfigured) {
                          deleteEpisodeFromFirestore(user.uid, id).catch((err) =>
                            setCloudSyncError(
                              formatFirestoreUiError(err, 'deleting episode from Cloud Firestore')
                            )
                          );
                        }
                      }
                    }}
                    onGoCreate={() => setActiveTab('studio')}
                  />
                </Suspense>
              )}

              {activeTab === 'settings' && (
                <Suspense fallback={<WorkspaceSkeleton />}>
                  <SettingsView
                    theme={theme}
                    onThemeChange={setTheme}
                    defaultLanguage={defaultLanguage}
                    onDefaultLanguageChange={setDefaultLanguage}
                    defaultDuration={defaultDuration}
                    onDefaultDurationChange={setDefaultDuration}
                    defaultStyle={defaultStyle}
                    onDefaultStyleChange={setDefaultStyle}
                    firebaseProjectId={projectId}
                    firebaseConfigured={firebaseConfigured}
                    userEmail={user?.email || null}
                    storageStats={storageStats}
                    usageSummary={usageSummary}
                    serverPersistenceMode={serverPersistenceMode}
                    onImportLegacyWorkspace={handleImportLegacyWorkspace}
                    legacyImporting={legacyImporting}
                    legacyImportMessage={legacyImportMessage}
                  />
                </Suspense>
              )}
            </>
          )}
        </main>
      </div>

      {/* Persistent Bottom Audio Player */}
      {currentEpisode && user && (
        <Suspense fallback={null}>
          <AudioPlayerBar
            uid={user.uid}
            episode={currentEpisode}
            currentTimeSec={currentTimeSec}
            isPlaying={isPlaying}
            seekTargetSec={seekTargetSec}
            onClearSeekTarget={() => setSeekTargetSec(null)}
            onTimeUpdate={setCurrentTimeSec}
            onPlayingChange={setIsPlaying}
            onSeekTo={handleSeekTo}
            onOpenTranscript={() => setActiveTab('transcript')}
            onRetryAudio={handleRetryAudio}
            isRetryingAudio={isRetryingAudio}
          />
        </Suspense>
      )}
    </div>
  );
}

const WorkspaceSkeleton: React.FC = () => (
  <div className="space-y-6 animate-pulse" aria-busy="true" aria-label="Loading view">
    <div className="h-44 rounded-2xl bg-[#EAE4F7] dark:bg-white/5" />
    <div className="h-64 rounded-2xl bg-[#EAE4F7] dark:bg-white/5" />
  </div>
);

const EmptyEpisodeNotice: React.FC<{ onGoStudio: () => void }> = ({ onGoStudio }) => (
  <div className="rounded-2xl border border-dashed border-[#D8CFF2] dark:border-white/15 bg-white dark:bg-[#111526] p-12 text-center space-y-3">
    <h1 className="font-display font-bold text-xl text-[#18122B] dark:text-white">
      No episode selected yet
    </h1>
    <p className="text-sm text-slate-600 dark:text-slate-300 max-w-md mx-auto">
      Generate a music podcast from a single line in the Studio or pick a saved episode from your Library.
    </p>
    <button
      type="button"
      onClick={onGoStudio}
      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold bg-gradient-to-r from-[#6D28D9] to-[#BE185D] text-white hover:opacity-95 transition-opacity"
    >
      <Sparkles className="w-4 h-4" />
      Go to Studio
    </button>
  </div>
);

const SignInRequiredCard: React.FC<{
  firebaseConfigured: boolean;
  projectId: string;
  onSignIn: () => void;
}> = ({ firebaseConfigured, projectId, onSignIn }) => (
  <div className="rounded-2xl border border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#111526] p-10 text-center space-y-4 max-w-lg mx-auto my-8">
    <h1 className="font-display font-bold text-xl text-[#18122B] dark:text-white">
      Sign in to access your private studio
    </h1>
    <p className="text-sm text-slate-600 dark:text-slate-300">
      {firebaseConfigured
        ? 'Your generated music podcasts, Audio Voice Lab uploads, and voice presets are strictly isolated to your Google account.'
        : `Add your Firebase Web App config for "${projectId}" first so Google Sign-In can authenticate your studio session.`}
    </p>
    <button
      type="button"
      onClick={onSignIn}
      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold bg-gradient-to-r from-[#6D28D9] to-[#BE185D] text-white hover:opacity-95 transition-opacity"
    >
      <LogIn className="w-4 h-4" />
      Sign in with Google
    </button>
  </div>
);
