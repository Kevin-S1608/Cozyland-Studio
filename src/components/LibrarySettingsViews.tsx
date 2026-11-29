import React, { useMemo, useState } from 'react';
import {
  Check,
  Database,
  Edit3,
  Loader2,
  Moon,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { apiJson } from '../lib/api';
import {
  type Episode,
  PODCAST_DURATIONS,
  PODCAST_STYLES,
  type PodcastDuration,
  type PodcastLanguage,
  type PodcastStyle,
  SUPPORTED_LANGUAGES,
  type UserDailyUsageSummary,
} from '../types/podcast';
import { formatTime } from '../lib/format';
import { CoverArtwork } from './CoverArtwork';

interface LibraryViewProps {
  episodes: Episode[];
  loadError?: string | null;
  onRetryLoad?: () => void;
  onOpenEpisode: (ep: Episode) => void;
  onEpisodeUpdated: (ep: Episode) => void;
  onEpisodeDeleted: (id: string) => void;
  onGoCreate: () => void;
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  episodes,
  loadError = null,
  onRetryLoad,
  onOpenEpisode,
  onEpisodeUpdated,
  onEpisodeDeleted,
  onGoCreate,
}) => {
  const [search, setSearch] = useState('');
  const [filterLang, setFilterLang] = useState<string>('ALL');
  const [filterStyle, setFilterStyle] = useState<string>('ALL');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState<string>('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return episodes.filter((ep) => {
      if (filterLang !== 'ALL' && ep.plan.language !== filterLang) return false;
      if (filterStyle !== 'ALL' && ep.plan.style !== filterStyle) return false;
      if (!q) return true;
      return (
        ep.plan.title.toLowerCase().includes(q) ||
        ep.topicInput.toLowerCase().includes(q) ||
        ep.plan.topicOverview.toLowerCase().includes(q)
      );
    });
  }, [episodes, search, filterLang, filterStyle]);

  const handleRename = async (ep: Episode) => {
    const nextTitle = editTitle.trim();
    if (!nextTitle) return;
    setLibraryError(null);
    try {
      const res = await apiJson<{ episode: Episode }>(`/api/episodes/${ep.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: nextTitle }),
      });
      onEpisodeUpdated(res.episode);
      setEditingId(null);
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : 'Unable to rename episode right now.');
      setEditingId(null);
    }
  };

  const handleDelete = async (id: string) => {
    setLibraryError(null);
    try {
      await apiJson(`/api/episodes/${id}`, { method: 'DELETE' });
      onEpisodeDeleted(id);
      setConfirmDeleteId(null);
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : 'Unable to delete episode right now.');
      setConfirmDeleteId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="font-display font-bold text-2xl text-[#18122B] dark:text-white">
            Podcast Library
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-300 mt-1">
            Search, filter, rename, or resume playback of your saved episodes.
          </p>
        </div>

        <button
          type="button"
          onClick={onGoCreate}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold bg-gradient-to-r from-[#6D28D9] to-[#BE185D] text-white self-start whitespace-nowrap"
        >
          <Sparkles className="w-4 h-4" />
          New Episode
        </button>
      </div>

      {/* Search & Filter Bar */}
      <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
        <div className="sm:col-span-6 relative">
          <Search className="w-4 h-4 text-slate-500 dark:text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search episodes by title or topic"
            placeholder="Search episodes by title or topic..."
            className="w-full pl-10 pr-4 py-2.5 rounded-xl text-sm bg-white dark:bg-[#111526] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white placeholder:text-slate-500 dark:placeholder:text-slate-400 focus:outline-none focus:border-[#8B5CF6]"
          />
        </div>

        <div className="sm:col-span-3">
          <select
            value={filterLang}
            onChange={(e) => setFilterLang(e.target.value)}
            aria-label="Filter by language"
            className="w-full px-3.5 py-2.5 rounded-xl text-sm bg-white dark:bg-[#111526] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
          >
            <option value="ALL">All Languages</option>
            {SUPPORTED_LANGUAGES.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </div>

        <div className="sm:col-span-3">
          <select
            value={filterStyle}
            onChange={(e) => setFilterStyle(e.target.value)}
            aria-label="Filter by style"
            className="w-full px-3.5 py-2.5 rounded-xl text-sm bg-white dark:bg-[#111526] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
          >
            <option value="ALL">All Styles</option>
            {PODCAST_STYLES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Library Error Banner */}
      {libraryError && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
          <span>{libraryError}</span>
          <button type="button" onClick={() => setLibraryError(null)} className="underline shrink-0">
            Dismiss
          </button>
        </div>
      )}

      {loadError && episodes.length > 0 && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-4 py-3 text-xs text-amber-800 dark:text-amber-200 flex items-center justify-between gap-3">
          <span>{loadError}</span>
          {onRetryLoad && (
            <button
              type="button"
              onClick={onRetryLoad}
              className="inline-flex items-center gap-1 font-semibold underline shrink-0"
            >
              <RefreshCw className="w-3 h-3" />
              Retry
            </button>
          )}
        </div>
      )}

      {/* Episodes Grid */}
      {episodes.length === 0 && loadError ? (
        <div className="rounded-2xl border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-10 text-center space-y-3">
          <p className="font-display font-semibold text-base text-rose-800 dark:text-rose-200">
            Unable to load episodes from Cloud Firestore
          </p>
          <p className="text-xs text-rose-700 dark:text-rose-300 max-w-xl mx-auto">
            {loadError}
          </p>
          {onRetryLoad && (
            <button
              type="button"
              onClick={onRetryLoad}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-rose-600 text-white hover:bg-rose-700"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Retry Loading
            </button>
          )}
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[#D8CFF2] dark:border-white/15 bg-white dark:bg-[#111526] p-10 text-center space-y-2">
          <p className="font-display font-semibold text-base text-[#18122B] dark:text-white">
            {episodes.length === 0 ? 'No episodes saved yet' : 'No matching episodes found'}
          </p>
          <p className="text-xs text-slate-600 dark:text-slate-300">
            {episodes.length === 0
              ? 'Create a new podcast episode in the Studio to save it to your library.'
              : 'Try clearing your filters or create a brand-new episode from a single line.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filtered.map((ep) => (
            <div
              key={ep.id}
              className="rounded-2xl border border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#111526] p-4 flex gap-4 items-start"
            >
              <CoverArtwork episode={ep} size="md" />

              <div className="min-w-0 flex-1 space-y-2">
                <div className="text-xs text-slate-600 dark:text-slate-300">
                  {ep.plan.language} · {ep.plan.style} · {formatTime(ep.totalDurationSec)}
                  {ep.audioProvider === 'user-upload'
                    ? ' · Custom Audio'
                    : ep.audioProvider !== 'gemini-tts'
                      ? ' · Script Only'
                      : ''}
                </div>

                {editingId === ep.id ? (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      aria-label="Episode title"
                      className="flex-1 px-2.5 py-1 rounded-lg text-sm bg-[#F8F7FC] dark:bg-[#090B14] border border-[#8B5CF6] text-[#18122B] dark:text-white"
                    />
                    <button
                      type="button"
                      onClick={() => handleRename(ep)}
                      className="p-1.5 rounded-lg bg-emerald-600 text-white"
                      aria-label="Save title"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="p-1.5 rounded-lg bg-slate-200 dark:bg-white/10"
                      aria-label="Cancel rename"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : (
                  <h3 className="font-display font-semibold text-base text-[#18122B] dark:text-white line-clamp-2">
                    {ep.plan.title}
                  </h3>
                )}

                <p className="text-xs text-slate-600 dark:text-slate-300 line-clamp-2">
                  {ep.plan.topicOverview}
                </p>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => onOpenEpisode(ep)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#6D28D9] text-white hover:bg-[#5B21B6] whitespace-nowrap"
                  >
                    <Play className="w-3.5 h-3.5" />
                    Play &amp; Transcript
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingId(ep.id);
                      setEditTitle(ep.plan.title);
                    }}
                    className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:text-[#6D28D9] dark:hover:text-[#C4B5FD]"
                    aria-label="Rename episode"
                    title="Rename episode"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>

                  {confirmDeleteId === ep.id ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleDelete(ep.id)}
                        className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-rose-600 text-white"
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="px-2 py-1 rounded-lg text-xs text-slate-600 dark:text-slate-300"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(ep.id)}
                      className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-400"
                      aria-label="Delete episode"
                      title="Delete episode"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export interface UserStorageStats {
  episodeAudioCount: number;
  audioLabCount: number;
  totalBytes: number;
  quotaBytes: number;
  persistenceMode?: 'persistent-dir' | 'ephemeral-local';
}

interface SettingsViewProps {
  theme: 'light' | 'dark';
  onThemeChange: (theme: 'light' | 'dark') => void;
  defaultLanguage: PodcastLanguage;
  onDefaultLanguageChange: (lang: PodcastLanguage) => void;
  defaultDuration: PodcastDuration;
  onDefaultDurationChange: (dur: PodcastDuration) => void;
  defaultStyle: PodcastStyle;
  onDefaultStyleChange: (style: PodcastStyle) => void;
  firebaseProjectId?: string;
  firebaseConfigured?: boolean;
  userEmail?: string | null;
  storageStats?: UserStorageStats | null;
  usageSummary?: UserDailyUsageSummary | null;
  serverPersistenceMode?: 'persistent-dir' | 'ephemeral-local' | null;
  onImportLegacyWorkspace?: () => void;
  legacyImporting?: boolean;
  legacyImportMessage?: string | null;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  theme,
  onThemeChange,
  defaultLanguage,
  onDefaultLanguageChange,
  defaultDuration,
  onDefaultDurationChange,
  defaultStyle,
  onDefaultStyleChange,
  firebaseProjectId = 'cozyland-studio-45b3f',
  firebaseConfigured = false,
  userEmail,
  storageStats,
  usageSummary = null,
  serverPersistenceMode = null,
  onImportLegacyWorkspace,
  legacyImporting = false,
  legacyImportMessage,
}) => {
  const effectivePersistence = storageStats?.persistenceMode || serverPersistenceMode;
  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="font-display font-bold text-2xl text-[#18122B] dark:text-white">
          Studio Settings
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-300 mt-1">
          Personalize your studio theme, default music podcast preferences, and private account storage.
        </p>
      </div>

      {/* Theme Appearance */}
      <section className="rounded-2xl border border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#111526] p-5 space-y-4">
        <h2 className="font-display font-semibold text-base text-[#18122B] dark:text-white">
          Appearance
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            aria-pressed={theme === 'light'}
            onClick={() => onThemeChange('light')}
            className={`flex items-center gap-3 p-4 rounded-xl border text-left transition-colors ${
              theme === 'light'
                ? 'border-[#8B5CF6] bg-[#F3EEFF] text-[#18122B]'
                : 'border-[#E5DFF5] dark:border-white/10 text-slate-700 dark:text-slate-200'
            }`}
          >
            <Sun className="w-5 h-5 text-[#C2410C] dark:text-[#FB923C]" />
            <div>
              <div className="font-semibold text-sm">Light Studio</div>
              <div className="text-xs opacity-90">Soft lavender &amp; bright studio surfaces</div>
            </div>
          </button>

          <button
            type="button"
            aria-pressed={theme === 'dark'}
            onClick={() => onThemeChange('dark')}
            className={`flex items-center gap-3 p-4 rounded-xl border text-left transition-colors ${
              theme === 'dark'
                ? 'border-[#8B5CF6] bg-[#1E193E] text-white'
                : 'border-[#E5DFF5] dark:border-white/10 text-slate-700 dark:text-slate-200'
            }`}
          >
            <Moon className="w-5 h-5 text-[#0E7490] dark:text-[#22D3EE]" />
            <div>
              <div className="font-semibold text-sm">Dark Studio</div>
              <div className="text-xs opacity-90">Deep navy canvas with glowing violet &amp; cyan accents</div>
            </div>
          </button>
        </div>
      </section>

      {/* Default Generation Preferences */}
      <section className="rounded-2xl border border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#111526] p-5 space-y-4">
        <h2 className="font-display font-semibold text-base text-[#18122B] dark:text-white">
          Default Podcast Preferences
        </h2>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label htmlFor="settings-default-lang" className="text-xs font-semibold text-slate-700 dark:text-slate-200 block mb-1.5">
              Default Language
            </label>
            <select
              id="settings-default-lang"
              value={defaultLanguage}
              onChange={(e) => onDefaultLanguageChange(e.target.value as PodcastLanguage)}
              className="w-full px-3 py-2.5 rounded-xl text-sm bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
            >
              {SUPPORTED_LANGUAGES.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="settings-default-dur" className="text-xs font-semibold text-slate-700 dark:text-slate-200 block mb-1.5">
              Default Length
            </label>
            <select
              id="settings-default-dur"
              value={defaultDuration}
              onChange={(e) => onDefaultDurationChange(e.target.value as PodcastDuration)}
              className="w-full px-3 py-2.5 rounded-xl text-sm bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
            >
              {PODCAST_DURATIONS.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="settings-default-style" className="text-xs font-semibold text-slate-700 dark:text-slate-200 block mb-1.5">
              Default Style
            </label>
            <select
              id="settings-default-style"
              value={defaultStyle}
              onChange={(e) => onDefaultStyleChange(e.target.value as PodcastStyle)}
              className="w-full px-3 py-2.5 rounded-xl text-sm bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
            >
              {PODCAST_STYLES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {/* Firebase Account Isolation & Free-Tier Storage */}
      <section className="rounded-2xl border border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#111526] p-5 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Database className="w-4 h-4 text-[#0E7490] dark:text-[#22D3EE]" />
            <h2 className="font-display font-semibold text-base text-[#18122B] dark:text-white">
              Account Isolation &amp; Free-Tier Storage (Spark Plan)
            </h2>
          </div>
          <span className="inline-flex items-center gap-1.5 text-xs font-mono-tabular text-emerald-700 dark:text-emerald-300">
            <ShieldCheck className="w-3.5 h-3.5" />
            {firebaseProjectId}
          </span>
        </div>

        <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          {firebaseConfigured
            ? userEmail
              ? `Signed in as ${userEmail}. Episodes, transcripts, voice presets, and preferences are isolated to your account in Cloud Firestore (Spark free tier). Generated WAVs and Audio Voice Lab files are stored per-user on the Express backend and cached in your browser's IndexedDB—zero Blaze billing or paid Firebase Storage required.`
              : 'Firebase Web App configuration detected (Spark Authentication + Cloud Firestore). Sign in with Google from the top bar to sync your private podcast library.'
            : `Backend Firebase ID token verification is configured for "${firebaseProjectId}" (Spark free tier). Add your registered Web App keys (firebase-applet-config.json or VITE_FIREBASE_* env vars) to enable Google Sign-In and Cloud Firestore sync.`}
        </p>

        {userEmail && usageSummary && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-xl border border-[#E5DFF5] dark:border-white/10 bg-[#FAF8FF] dark:bg-white/[0.02] p-3.5 text-xs">
            <div>
              <div className="text-slate-500 dark:text-slate-400">Daily Podcasts Remaining</div>
              <div className="font-mono-tabular font-semibold text-[#5B21B6] dark:text-[#C4B5FD] mt-0.5">
                {usageSummary.podcast.remaining} / {usageSummary.podcast.limit} ({usageSummary.podcast.used} used)
              </div>
            </div>
            <div>
              <div className="text-slate-500 dark:text-slate-400">Daily AI Audio Remaining</div>
              <div className="font-mono-tabular font-semibold text-[#0E7490] dark:text-[#22D3EE] mt-0.5">
                {usageSummary.audio.remaining} / {usageSummary.audio.limit} ({usageSummary.audio.used} used)
              </div>
            </div>
            <div>
              <div className="text-slate-500 dark:text-slate-400">Daily Allowance Reset</div>
              <div className="font-mono-tabular font-semibold text-[#18122B] dark:text-white mt-0.5">
                00:00 UTC ({usageSummary.dateKeyUtc})
              </div>
            </div>
          </div>
        )}

        {userEmail && storageStats && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-xl border border-[#E5DFF5] dark:border-white/10 bg-[#FAF8FF] dark:bg-white/[0.02] p-3.5 text-xs">
            <div>
              <div className="text-slate-500 dark:text-slate-400">Backend Audio Used</div>
              <div className="font-mono-tabular font-semibold text-[#18122B] dark:text-white mt-0.5">
                {(storageStats.totalBytes / (1024 * 1024)).toFixed(2)} MB /{' '}
                {Math.round(storageStats.quotaBytes / (1024 * 1024))} MB
              </div>
            </div>
            <div>
              <div className="text-slate-500 dark:text-slate-400">Episode WAV Masters</div>
              <div className="font-mono-tabular font-semibold text-[#18122B] dark:text-white mt-0.5">
                {storageStats.episodeAudioCount} stored
              </div>
            </div>
            <div>
              <div className="text-slate-500 dark:text-slate-400">Audio Voice Lab Items</div>
              <div className="font-mono-tabular font-semibold text-[#18122B] dark:text-white mt-0.5">
                {storageStats.audioLabCount} sessions
              </div>
            </div>
          </div>
        )}

        <div className="rounded-xl border border-[#E5DFF5] dark:border-white/10 bg-[#FAF8FF] dark:bg-[#090B14] p-3.5 space-y-1.5 text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
          <div className="font-semibold text-[#18122B] dark:text-white">
            Free-Tier Quotas &amp; Limitations
          </div>
          <ul className="list-disc pl-4 space-y-1">
            <li>
              <strong>Firebase Spark Plan:</strong> Cloud Firestore allows 50k reads, 20k writes, and 20k deletes/day (1 GiB total storage, 1 MiB max per episode document). Firebase Storage / Blaze billing is not used.
            </li>
            <li>
              <strong>Backend &amp; Browser Audio Limits:</strong> 200 MB per-user server audio quota, 15 MB max upload per track (10 MB for voice calibration), and up to 24 cached audio tracks (40 MB max/file) in browser IndexedDB.
            </li>
            <li>
              <strong>Server Storage Persistence:</strong>{' '}
              {effectivePersistence === 'persistent-dir'
                ? 'Active mode: Persistent directory (COZYLAND_DATA_DIR mounted). Server WAV files survive restarts on this host.'
                : effectivePersistence === 'ephemeral-local'
                ? 'Active mode: Ephemeral local disk (COZYLAND_DATA_DIR not set). Server WAV files can reset on container restart; transcripts stay in Firestore and audio can be re-synthesized anytime.'
                : 'On stateless containers without a mounted persistent disk (COZYLAND_DATA_DIR), server WAV files can reset on restart; transcripts remain safe in Firestore and audio can be re-synthesized anytime.'}
            </li>
            <li>
              <strong>Browser Cache Scope:</strong> Browser IndexedDB audio cache lives inside the current browser on this device (switching browsers or devices re-downloads from the server if still present, or lets you re-synthesize in one click).
            </li>
          </ul>
        </div>

        {userEmail && onImportLegacyWorkspace && (
          <div className="pt-2 border-t border-[#EEEAF9] dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-slate-600 dark:text-slate-300">
              Have episodes created before account sign-in? Import legacy workspace data into your personal account safely.
            </div>
            <button
              type="button"
              onClick={onImportLegacyWorkspace}
              disabled={legacyImporting}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border border-[#E5DFF5] dark:border-white/15 hover:border-[#8B5CF6] text-[#18122B] dark:text-white disabled:opacity-50 whitespace-nowrap"
            >
              {legacyImporting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5 text-[#8B5CF6]" />
              )}
              {legacyImporting ? 'Importing...' : 'Import Legacy Workspace'}
            </button>
          </div>
        )}

        {legacyImportMessage && (
          <p className="text-xs text-[#5B21B6] dark:text-[#C4B5FD]">{legacyImportMessage}</p>
        )}
      </section>
    </div>
  );
};
