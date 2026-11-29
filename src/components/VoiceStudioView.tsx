import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  AudioWaveform,
  Check,
  Download,
  Globe,
  Loader2,
  Mic,
  Music2,
  Play,
  Save,
  ShieldCheck,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Volume2,
  Wand2,
} from 'lucide-react';
import { apiDownloadWithAuth, apiFetchBlob, apiJson } from '../lib/api';
import {
  deleteCachedAudioBlob,
  getCachedAudioBlob,
  putCachedAudioBlob,
} from '../lib/localAudioCache';
import { DEFAULT_HOST_VOICE_CONFIG } from '../lib/voiceDefaults';
import {
  type AudioLabAnalysisResult,
  type DialogueTurn,
  type EnergyLevel,
  type Episode,
  type ExpressivenessLevel,
  GEMINI_VOICE_CATALOG,
  type HostVoiceConfig,
  type PauseStyle,
  type PodcastLanguage,
  SUPPORTED_LANGUAGES,
  type VoiceDeliveryStyle,
  type VoiceProfile,
} from '../types/podcast';
import RIYA_AVATAR from '../assets/images/host_riya_avatar_160.webp';
import ARJUN_AVATAR from '../assets/images/host_arjun_avatar_160.webp';

const EXPRESSIVENESS_OPTIONS: ExpressivenessLevel[] = ['Calm', 'Balanced', 'Expressive', 'Dramatic'];
const ENERGY_OPTIONS: EnergyLevel[] = ['Relaxed', 'Warm', 'Upbeat', 'High-Energy'];
const DELIVERY_STYLES: VoiceDeliveryStyle[] = [
  'Conversational',
  'Storyteller',
  'Journalist',
  'Educator',
  'Tech Analyst',
];
const PAUSE_STYLES: PauseStyle[] = ['Tight', 'Natural', 'Thoughtful'];

interface VoiceStudioViewProps {
  uid?: string;
  voiceConfig: { Riya: HostVoiceConfig; Arjun: HostVoiceConfig };
  onVoiceConfigChange: (next: { Riya: HostVoiceConfig; Arjun: HostVoiceConfig }) => void;
  profiles: VoiceProfile[];
  onProfilesChange: (profiles: VoiceProfile[]) => void;
  onProfileSaved?: (profile: VoiceProfile) => void;
  onProfileDeleted?: (profileId: string) => void;
  onAudioLabItemChanged?: (item: AudioLabAnalysisResult) => void;
  onAudioLabItemDeleted?: (assetId: string) => void;
  episodes?: Episode[];
  onAttachLabAudioToEpisode?: (episode: Episode, assetId: string, durationSec: number) => Promise<void>;
  defaultLanguage: PodcastLanguage;
}

export const VoiceStudioView: React.FC<VoiceStudioViewProps> = ({
  uid,
  voiceConfig,
  onVoiceConfigChange,
  profiles,
  onProfilesChange,
  onProfileSaved,
  onProfileDeleted,
  onAudioLabItemChanged,
  onAudioLabItemDeleted,
  episodes = [],
  onAttachLabAudioToEpisode,
  defaultLanguage,
}) => {
  const [previewLang, setPreviewLang] = useState<PodcastLanguage>(defaultLanguage);
  const [previewingHost, setPreviewingHost] = useState<'Riya' | 'Arjun' | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);

  const [presetName, setPresetName] = useState<string>('');
  const [presetHost, setPresetHost] = useState<'Riya' | 'Arjun'>('Riya');
  const [savingPreset, setSavingPreset] = useState<boolean>(false);
  const [presetMessage, setPresetMessage] = useState<string | null>(null);

  // Authorized Custom Voice Calibration state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [sampleObjectUrl, setSampleObjectUrl] = useState<string | null>(null);
  const [sampleDurationSec, setSampleDurationSec] = useState<number>(0);
  const [importHost, setImportHost] = useState<'Riya' | 'Arjun'>('Riya');
  const [importProfileName, setImportProfileName] = useState<string>('');
  const [consentConfirmed, setConsentConfirmed] = useState<boolean>(false);
  const [importing, setImporting] = useState<boolean>(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importSuccess, setImportSuccess] = useState<{
    transcript: string;
    note: string;
    profile: VoiceProfile;
  } | null>(null);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // =========================================================================
  // Audio Voice Lab State (Import -> Understand -> Transform -> Synthesize)
  // =========================================================================
  const [labItems, setLabItems] = useState<AudioLabAnalysisResult[]>([]);
  const [activeLabItem, setActiveLabItem] = useState<AudioLabAnalysisResult | null>(null);
  const [labUploading, setLabUploading] = useState<boolean>(false);
  const [labAnalyzing, setLabAnalyzing] = useState<boolean>(false);
  const [labError, setLabError] = useState<string | null>(null);
  const [attachTargetEpisodeId, setAttachTargetEpisodeId] = useState<string>('');
  const [attachingEpisode, setAttachingEpisode] = useState<boolean>(false);
  const [attachSuccessNote, setAttachSuccessNote] = useState<string | null>(null);

  const [labEditedText, setLabEditedText] = useState<string>('');
  const [labSpeaker, setLabSpeaker] = useState<'Riya' | 'Arjun'>('Riya');
  const [labLanguage, setLabLanguage] = useState<PodcastLanguage>(defaultLanguage);
  const [labTranslateTarget, setLabTranslateTarget] = useState<PodcastLanguage>(defaultLanguage);
  const [labTranslatedText, setLabTranslatedText] = useState<string>('');
  const [labTranslating, setLabTranslating] = useState<boolean>(false);
  const [labSynthesizing, setLabSynthesizing] = useState<boolean>(false);

  const [labGeneratedUrl, setLabGeneratedUrl] = useState<string | null>(null);
  const [labGeneratedBase64, setLabGeneratedBase64] = useState<string | null>(null);
  const [labGeneratedDuration, setLabGeneratedDuration] = useState<number>(0);

  const [labCommentaryFocus, setLabCommentaryFocus] = useState<string>('');
  const [labCommentaryLoading, setLabCommentaryLoading] = useState<boolean>(false);
  const [labCommentaryDialogue, setLabCommentaryDialogue] = useState<DialogueTurn[]>([]);

  const [labOriginalBlobUrl, setLabOriginalBlobUrl] = useState<string | null>(null);
  const [origAudioStatus, setOrigAudioStatus] = useState<'idle' | 'loading' | 'ready' | 'missing'>('idle');
  const [labGeneratedBlobUrl, setLabGeneratedBlobUrl] = useState<string | null>(null);
  const [genAudioStatus, setGenAudioStatus] = useState<'idle' | 'loading' | 'ready' | 'missing'>('idle');
  const [isPlayingMix, setIsPlayingMix] = useState<boolean>(false);
  const [mixMusicLevel, setMixMusicLevel] = useState<number>(0.35);

  const labOriginalAudioRef = useRef<HTMLAudioElement | null>(null);
  const labGeneratedAudioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    apiJson<{ items: AudioLabAnalysisResult[] }>('/api/voice/lab/items')
      .then((res) => {
        if (Array.isArray(res.items)) {
          setLabItems(res.items);
          if (res.items.length > 0 && !activeLabItem) {
            selectLabItem(res.items[0]);
          }
        }
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (episodes.length > 0 && !episodes.some((ep) => ep.id === attachTargetEpisodeId)) {
      setAttachTargetEpisodeId(episodes[0].id);
    }
  }, [episodes, attachTargetEpisodeId]);

  // Load authenticated blob URL for original uploaded Audio Lab asset (with IndexedDB fallback)
  useEffect(() => {
    const url = activeLabItem?.originalAudioUrl;
    const itemId = activeLabItem?.id;
    if (!url || !itemId) {
      setLabOriginalBlobUrl(null);
      setOrigAudioStatus('idle');
      return;
    }
    if (!url.startsWith('/api')) {
      setLabOriginalBlobUrl(url);
      setOrigAudioStatus('ready');
      return;
    }
    const controller = new AbortController();
    let created: string | null = null;
    let active = true;
    setOrigAudioStatus('loading');

    apiFetchBlob(url, controller.signal)
      .then(({ blob, objectUrl }) => {
        if (!active) {
          URL.revokeObjectURL(objectUrl);
          return;
        }
        created = objectUrl;
        setLabOriginalBlobUrl(objectUrl);
        setOrigAudioStatus('ready');
        void putCachedAudioBlob(uid, 'lab-original', itemId, blob);
      })
      .catch(async () => {
        if (!active || controller.signal.aborted) return;
        const cached = await getCachedAudioBlob(uid, 'lab-original', itemId);
        if (!active) return;
        if (cached) {
          created = URL.createObjectURL(cached);
          setLabOriginalBlobUrl(created);
          setOrigAudioStatus('ready');
        } else {
          setLabOriginalBlobUrl(null);
          setOrigAudioStatus('missing');
        }
      });

    return () => {
      active = false;
      controller.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [uid, activeLabItem?.id, activeLabItem?.originalAudioUrl]);

  // Resolve generated Audio Lab playback URL cleanly (inline base64, auth blob, or IndexedDB fallback)
  useEffect(() => {
    if (labGeneratedBase64) {
      setLabGeneratedBlobUrl(`data:audio/wav;base64,${labGeneratedBase64}`);
      setGenAudioStatus('ready');
      return;
    }
    if (!labGeneratedUrl) {
      setLabGeneratedBlobUrl(null);
      setGenAudioStatus('idle');
      return;
    }
    if (!labGeneratedUrl.startsWith('/api')) {
      setLabGeneratedBlobUrl(labGeneratedUrl);
      setGenAudioStatus('ready');
      return;
    }
    const controller = new AbortController();
    let created: string | null = null;
    let active = true;
    const itemId = activeLabItem?.id;
    setGenAudioStatus('loading');

    apiFetchBlob(labGeneratedUrl, controller.signal)
      .then(({ blob, objectUrl }) => {
        if (!active) {
          URL.revokeObjectURL(objectUrl);
          return;
        }
        created = objectUrl;
        setLabGeneratedBlobUrl(objectUrl);
        setGenAudioStatus('ready');
        if (itemId) void putCachedAudioBlob(uid, 'lab-generated', itemId, blob);
      })
      .catch(async () => {
        if (!active || controller.signal.aborted) return;
        const cached = itemId ? await getCachedAudioBlob(uid, 'lab-generated', itemId) : null;
        if (!active) return;
        if (cached) {
          created = URL.createObjectURL(cached);
          setLabGeneratedBlobUrl(created);
          setGenAudioStatus('ready');
        } else {
          setLabGeneratedBlobUrl(null);
          setGenAudioStatus('missing');
        }
      });

    return () => {
      active = false;
      controller.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [uid, activeLabItem?.id, labGeneratedBase64, labGeneratedUrl]);

  const selectLabItem = (item: AudioLabAnalysisResult) => {
    setActiveLabItem(item);
    setLabEditedText(item.transcript || '');
    setLabTranslatedText(item.translatedText || '');
    if (item.translatedLanguage) {
      setLabTranslateTarget(item.translatedLanguage);
    }
    setLabGeneratedUrl(item.generatedAudioUrl || null);
    setLabGeneratedBase64(null);
    setLabCommentaryDialogue([]);
    setIsPlayingMix(false);
  };

  const updateHost = (host: 'Riya' | 'Arjun', patch: Partial<HostVoiceConfig>) => {
    onVoiceConfigChange({
      ...voiceConfig,
      [host]: { ...voiceConfig[host], ...patch },
    });
  };

  const handlePreviewVoice = async (
    speaker: 'Riya' | 'Arjun',
    configOverride?: HostVoiceConfig
  ) => {
    setPreviewError(null);
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }

    if (previewingHost === speaker && !configOverride) {
      setPreviewingHost(null);
      return;
    }

    const controller = new AbortController();
    previewAbortRef.current = controller;
    setPreviewingHost(speaker);
    try {
      const res = await apiJson<{ audioBase64: string; mimeType: string }>('/api/voice/preview', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          speaker,
          language: previewLang,
          voiceConfig: configOverride || voiceConfig[speaker],
        }),
      });
      if (controller.signal.aborted) return;
      const audio = new Audio(`data:${res.mimeType};base64,${res.audioBase64}`);
      previewAudioRef.current = audio;
      audio.onended = () => setPreviewingHost(null);
      audio.onerror = () => {
        setPreviewingHost(null);
        setPreviewError('Browser could not play the preview WAV audio.');
      };
      await audio.play();
    } catch (err) {
      if ((err as { code?: string }).code === 'REQUEST_CANCELLED') {
        setPreviewingHost(null);
        return;
      }
      setPreviewingHost(null);
      setPreviewError(err instanceof Error ? err.message : 'Preview failed.');
    }
  };

  const handleSavePreset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!presetName.trim()) return;
    setSavingPreset(true);
    setPresetMessage(null);
    try {
      const res = await apiJson<{ profile: VoiceProfile }>('/api/voice/profile', {
        method: 'POST',
        body: JSON.stringify({
          name: presetName.trim(),
          assignedHost: presetHost,
          config: voiceConfig[presetHost],
          isCustomCalibrated: false,
        }),
      });
      onProfilesChange([res.profile, ...profiles.filter((p) => p.id !== res.profile.id)]);
      onProfileSaved?.(res.profile);
      setPresetName('');
      setPresetMessage(`Saved "${res.profile.name}" for ${presetHost}.`);
    } catch (err) {
      setPresetMessage(err instanceof Error ? err.message : 'Failed to save preset.');
    } finally {
      setSavingPreset(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setImportError(null);
    setImportSuccess(null);
    const file = e.target.files?.[0];
    if (!file) return;

    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    if (!['wav', 'mp3', 'm4a', 'flac', 'webm', 'ogg'].includes(ext)) {
      setImportError('Unsupported file format. Choose a WAV, MP3, M4A, or FLAC recording.');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setImportError('File is larger than 10 MB. Upload a concise 5–30 second sample.');
      return;
    }

    if (sampleObjectUrl) URL.revokeObjectURL(sampleObjectUrl);
    const objUrl = URL.createObjectURL(file);
    setSelectedFile(file);
    setSampleObjectUrl(objUrl);

    const probe = new Audio(objUrl);
    probe.onloadedmetadata = () => {
      setSampleDurationSec(Number.isFinite(probe.duration) ? Number(probe.duration.toFixed(1)) : 0);
    };
  };

  const handleCalibrateImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) {
      setImportError('Please select an audio file first.');
      return;
    }
    if (!consentConfirmed) {
      setImportError('You must confirm voice authorization consent before uploading.');
      return;
    }

    setImporting(true);
    setImportError(null);
    setImportSuccess(null);

    try {
      const form = new FormData();
      form.append('audio', selectedFile);
      form.append('assignedHost', importHost);
      form.append('profileName', importProfileName.trim() || `${importHost} Calibrated Voice`);
      form.append('consentConfirmed', 'true');
      form.append('durationSec', String(sampleDurationSec));

      const res = await apiJson<{
        profile: VoiceProfile;
        transcript: string;
        cloningCapabilityNote: string;
      }>('/api/voice/import', {
        method: 'POST',
        body: form,
        timeoutMs: 60000,
      });

      onProfilesChange([res.profile, ...profiles.filter((p) => p.id !== res.profile.id)]);
      onProfileSaved?.(res.profile);
      updateHost(importHost, res.profile.config);
      setImportSuccess({
        transcript: res.transcript,
        note: res.cloningCapabilityNote,
        profile: res.profile,
      });
      setImportProfileName('');
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Failed to analyze voice recording.');
    } finally {
      setImporting(false);
    }
  };

  const handleDeleteProfile = async (id: string) => {
    try {
      await apiJson(`/api/voice/profile/${id}`, { method: 'DELETE' });
      onProfilesChange(profiles.filter((p) => p.id !== id));
      onProfileDeleted?.(id);
      setConfirmDeleteId(null);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Could not delete profile.');
    }
  };

  // Audio Voice Lab Handlers (Upload preserves original audio WITHOUT calling Gemini)
  const handleLabUploadOnly = async (file: File) => {
    setLabError(null);
    setAttachSuccessNote(null);
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    if (!['wav', 'mp3', 'm4a', 'flac', 'webm', 'ogg'].includes(ext)) {
      setLabError('Unsupported format. Please upload WAV, MP3, M4A, FLAC, WEBM, or OGG.');
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setLabError('Audio file exceeds 15 MB studio upload limit.');
      return;
    }

    setLabUploading(true);
    try {
      const probeUrl = URL.createObjectURL(file);
      const durationSec = await new Promise<number>((resolve) => {
        const probe = new Audio(probeUrl);
        probe.onloadedmetadata = () => {
          URL.revokeObjectURL(probeUrl);
          resolve(Number.isFinite(probe.duration) ? Number(probe.duration.toFixed(1)) : 0);
        };
        probe.onerror = () => {
          URL.revokeObjectURL(probeUrl);
          resolve(0);
        };
      });

      const form = new FormData();
      form.append('audio', file);
      form.append('durationSec', String(durationSec));

      const res = await apiJson<{ item: AudioLabAnalysisResult }>('/api/voice/lab/upload', {
        method: 'POST',
        body: form,
        timeoutMs: 60000,
      });

      void putCachedAudioBlob(uid, 'lab-original', res.item.id, file);
      setLabItems((prev) => [res.item, ...prev.filter((i) => i.id !== res.item.id)]);
      selectLabItem(res.item);
      onAudioLabItemChanged?.(res.item);
    } catch (err) {
      setLabError(err instanceof Error ? err.message : 'Unable to upload audio file.');
    } finally {
      setLabUploading(false);
    }
  };

  const handleLabAnalyzeWithAi = async (assetId: string) => {
    if (!assetId || labAnalyzing) return;
    setLabError(null);
    setLabAnalyzing(true);
    try {
      const res = await apiJson<{ item: AudioLabAnalysisResult }>(
        `/api/voice/lab/item/${assetId}/analyze`,
        {
          method: 'POST',
          timeoutMs: 90000,
        }
      );
      setLabItems((prev) => prev.map((i) => (i.id === res.item.id ? res.item : i)));
      selectLabItem(res.item);
      onAudioLabItemChanged?.(res.item);
    } catch (err) {
      setLabError(err instanceof Error ? err.message : 'Unable to analyze uploaded audio.');
    } finally {
      setLabAnalyzing(false);
    }
  };

  const handleAttachLabToEpisode = async () => {
    if (!activeLabItem || !onAttachLabAudioToEpisode || !attachTargetEpisodeId || attachingEpisode) return;
    const targetEp = episodes.find((e) => e.id === attachTargetEpisodeId);
    if (!targetEp) return;
    setLabError(null);
    setAttachSuccessNote(null);
    setAttachingEpisode(true);
    try {
      await onAttachLabAudioToEpisode(targetEp, activeLabItem.id, activeLabItem.durationSec || 0);
      setAttachSuccessNote(`Attached "${activeLabItem.fileName}" to "${targetEp.plan.title}".`);
    } catch (err) {
      setLabError(err instanceof Error ? err.message : 'Unable to attach audio to episode.');
    } finally {
      setAttachingEpisode(false);
    }
  };

  const handleLabTranslate = async () => {
    if (!labEditedText.trim() || labTranslating) return;
    setLabError(null);
    setLabTranslating(true);
    try {
      const res = await apiJson<{ translatedText: string; targetLanguage: PodcastLanguage }>(
        '/api/voice/lab/translate',
        {
          method: 'POST',
          body: JSON.stringify({
            assetId: activeLabItem?.id,
            text: labEditedText.trim(),
            targetLanguage: labTranslateTarget,
          }),
        }
      );
      setLabTranslatedText(res.translatedText);
      if (activeLabItem) {
        const updated = {
          ...activeLabItem,
          transcript: labEditedText.trim(),
          translatedLanguage: res.targetLanguage,
          translatedText: res.translatedText,
        };
        setActiveLabItem(updated);
        onAudioLabItemChanged?.(updated);
      }
    } catch (err) {
      setLabError(err instanceof Error ? err.message : 'Translation failed.');
    } finally {
      setLabTranslating(false);
    }
  };

  const handleLabSynthesize = async (textToSpeak: string, lang: PodcastLanguage) => {
    if (!textToSpeak.trim() || labSynthesizing) return;
    setLabError(null);
    setLabSynthesizing(true);
    try {
      const res = await apiJson<{
        assetId: string;
        audioUrl: string;
        audioBase64: string;
        durationSec: number;
      }>('/api/voice/lab/synthesize', {
        method: 'POST',
        body: JSON.stringify({
          assetId: activeLabItem?.id,
          text: textToSpeak.trim(),
          language: lang,
          speakerLabel: labSpeaker,
          voiceConfig: voiceConfig[labSpeaker],
        }),
        timeoutMs: 90000,
      });
      setLabGeneratedUrl(res.audioUrl);
      setLabGeneratedBase64(res.audioBase64);
      setLabGeneratedDuration(res.durationSec);
      if (activeLabItem) {
        const updated = { ...activeLabItem, generatedAudioUrl: res.audioUrl };
        setActiveLabItem(updated);
        onAudioLabItemChanged?.(updated);
      }
    } catch (err) {
      setLabError(err instanceof Error ? err.message : 'Speech synthesis failed.');
    } finally {
      setLabSynthesizing(false);
    }
  };

  const handleGenerateCommentary = async () => {
    if (!activeLabItem || labCommentaryLoading) return;
    setLabError(null);
    setLabCommentaryLoading(true);
    try {
      const res = await apiJson<{
        assetId: string;
        dialogue: DialogueTurn[];
        audioUrl: string;
        audioBase64: string;
        durationSec: number;
      }>('/api/voice/lab/commentary', {
        method: 'POST',
        body: JSON.stringify({
          assetId: activeLabItem.id,
          language: labLanguage,
          focusNote: labCommentaryFocus.trim() || undefined,
          voiceConfig,
        }),
        timeoutMs: 120000,
      });
      setLabCommentaryDialogue(res.dialogue || []);
      setLabGeneratedUrl(res.audioUrl);
      setLabGeneratedBase64(res.audioBase64);
      setLabGeneratedDuration(res.durationSec);
      const updated = { ...activeLabItem, generatedAudioUrl: res.audioUrl };
      setActiveLabItem(updated);
      onAudioLabItemChanged?.(updated);
    } catch (err) {
      setLabError(err instanceof Error ? err.message : 'Commentary generation failed.');
    } finally {
      setLabCommentaryLoading(false);
    }
  };

  const handleToggleMixedPlayback = () => {
    const orig = labOriginalAudioRef.current;
    const gen = labGeneratedAudioRef.current;
    if (!orig || !gen) return;

    if (isPlayingMix) {
      orig.pause();
      gen.pause();
      setIsPlayingMix(false);
      return;
    }

    orig.currentTime = 0;
    gen.currentTime = 0;
    orig.volume = mixMusicLevel;
    gen.volume = 1;
    Promise.all([orig.play(), gen.play()])
      .then(() => setIsPlayingMix(true))
      .catch(() => setIsPlayingMix(false));
  };

  const handleDeleteLabItem = async (assetId: string) => {
    try {
      await apiJson(`/api/voice/lab/item/${assetId}`, { method: 'DELETE' });
      void deleteCachedAudioBlob(uid, 'lab-original', assetId);
      void deleteCachedAudioBlob(uid, 'lab-generated', assetId);
      const remaining = labItems.filter((i) => i.id !== assetId);
      setLabItems(remaining);
      if (activeLabItem?.id === assetId) {
        if (remaining.length > 0) selectLabItem(remaining[0]);
        else {
          setActiveLabItem(null);
          setLabGeneratedUrl(null);
          setLabGeneratedBase64(null);
          setLabCommentaryDialogue([]);
        }
      }
      onAudioLabItemDeleted?.(assetId);
    } catch (err) {
      setLabError(err instanceof Error ? err.message : 'Failed to delete uploaded audio.');
    }
  };

  const handleDownloadGeneratedLabWav = async () => {
    setLabError(null);
    try {
      if (labGeneratedBase64) {
        const a = document.createElement('a');
        a.href = `data:audio/wav;base64,${labGeneratedBase64}`;
        a.download = `cozyland-${activeLabItem?.id || 'lab'}-generated.wav`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        return;
      }
      if (labGeneratedUrl && labGeneratedUrl.startsWith('/api')) {
        try {
          await apiDownloadWithAuth(
            labGeneratedUrl,
            `cozyland-${activeLabItem?.id || 'lab'}-generated.wav`
          );
          return;
        } catch (err) {
          if (!labGeneratedBlobUrl) throw err;
        }
      }
      if (labGeneratedBlobUrl) {
        const a = document.createElement('a');
        a.href = labGeneratedBlobUrl;
        a.download = `cozyland-${activeLabItem?.id || 'lab'}-generated.wav`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
    } catch (err) {
      setLabError(err instanceof Error ? err.message : 'Unable to download synthesized WAV audio.');
    }
  };

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="font-display font-bold text-2xl text-[#18122B] dark:text-white">
            Voice Studio &amp; Audio Voice Lab
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-300 mt-1">
            Configure Riya and Arjun using Gemini&apos;s verified studio voices, preview in 15 languages (including Tanglish), or upload and transform recordings.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onVoiceConfigChange(DEFAULT_HOST_VOICE_CONFIG)}
            className="px-3 py-2 rounded-xl text-xs font-medium border border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#111526] text-slate-700 dark:text-slate-200 hover:border-[#8B5CF6] transition-colors whitespace-nowrap"
            title="Restore Kore (Riya) + Charon (Arjun) studio defaults"
          >
            Recommended Duo (Kore + Charon)
          </button>
          <label htmlFor="preview-lang" className="text-xs font-medium text-slate-600 dark:text-slate-300">
            Preview language
          </label>
          <select
            id="preview-lang"
            value={previewLang}
            onChange={(e) => setPreviewLang(e.target.value as PodcastLanguage)}
            className="px-3 py-2 rounded-xl text-sm bg-white dark:bg-[#111526] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
          >
            {SUPPORTED_LANGUAGES.map((lang) => (
              <option key={lang} value={lang}>
                {lang}
              </option>
            ))}
          </select>
        </div>
      </div>

      {voiceConfig.Riya.voiceName === voiceConfig.Arjun.voiceName && (
        <div className="rounded-xl border border-amber-400/50 bg-amber-500/10 px-4 py-3 text-xs text-amber-800 dark:text-amber-200 flex flex-wrap items-center justify-between gap-3">
          <span>
            Riya and Arjun are both set to <strong>{voiceConfig.Riya.voiceName}</strong>. Choose distinct studio voices so their podcast conversation sounds like two separate hosts.
          </span>
          <button
            type="button"
            onClick={() => onVoiceConfigChange(DEFAULT_HOST_VOICE_CONFIG)}
            className="px-3 py-1.5 rounded-lg bg-amber-600 text-white font-semibold hover:bg-amber-700 whitespace-nowrap"
          >
            Use Kore + Charon
          </button>
        </div>
      )}

      {previewLang === 'Tanglish' && (
        <div className="rounded-xl border border-[#22D3EE]/35 bg-[#22D3EE]/10 px-4 py-2.5 text-xs text-slate-700 dark:text-slate-200">
          <strong>Tanglish Studio Mode:</strong> Scripts use natural Romanized Tamil + English conversational mix tuned for clear Chennai/studio pronunciation.
        </div>
      )}

      {previewError && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-4 py-3 text-sm text-rose-700 dark:text-rose-300">
          {previewError}
        </div>
      )}

      {/* Dual Host Voice Configurators */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {(['Riya', 'Arjun'] as const).map((host) => {
          const cfg = voiceConfig[host];
          const isRiya = host === 'Riya';
          return (
            <section
              key={host}
              className="rounded-2xl border border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#111526] p-5 space-y-5"
            >
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-3.5">
                  <img
                    src={isRiya ? RIYA_AVATAR : ARJUN_AVATAR}
                    alt={`${host} studio portrait`}
                    width={56}
                    height={56}
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                    className="w-14 h-14 rounded-2xl object-cover border border-[#E5DFF5] dark:border-white/15"
                  />
                  <div>
                    <h2 className="font-display font-bold text-lg text-[#18122B] dark:text-white">
                      {host}
                    </h2>
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      {isRiya
                        ? `Lead host (${cfg.voiceName}) · Warm, bright, playful & expressive`
                        : `Chill co-host (${cfg.voiceName}) · Deeper, smooth, witty & relaxed`}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => handlePreviewVoice(host)}
                  className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold text-white transition-opacity whitespace-nowrap ${
                    isRiya
                      ? 'bg-gradient-to-r from-[#6D28D9] to-[#BE185D]'
                      : 'bg-gradient-to-r from-[#0369A1] to-[#0E7490]'
                  }`}
                >
                  {previewingHost === host ? (
                    <>
                      <Square className="w-3.5 h-3.5" /> Stop
                    </>
                  ) : (
                    <>
                      <Play className="w-3.5 h-3.5" /> Preview
                    </>
                  )}
                </button>
              </div>

              {/* Studio Voice Selector */}
              <div className="space-y-2">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 block">
                  Gemini Studio Voice
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {GEMINI_VOICE_CATALOG.map((v) => {
                    const active = cfg.voiceName === v.name;
                    return (
                      <button
                        key={v.name}
                        type="button"
                        onClick={() => updateHost(host, { voiceName: v.name })}
                        className={`text-left p-3 rounded-xl border transition-colors ${
                          active
                            ? 'border-[#8B5CF6] bg-[#F3EEFF] dark:bg-[#1E193E]'
                            : 'border-[#EEEAF9] dark:border-white/10 hover:border-[#C4B5FD] dark:hover:border-white/25'
                        }`}
                      >
                        <div className="flex items-center justify-between text-sm font-semibold text-[#18122B] dark:text-white">
                          <span>{v.label}</span>
                          <span className="text-[11px] font-normal text-slate-600 dark:text-slate-300">
                            {v.register}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-1 line-clamp-2">
                          {v.timbre}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Sliders & Style Selectors */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-[#EEEAF9] dark:border-white/10">
                <div>
                  <div className="flex items-center justify-between text-xs mb-1.5">
                    <label htmlFor={`speed-${host}`} className="font-medium text-slate-700 dark:text-slate-200">
                      Speaking Speed
                    </label>
                    <span className="font-mono-tabular font-semibold text-[#5B21B6] dark:text-[#C4B5FD]">
                      {cfg.speed.toFixed(2)}x
                    </span>
                  </div>
                  <input
                    id={`speed-${host}`}
                    type="range"
                    min={0.85}
                    max={1.25}
                    step={0.02}
                    value={cfg.speed}
                    onChange={(e) => updateHost(host, { speed: Number(e.target.value) })}
                    className="w-full accent-[#8B5CF6]"
                  />
                </div>

                <div>
                  <label htmlFor={`delivery-${host}`} className="text-xs font-medium text-slate-700 dark:text-slate-200 block mb-1.5">
                    Delivery Style
                  </label>
                  <select
                    id={`delivery-${host}`}
                    value={cfg.deliveryStyle}
                    onChange={(e) =>
                      updateHost(host, { deliveryStyle: e.target.value as VoiceDeliveryStyle })
                    }
                    className="w-full px-3 py-2 rounded-xl text-xs bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                  >
                    {DELIVERY_STYLES.map((st) => (
                      <option key={st} value={st}>
                        {st}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor={`expressiveness-${host}`} className="text-xs font-medium text-slate-700 dark:text-slate-200 block mb-1.5">
                    Expressiveness
                  </label>
                  <select
                    id={`expressiveness-${host}`}
                    value={cfg.expressiveness}
                    onChange={(e) =>
                      updateHost(host, { expressiveness: e.target.value as ExpressivenessLevel })
                    }
                    className="w-full px-3 py-2 rounded-xl text-xs bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                  >
                    {EXPRESSIVENESS_OPTIONS.map((ex) => (
                      <option key={ex} value={ex}>
                        {ex}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor={`energy-${host}`} className="text-xs font-medium text-slate-700 dark:text-slate-200 block mb-1.5">
                    Energy
                  </label>
                  <select
                    id={`energy-${host}`}
                    value={cfg.energy}
                    onChange={(e) => updateHost(host, { energy: e.target.value as EnergyLevel })}
                    className="w-full px-3 py-2 rounded-xl text-xs bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                  >
                    {ENERGY_OPTIONS.map((en) => (
                      <option key={en} value={en}>
                        {en}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor={`pause-${host}`} className="text-xs font-medium text-slate-700 dark:text-slate-200 block mb-1.5">
                    Pause Cadence
                  </label>
                  <select
                    id={`pause-${host}`}
                    value={cfg.pauseStyle || 'Natural'}
                    onChange={(e) => updateHost(host, { pauseStyle: e.target.value as PauseStyle })}
                    className="w-full px-3 py-2 rounded-xl text-xs bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                  >
                    {PAUSE_STYLES.map((ps) => (
                      <option key={ps} value={ps}>
                        {ps}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor={`hint-${host}`} className="text-xs font-medium text-slate-700 dark:text-slate-200 block mb-1.5">
                    Pronunciation / Rhythm Hint
                  </label>
                  <input
                    id={`hint-${host}`}
                    type="text"
                    value={cfg.pronunciationHint || ''}
                    onChange={(e) =>
                      updateHost(host, { pronunciationHint: e.target.value.slice(0, 120) })
                    }
                    placeholder="e.g., Clear raga & chord names"
                    className="w-full px-3 py-2 rounded-xl text-xs bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white placeholder:text-slate-500 dark:placeholder:text-slate-400"
                  />
                </div>
              </div>
            </section>
          );
        })}
      </div>

      {/* Audio Voice Lab: Import -> Understand -> Transform -> Synthesize */}
      <section className="rounded-2xl border border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#111526] p-5 sm:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <AudioWaveform className="w-5 h-5 text-[#22D3EE]" />
            <div>
              <h2 className="font-display font-bold text-lg text-[#18122B] dark:text-white">
                Audio Voice Lab
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Upload speech, vocals, or instrumental tracks. Inspect transcript or musical structure, translate across 15 languages, generate music commentary, or synthesize clean WAV speech. Original uploads stay preserved until deleted.
              </p>
            </div>
          </div>

          <label className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-semibold bg-gradient-to-r from-[#0369A1] to-[#6D28D9] text-white cursor-pointer hover:opacity-95 transition-opacity whitespace-nowrap shrink-0">
            {labUploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
            {labUploading ? 'Uploading Audio...' : 'Import Audio (WAV/MP3/M4A/FLAC)'}
            <input
              type="file"
              accept=".wav,.mp3,.m4a,.flac,.webm,.ogg,audio/*"
              disabled={labUploading}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleLabUploadOnly(file);
                e.target.value = '';
              }}
              className="sr-only"
            />
          </label>
        </div>

        {labError && (
          <div className="rounded-xl border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
            {labError}
          </div>
        )}

        {/* Saved Audio Lab Uploads Selector */}
        {labItems.length > 0 && (
          <div className="flex items-center gap-2 overflow-x-auto pb-1">
            {labItems.map((item) => {
              const active = activeLabItem?.id === item.id;
              return (
                <div
                  key={item.id}
                  className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs shrink-0 ${
                    active
                      ? 'border-[#22D3EE] bg-[#22D3EE]/10 text-[#0E7490] dark:text-[#22D3EE] font-semibold'
                      : 'border-[#E5DFF5] dark:border-white/10 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => selectLabItem(item)}
                    className="truncate max-w-[180px]"
                  >
                    {item.fileName} ({item.classification})
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteLabItem(item.id)}
                    aria-label={`Delete uploaded audio ${item.fileName}`}
                    className="text-slate-500 hover:text-rose-500"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {activeLabItem ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 pt-2 border-t border-[#EEEAF9] dark:border-white/10">
            {/* Left: Original Audio + Understanding Summary */}
            <div className="lg:col-span-5 space-y-4">
              <div className="rounded-xl border border-[#E5DFF5] dark:border-white/10 bg-[#FAF8FF] dark:bg-[#090B14] p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[#18122B] dark:text-white truncate">
                    Original Upload: {activeLabItem.fileName}
                  </span>
                  <span className="font-mono-tabular uppercase px-2 py-0.5 rounded bg-[#8B5CF6]/15 text-[#5B21B6] dark:text-[#C4B5FD]">
                    {activeLabItem.classification}
                  </span>
                </div>
                <div className="text-xs text-slate-600 dark:text-slate-300">
                  Detected language: <strong>{activeLabItem.detectedLanguage}</strong>
                  {activeLabItem.durationSec > 0 ? ` · ${activeLabItem.durationSec}s` : ''}
                </div>
                {labOriginalBlobUrl ? (
                  <audio
                    ref={labOriginalAudioRef}
                    controls
                    src={labOriginalBlobUrl}
                    className="w-full h-9"
                  />
                ) : origAudioStatus === 'loading' ? (
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Loading original audio stream...
                  </div>
                ) : origAudioStatus === 'missing' ? (
                  <div className="text-xs text-amber-700 dark:text-amber-300 leading-relaxed">
                    Original audio file is no longer in server storage or this browser&apos;s cache. Transcript and music analysis remain preserved, and you can re-upload the file above anytime.
                  </div>
                ) : null}
                {activeLabItem.limitationsNote && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300 leading-relaxed">
                    {activeLabItem.limitationsNote}
                  </p>
                )}

                <div className="pt-2 border-t border-[#EEEAF9] dark:border-white/10 space-y-2.5">
                  <button
                    type="button"
                    onClick={() => handleLabAnalyzeWithAi(activeLabItem.id)}
                    disabled={labAnalyzing || origAudioStatus === 'missing'}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border border-[#8B5CF6]/40 bg-[#F3EEFF] dark:bg-[#1E193E] text-[#5B21B6] dark:text-[#C4B5FD] hover:opacity-95 disabled:opacity-45"
                  >
                    {labAnalyzing ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    {labAnalyzing
                      ? 'Analyzing Audio with AI...'
                      : activeLabItem.detectedLanguage === 'Not analyzed'
                        ? 'Analyze Audio with AI (Optional)'
                        : 'Re-analyze Audio with AI'}
                  </button>

                  {onAttachLabAudioToEpisode && episodes.length > 0 && (
                    <div className="space-y-1.5">
                      <label htmlFor="attach-lab-episode" className="text-[11px] font-medium text-slate-600 dark:text-slate-300 block">
                        Attach original audio directly to an episode (no AI)
                      </label>
                      <div className="flex items-center gap-2">
                        <select
                          id="attach-lab-episode"
                          value={attachTargetEpisodeId}
                          onChange={(e) => setAttachTargetEpisodeId(e.target.value)}
                          className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-[#111526] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                        >
                          {episodes.map((ep) => (
                            <option key={ep.id} value={ep.id}>
                              {ep.plan.title}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={handleAttachLabToEpisode}
                          disabled={attachingEpisode || !attachTargetEpisodeId || origAudioStatus === 'missing'}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#0E7490] text-white hover:opacity-95 disabled:opacity-45 whitespace-nowrap"
                        >
                          {attachingEpisode ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Check className="w-3.5 h-3.5" />
                          )}
                          Attach
                        </button>
                      </div>
                      {attachSuccessNote && (
                        <p className="text-[11px] text-emerald-700 dark:text-emerald-300 font-medium">
                          {attachSuccessNote}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Musical Profile Analysis Card (if music / instrumental / mixed) */}
              {activeLabItem.musicProfile?.isMusicOrInstrumental && (
                <div className="rounded-xl border border-[#22D3EE]/30 bg-[#22D3EE]/5 p-4 space-y-2 text-xs">
                  <div className="flex items-center gap-1.5 font-semibold text-[#0E7490] dark:text-[#22D3EE]">
                    <Music2 className="w-4 h-4" />
                    Music &amp; Acoustics Understanding
                  </div>
                  <div>
                    <strong>Style / Tradition:</strong> {activeLabItem.musicProfile.styleOrTradition}
                  </div>
                  <div>
                    <strong>Mood &amp; Feel:</strong> {activeLabItem.musicProfile.moodAndFeel} ·{' '}
                    {activeLabItem.musicProfile.tempoImpression}
                  </div>
                  {activeLabItem.musicProfile.perceivedInstruments.length > 0 && (
                    <div>
                      <strong>Instruments heard:</strong>{' '}
                      {activeLabItem.musicProfile.perceivedInstruments.join(', ')}
                    </div>
                  )}
                  <p className="text-slate-600 dark:text-slate-300">
                    {activeLabItem.musicProfile.harmonicSummary}
                  </p>

                  {/* Workflow 3: Generate Music Commentary Track */}
                  <div className="pt-2 border-t border-[#22D3EE]/20 space-y-2">
                    <input
                      type="text"
                      value={labCommentaryFocus}
                      onChange={(e) => setLabCommentaryFocus(e.target.value)}
                      placeholder="Optional focus (e.g., analyze melody, rhythm, instruments)"
                      className="w-full px-3 py-2 rounded-lg text-xs bg-white dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                    />
                    <button
                      type="button"
                      onClick={handleGenerateCommentary}
                      disabled={labCommentaryLoading}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-gradient-to-r from-[#0369A1] to-[#6D28D9] text-white disabled:opacity-50"
                    >
                      {labCommentaryLoading ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5" />
                      )}
                      {labCommentaryLoading
                        ? 'Creating Riya & Arjun Commentary...'
                        : 'Generate Music Commentary Track'}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Right: Workflow 1 (Edit & Synthesize) + Workflow 2 (Translate & Synthesize) */}
            <div className="lg:col-span-7 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="lab-speaker" className="text-xs font-medium text-slate-700 dark:text-slate-200 block mb-1">
                    Synthesis Host Voice
                  </label>
                  <select
                    id="lab-speaker"
                    value={labSpeaker}
                    onChange={(e) => setLabSpeaker(e.target.value as 'Riya' | 'Arjun')}
                    className="w-full px-3 py-2 rounded-xl text-xs bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                  >
                    <option value="Riya">Riya ({voiceConfig.Riya.voiceName})</option>
                    <option value="Arjun">Arjun ({voiceConfig.Arjun.voiceName})</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="lab-synth-lang" className="text-xs font-medium text-slate-700 dark:text-slate-200 block mb-1">
                    Target Synthesis Language
                  </label>
                  <select
                    id="lab-synth-lang"
                    value={labLanguage}
                    onChange={(e) => {
                      const next = e.target.value as PodcastLanguage;
                      setLabLanguage(next);
                      setLabTranslateTarget(next);
                    }}
                    className="w-full px-3 py-2 rounded-xl text-xs bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                  >
                    {SUPPORTED_LANGUAGES.map((l) => (
                      <option key={l} value={l}>
                        {l}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Transcript Editor */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label htmlFor="lab-transcript-editor" className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Detected / Editable Speech Transcript
                  </label>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {activeLabItem.classification === 'instrumental' && !labEditedText
                      ? 'Instrumental audio — add script if you want spoken voice-over'
                      : `${labEditedText.length} chars`}
                  </span>
                </div>
                <textarea
                  id="lab-transcript-editor"
                  rows={4}
                  value={labEditedText}
                  onChange={(e) => setLabEditedText(e.target.value)}
                  placeholder="Edit spoken lines, replace phrasing, or write new commentary to synthesize..."
                  className="w-full rounded-xl p-3 text-sm bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={labSynthesizing || !labEditedText.trim()}
                    onClick={() => handleLabSynthesize(labEditedText, labLanguage)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-[#6D28D9] text-white hover:bg-[#5B21B6] disabled:opacity-40 whitespace-nowrap"
                  >
                    {labSynthesizing ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Wand2 className="w-3.5 h-3.5" />
                    )}
                    Synthesize Edited Text (WAV)
                  </button>

                  <button
                    type="button"
                    disabled={labTranslating || !labEditedText.trim()}
                    onClick={handleLabTranslate}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold border border-[#E5DFF5] dark:border-white/15 bg-[#FAF8FF] dark:bg-white/5 text-[#18122B] dark:text-white hover:border-[#22D3EE] disabled:opacity-40 whitespace-nowrap"
                  >
                    {labTranslating ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Globe className="w-3.5 h-3.5 text-[#22D3EE]" />
                    )}
                    Translate to {labTranslateTarget}
                  </button>
                </div>
              </div>

              {/* Translated Text Box */}
              {labTranslatedText && (
                <div className="rounded-xl border border-[#8B5CF6]/30 bg-[#F3EEFF]/50 dark:bg-[#1E193E]/40 p-3.5 space-y-2">
                  <div className="flex items-center justify-between text-xs font-semibold text-[#5B21B6] dark:text-[#C4B5FD]">
                    <span>Translated Text ({labTranslateTarget})</span>
                    <button
                      type="button"
                      disabled={labSynthesizing}
                      onClick={() => handleLabSynthesize(labTranslatedText, labTranslateTarget)}
                      className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-[#6D28D9] text-white text-xs font-medium disabled:opacity-40"
                    >
                      <Play className="w-3 h-3" /> Synthesize Translation
                    </button>
                  </div>
                  <textarea
                    rows={3}
                    value={labTranslatedText}
                    onChange={(e) => setLabTranslatedText(e.target.value)}
                    aria-label="Editable translated transcript"
                    className="w-full rounded-lg p-2.5 text-sm bg-white dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                  />
                </div>
              )}

              {/* Generated WAV Output + Side-by-Side / Mixed Playback */}
              {genAudioStatus === 'missing' && !labGeneratedBlobUrl && (
                <div className="rounded-xl border border-amber-400/35 bg-amber-500/10 p-3.5 text-xs text-amber-800 dark:text-amber-200 leading-relaxed">
                  Previously synthesized WAV output is not present on the server or in this browser&apos;s IndexedDB cache. Click <strong>Synthesize Edited Text (WAV)</strong> above to regenerate it.
                </div>
              )}

              {labGeneratedBlobUrl && (
                <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                      Synthesized WAV Output {labGeneratedDuration > 0 ? `(${labGeneratedDuration.toFixed(1)}s)` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={handleDownloadGeneratedLabWav}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700"
                    >
                      <Download className="w-3.5 h-3.5" /> Download WAV
                    </button>
                  </div>

                  <audio
                    ref={labGeneratedAudioRef}
                    controls
                    src={labGeneratedBlobUrl}
                    onEnded={() => setIsPlayingMix(false)}
                    className="w-full h-9"
                  />

                  {labOriginalBlobUrl && (
                    <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-emerald-500/20 text-xs">
                      <button
                        type="button"
                        onClick={handleToggleMixedPlayback}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#090B14] text-white font-medium"
                      >
                        {isPlayingMix ? <Square className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                        {isPlayingMix ? 'Stop Mixed Playback' : 'Play Commentary + Original Mix'}
                      </button>

                      <div className="flex items-center gap-2">
                        <label htmlFor="mix-level" className="text-slate-700 dark:text-slate-200">
                          Original track level: {Math.round(mixMusicLevel * 100)}%
                        </label>
                        <input
                          id="mix-level"
                          type="range"
                          min={0.1}
                          max={0.8}
                          step={0.05}
                          value={mixMusicLevel}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            setMixMusicLevel(val);
                            if (labOriginalAudioRef.current) labOriginalAudioRef.current.volume = val;
                          }}
                          className="w-24 accent-[#22D3EE]"
                        />
                      </div>
                    </div>
                  )}

                  {labCommentaryDialogue.length > 0 && (
                    <div className="space-y-1.5 pt-2 border-t border-emerald-500/20 text-xs">
                      {labCommentaryDialogue.map((t) => (
                        <div key={t.id} className="text-slate-800 dark:text-slate-200">
                          <strong
                            className={
                              t.speaker === 'Riya'
                                ? 'text-[#BE185D] dark:text-[#F472B6]'
                                : 'text-[#0E7490] dark:text-[#22D3EE]'
                            }
                          >
                            {t.speaker}:
                          </strong>{' '}
                          {t.text}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-[#D8CFF2] dark:border-white/15 bg-[#FAF8FF] dark:bg-white/[0.02] p-6 text-center text-xs text-slate-600 dark:text-slate-300">
            Import a spoken clip, vocal memo, or music track above to inspect transcript/acoustics, translate into 15 languages, or generate Riya &amp; Arjun commentary.
          </div>
        )}
      </section>

      {/* Save & Manage Presets + Authorized Custom Voice Calibration */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Saved Voice Presets */}
        <section className="lg:col-span-6 rounded-2xl border border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#111526] p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Sliders className="w-4 h-4 text-[#8B5CF6]" />
            <h2 className="font-display font-semibold text-base text-[#18122B] dark:text-white">
              Saved Voice Presets
            </h2>
          </div>

          <form onSubmit={handleSavePreset} className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              aria-label="Preset name"
              placeholder="Preset name (e.g. Tanglish Music Host)"
              className="flex-1 min-w-[180px] px-3 py-2 rounded-xl text-sm bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white placeholder:text-slate-500 dark:placeholder:text-slate-400"
            />
            <select
              value={presetHost}
              onChange={(e) => setPresetHost(e.target.value as 'Riya' | 'Arjun')}
              aria-label="Preset host"
              className="px-3 py-2 rounded-xl text-sm bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
            >
              <option value="Riya">Save Riya</option>
              <option value="Arjun">Save Arjun</option>
            </select>
            <button
              type="submit"
              disabled={savingPreset || !presetName.trim()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold bg-[#6D28D9] text-white hover:bg-[#5B21B6] disabled:opacity-40 whitespace-nowrap"
            >
              <Save className="w-4 h-4" />
              Save
            </button>
          </form>

          {presetMessage && (
            <p className="text-xs text-[#5B21B6] dark:text-[#C4B5FD]">{presetMessage}</p>
          )}

          <div className="space-y-2.5 max-h-72 overflow-y-auto">
            {profiles.map((prof) => (
              <div
                key={prof.id}
                className="p-3.5 rounded-xl border border-[#EEEAF9] dark:border-white/10 bg-[#FCFBFF] dark:bg-white/[0.02] flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="font-medium text-sm text-[#18122B] dark:text-white truncate">
                    {prof.name}
                  </div>
                  <div className="text-xs text-slate-600 dark:text-slate-300">
                    {prof.assignedHost} · {prof.config.voiceName} · {prof.config.speed.toFixed(2)}x ·{' '}
                    {prof.config.deliveryStyle}
                  </div>
                  {prof.calibrationSummary && (
                    <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-1 line-clamp-2">
                      {prof.calibrationSummary}
                    </p>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => handlePreviewVoice(prof.assignedHost, prof.config)}
                    className="p-2 rounded-lg border border-[#E5DFF5] dark:border-white/10 hover:border-[#22D3EE] text-slate-700 dark:text-slate-200"
                    aria-label={`Preview preset ${prof.name}`}
                    title="Preview preset"
                  >
                    <Volume2 className="w-3.5 h-3.5 text-[#0E7490] dark:text-[#22D3EE]" />
                  </button>
                  <button
                    type="button"
                    onClick={() => updateHost(prof.assignedHost, prof.config)}
                    className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-[#8B5CF6]/10 text-[#5B21B6] dark:text-[#C4B5FD] hover:bg-[#8B5CF6]/20 whitespace-nowrap"
                  >
                    Apply
                  </button>
                  {confirmDeleteId === prof.id ? (
                    <button
                      type="button"
                      onClick={() => handleDeleteProfile(prof.id)}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 text-white"
                    >
                      Confirm
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(prof.id)}
                      className="p-2 rounded-lg text-slate-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                      aria-label={`Delete preset ${prof.name}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Authorized Custom Voice Sample Calibration */}
        <section className="lg:col-span-6 rounded-2xl border border-[#E5DFF5] dark:border-white/10 bg-white dark:bg-[#111526] p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Mic className="w-4 h-4 text-[#BE185D] dark:text-[#F472B6]" />
            <h2 className="font-display font-semibold text-base text-[#18122B] dark:text-white">
              Authorized Voice Sample Calibration
            </h2>
          </div>

          <div className="rounded-xl bg-[#FAF8FF] dark:bg-white/5 border border-[#E5DFF5] dark:border-white/10 p-3 text-xs text-slate-700 dark:text-slate-300 leading-relaxed flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-[#C2410C] dark:text-[#FB923C] shrink-0 mt-0.5" />
            <span>
              Gemini TTS generates new speech using verified studio voices and does not perform raw-audio voice cloning. Uploading an authorized sample transcribes and analyzes vocal cadence to calibrate a matched Gemini studio profile for generating new episode speech.
            </span>
          </div>

          <form onSubmit={handleCalibrateImport} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="import-profile-name" className="text-xs font-medium text-slate-700 dark:text-slate-200 block mb-1">
                  Profile Name
                </label>
                <input
                  id="import-profile-name"
                  type="text"
                  value={importProfileName}
                  onChange={(e) => setImportProfileName(e.target.value)}
                  placeholder="My Studio Voice"
                  className="w-full px-3 py-2 rounded-xl text-sm bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white placeholder:text-slate-500 dark:placeholder:text-slate-400"
                />
              </div>

              <div>
                <label htmlFor="import-assign-host" className="text-xs font-medium text-slate-700 dark:text-slate-200 block mb-1">
                  Assign to Host
                </label>
                <select
                  id="import-assign-host"
                  value={importHost}
                  onChange={(e) => setImportHost(e.target.value as 'Riya' | 'Arjun')}
                  className="w-full px-3 py-2 rounded-xl text-sm bg-[#F8F7FC] dark:bg-[#090B14] border border-[#E5DFF5] dark:border-white/10 text-[#18122B] dark:text-white"
                >
                  <option value="Riya">Riya</option>
                  <option value="Arjun">Arjun</option>
                </select>
              </div>
            </div>

            <label className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[#C4B5FD] dark:border-white/20 bg-[#FAF8FF] dark:bg-white/[0.02] p-4 cursor-pointer hover:border-[#8B5CF6] focus-within:ring-2 focus-within:ring-[#0E7490] dark:focus-within:ring-[#22D3EE] transition-colors">
              <Upload className="w-5 h-5 text-[#6D28D9] dark:text-[#C4B5FD] mb-1.5" />
              <span className="text-xs font-medium text-[#18122B] dark:text-white">
                {selectedFile ? selectedFile.name : 'Choose WAV, MP3, M4A, or FLAC sample (max 10 MB)'}
              </span>
              {selectedFile && (
                <span className="text-[11px] font-mono-tabular text-slate-600 dark:text-slate-300 mt-0.5">
                  {(selectedFile.size / 1024).toFixed(0)} KB · {sampleDurationSec}s duration
                </span>
              )}
              <input
                type="file"
                accept=".wav,.mp3,.m4a,.flac,audio/*"
                onChange={handleFileChange}
                className="sr-only"
              />
            </label>

            {sampleObjectUrl && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                  Uploaded Reference Sample Preview
                </div>
                <audio controls src={sampleObjectUrl} className="w-full h-9" />
              </div>
            )}

            <label className="flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={consentConfirmed}
                onChange={(e) => setConsentConfirmed(e.target.checked)}
                className="mt-0.5 accent-[#8B5CF6]"
              />
              <span>
                I confirm this recording is my own voice or I have explicit authorization from the speaker. I will not upload unauthorized celebrity or third-party recordings.
              </span>
            </label>

            {importError && (
              <p className="text-xs text-rose-700 dark:text-rose-300 bg-rose-500/10 rounded-lg px-3 py-2">{importError}</p>
            )}

            {importSuccess && (
              <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 p-3.5 space-y-1.5 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-300">
                  <ShieldCheck className="w-4 h-4" />
                  Calibrated Profile "{importSuccess.profile.name}" Ready ({importSuccess.profile.config.voiceName})
                </div>
                <p className="text-slate-700 dark:text-slate-200">
                  Detected transcript: &ldquo;{importSuccess.transcript}&rdquo;
                </p>
                <p className="text-slate-600 dark:text-slate-300">{importSuccess.note}</p>
                <button
                  type="button"
                  onClick={() => handlePreviewVoice(importHost, importSuccess.profile.config)}
                  className="inline-flex items-center gap-1.5 mt-1 px-3 py-1.5 rounded-lg bg-[#047857] text-white font-medium"
                >
                  <Check className="w-3.5 h-3.5" />
                  Preview Calibrated Speech
                </button>
              </div>
            )}

            <button
              type="submit"
              disabled={importing || !selectedFile || !consentConfirmed}
              className="w-full py-2.5 rounded-xl text-sm font-semibold bg-gradient-to-r from-[#BE185D] to-[#BE123C] text-white hover:opacity-95 disabled:opacity-40 transition-opacity"
            >
              {importing ? 'Analyzing Voice Sample...' : 'Calibrate Studio Voice Profile'}
            </button>
          </form>
        </section>
      </div>
    </div>
  );
};
