import { useCallback, useEffect, useRef, useState } from 'react';
import AvatarPanel from '../../components/AvatarPanel';
import CameraSignPanel from '../../components/CameraSignPanel';
import ConversationTimeline from '../../components/ConversationTimeline';
import ISLPhraseLibrary from '../../components/ISLPhraseLibrary';
import SpeechStatusBar from '../../components/SpeechStatusBar';
import { SignToVoiceIcon, SpeakToSignIcon } from '../../components/VisualIcons';
import { useSettings } from '../../context/SettingsContext';
import { useSpeechSynthesis } from '../../hooks/useSpeechSynthesis';
import { getUiStrings } from '../../i18n/translations';
import { fetchServerHealth } from '../../services/api';
import { translateSentenceToVerifiedSign } from '../../services/signBridgeService';
import type { ISLPhraseEntry } from '../../sign/islPhraseLibrary';
import {
  compileSignSequence,
  QUICK_VISUAL_PHRASES,
  type QuickVisualPhrase,
} from '../../sign/signEngine';
import type {
  CommunicationDirection,
  CompiledSignSequence,
  ConversationMessage,
  PlaybackStatus,
  RecognizeSignResponse,
  SignLanguageCode,
} from '../../types/communication';

const SIGN_LANGUAGES: { code: SignLanguageCode; name: string }[] = [
  { code: 'ASL', name: 'American Sign Language' },
  { code: 'BSL', name: 'British Sign Language' },
  { code: 'ISL', name: 'Indian Sign Language' },
];

function formatTimeNow(): string {
  return new Date().toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function createId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export default function TwoWaySignPage() {
  const { settings, updateSettings } = useSettings();
  const speech = useSpeechSynthesis();
  const signLanguage = settings.signLanguage;
  const t = getUiStrings(settings.appLanguage);

  const [direction, setDirection] = useState<CommunicationDirection>('A_TO_B');
  const [isAvatarFullScreen, setIsAvatarFullScreen] = useState(false);
  const [isCameraFullScreen, setIsCameraFullScreen] = useState(false);

  const [sequence, setSequence] = useState<CompiledSignSequence | null>(() =>
    compileSignSequence(
      QUICK_VISUAL_PHRASES[0].glossIds,
      QUICK_VISUAL_PHRASES[0].text,
      signLanguage,
      QUICK_VISUAL_PHRASES[0].grammarNote
    )
  );
  const [playbackStatus, setPlaybackStatus] = useState<PlaybackStatus>('idle');
  const [playbackTime, setPlaybackTime] = useState(0);
  const [playbackRunId, setPlaybackRunId] = useState(0);
  const [activeGloss, setActiveGloss] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [speed, setSpeed] = useState(1);
  const [isTranslating, setIsTranslating] = useState(false);
  const [translationError, setTranslationError] = useState<string | null>(null);

  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [serverReady, setServerReady] = useState<boolean | null>(null);

  const translateAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let active = true;
    fetchServerHealth()
      .then((health) => {
        if (active) setServerReady(health.geminiConfigured);
      })
      .catch(() => {
        if (active) setServerReady(false);
      });
    return () => {
      active = false;
      translateAbortRef.current?.abort();
    };
  }, []);

  const speakWithPrefs = useCallback(
    (txt: string) => {
      if (!txt.trim()) return;
      void speech.speak(txt, {
        id: 'two-way-speech',
        language: settings.speechLanguage,
      });
    },
    [settings.speechLanguage, speech]
  );

  const startSequencePlayback = useCallback(
    (compiled: CompiledSignSequence, messageId?: string) => {
      setDirection('A_TO_B');
      setIsCameraFullScreen(false);
      setSequence(compiled);
      setPlaybackTime(0);
      setActiveGloss(compiled.items[0]?.gloss ?? null);
      setActiveIndex(compiled.items.length > 0 ? 0 : -1);
      setPlaybackRunId((n) => n + 1);
      setPlaybackStatus('playing');
      if (messageId) {
        setActiveMessageId(messageId);
      }
    },
    []
  );

  const handlePersonASubmit = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text) return;

      translateAbortRef.current?.abort();
      const controller = new AbortController();
      translateAbortRef.current = controller;

      const msgId = createId('msg-a');
      const timestamp = formatTimeNow();

      setTranslationError(null);
      setIsTranslating(true);
      setMessages((prev) => [
        ...prev,
        {
          id: msgId,
          direction: 'A_TO_B',
          speaker: 'Person A',
          text,
          signLanguage,
          status: 'translating',
          timestamp,
        },
      ]);

      try {
        const translated = await translateSentenceToVerifiedSign(
          text,
          signLanguage,
          controller.signal
        );
        const compiled = translated.sequence;

        if (compiled.items.length === 0) {
          throw new Error(t.twoWay.verifyPhraseError);
        }

        setMessages((prev) =>
          prev.map((m) =>
            m.id === msgId
              ? {
                  ...m,
                  glossIds: compiled.items.map((item) => item.gloss),
                  grammarNote: compiled.grammarNote,
                  status: 'ready',
                }
              : m
          )
        );
        startSequencePlayback(compiled, msgId);
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        const msg =
          err instanceof Error
            ? err.message
            : t.twoWay.translationUnavailableError;
        setTranslationError(msg);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msgId
              ? {
                  ...m,
                  status: 'error',
                  retryReason: msg,
                }
              : m
          )
        );
      } finally {
        setIsTranslating(false);
      }
    },
    [signLanguage, startSequencePlayback]
  );

  const handleTriggerQuickPhrase = useCallback(
    (phrase: QuickVisualPhrase) => {
      setTranslationError(null);
      const compiled = compileSignSequence(
        phrase.glossIds,
        phrase.text,
        signLanguage,
        phrase.grammarNote
      );
      const msgId = createId('msg-a');
      setMessages((prev) => [
        ...prev,
        {
          id: msgId,
          direction: 'A_TO_B',
          speaker: 'Person A',
          text: phrase.text,
          signLanguage,
          glossIds: compiled.items.map((i) => i.gloss),
          grammarNote: compiled.grammarNote,
          status: 'ready',
          timestamp: formatTimeNow(),
        },
      ]);
      startSequencePlayback(compiled, msgId);
    },
    [signLanguage, startSequencePlayback]
  );

  const handleTriggerISLPhrase = useCallback(
    (phrase: ISLPhraseEntry) => {
      setTranslationError(null);
      const compiled = compileSignSequence(
        phrase.glossIdsByLang[signLanguage],
        phrase.english,
        signLanguage,
        phrase.explanationByLang[signLanguage]
      );
      const msgId = createId('msg-a');
      setMessages((prev) => [
        ...prev,
        {
          id: msgId,
          direction: 'A_TO_B',
          speaker: 'Person A',
          text: phrase.english,
          signLanguage,
          glossIds: compiled.items.map((i) => i.gloss),
          grammarNote: compiled.grammarNote,
          status: 'ready',
          timestamp: formatTimeNow(),
        },
      ]);
      startSequencePlayback(compiled, msgId);
    },
    [signLanguage, startSequencePlayback]
  );

  const handleRecognizedSign = useCallback(
    (result: RecognizeSignResponse) => {
      const msgId = createId('msg-b');
      const timestamp = formatTimeNow();

      if (!result.recognized) {
        setMessages((prev) => [
          ...prev,
          {
            id: msgId,
            direction: 'B_TO_A',
            speaker: 'Person B',
            text: '',
            signLanguage: result.signLanguage,
            confidence: result.confidence,
            status: 'unrecognized',
            retryReason: result.retryReason,
            timestamp,
          },
        ]);
        return;
      }

      setMessages((prev) => [
        ...prev,
        {
          id: msgId,
          direction: 'B_TO_A',
          speaker: 'Person B',
          text: result.message,
          signLanguage: result.signLanguage,
          glossIds: result.glosses,
          nonManualCues: result.nonManualCues,
          confidence: result.confidence,
          status: 'ready',
          timestamp,
        },
      ]);
      setActiveMessageId(msgId);

      if (settings.autoSpeak && result.message) {
        speakWithPrefs(result.message);
      }
    },
    [settings.autoSpeak, speakWithPrefs]
  );

  const handlePlay = useCallback(() => {
    if (!sequence || sequence.items.length === 0) return;
    if (
      playbackStatus === 'idle' ||
      playbackStatus === 'completed' ||
      playbackTime >= sequence.totalDuration - 0.05
    ) {
      setPlaybackTime(0);
      setActiveGloss(sequence.items[0]?.gloss ?? null);
      setActiveIndex(0);
      setPlaybackRunId((n) => n + 1);
    }
    setPlaybackStatus('playing');
  }, [playbackStatus, playbackTime, sequence]);

  const handlePause = useCallback(() => setPlaybackStatus('paused'), []);

  const handleReplay = useCallback(() => {
    if (!sequence || sequence.items.length === 0) return;
    setPlaybackTime(0);
    setActiveGloss(sequence.items[0]?.gloss ?? null);
    setActiveIndex(0);
    setPlaybackRunId((n) => n + 1);
    setPlaybackStatus('playing');
  }, [sequence]);

  const handleStop = useCallback(() => {
    setPlaybackStatus('idle');
    setPlaybackTime(0);
    setActiveGloss(null);
    setActiveIndex(-1);
    setPlaybackRunId((n) => n + 1);
  }, []);

  const handleSeek = useCallback(
    (time: number) => {
      if (!sequence) return;
      const clamped = Math.max(0, Math.min(sequence.totalDuration, time));
      setPlaybackTime(clamped);
      const foundIdx = sequence.items.findIndex(
        (item) => clamped >= item.startTime && clamped <= item.endTime
      );
      setActiveIndex(foundIdx);
      setActiveGloss(foundIdx >= 0 ? sequence.items[foundIdx].gloss : null);
    },
    [sequence]
  );

  const handleTimeUpdate = useCallback(
    (time: number, gloss: string | null, idx: number) => {
      setPlaybackTime(time);
      setActiveGloss(gloss);
      setActiveIndex(idx);
    },
    []
  );

  // Return automatically to neutral IDLE state when the complete sign sequence finishes
  const handlePlaybackComplete = useCallback(() => {
    setPlaybackStatus('idle');
    setPlaybackTime(0);
    setActiveGloss(null);
    setActiveIndex(-1);
  }, []);

  const handleReplayMessageOnAvatar = useCallback(
    (msg: ConversationMessage) => {
      if (!msg.glossIds || msg.glossIds.length === 0) return;
      const compiled = compileSignSequence(
        msg.glossIds,
        msg.text,
        msg.signLanguage,
        msg.grammarNote ?? ''
      );
      if (compiled.items.length > 0) {
        startSequencePlayback(compiled, msg.id);
      }
    },
    [startSequencePlayback]
  );

  const handleSpeakMessage = useCallback(
    (msg: ConversationMessage) => {
      if (msg.text) speakWithPrefs(msg.text);
    },
    [speakWithPrefs]
  );

  const recentTextContext = messages
    .filter((m) => m.status === 'ready' && m.text)
    .slice(-3)
    .map((m) => `${m.speaker}: ${m.text}`);

  return (
    <div className="space-y-6">
      {/* Compact Header + Sign Language Selector */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-[#168C24]">
            {t.twoWay.eyebrow}
          </p>
          <h1 className="mt-1 font-display text-2xl sm:text-3xl font-bold text-[#24262B]">
            {t.twoWay.title}
          </h1>
          <p className="mt-1 text-sm text-[#777D87]">
            {t.twoWay.subtitle}
          </p>
        </div>

        <nav
          aria-label="Sign language standard"
          className="flex items-center gap-1 rounded-xl border border-[#E2E8EC] bg-white p-1 self-start sm:self-auto"
        >
          {SIGN_LANGUAGES.map((lang) => {
            const active = signLanguage === lang.code;
            return (
              <button
                key={lang.code}
                type="button"
                onClick={() => updateSettings({ signLanguage: lang.code })}
                aria-pressed={active}
                title={lang.name}
                className={`h-9 min-w-[44px] rounded-lg px-3 text-xs font-semibold transition-colors cursor-pointer ${
                  active ? 'bg-[#24B32B] text-white' : 'text-[#777D87] hover:text-[#24262B]'
                }`}
              >
                {lang.code}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Visual-First Two-Way Direction Switch */}
      <div
        role="tablist"
        aria-label="Choose who is communicating"
        className="grid grid-cols-2 gap-3"
      >
        <button
          type="button"
          role="tab"
          aria-selected={direction === 'A_TO_B'}
          onClick={() => {
            setDirection('A_TO_B');
            setIsAvatarFullScreen(false);
            setIsCameraFullScreen(false);
          }}
          className={`flex min-h-[76px] flex-col sm:flex-row items-center sm:justify-start gap-2 sm:gap-3.5 rounded-2xl border px-3 sm:px-5 py-3 text-center sm:text-left transition-all cursor-pointer ${
            direction === 'A_TO_B'
              ? 'border-[#24B32B] bg-[#24B32B] text-white shadow-sm'
              : 'border-[#E2E8EC] bg-white text-[#24262B] hover:border-[#24B32B]'
          }`}
        >
          <span
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${
              direction === 'A_TO_B'
                ? 'bg-white/20 text-white'
                : 'bg-[#E8F6E8] text-[#168C24]'
            }`}
          >
            <SpeakToSignIcon className="h-6 w-6" />
          </span>
          <span className="min-w-0">
            <span className="block font-display text-sm sm:text-lg font-bold leading-tight whitespace-nowrap">
              {t.twoWay.speakToSign}
            </span>
            <span
              className={`mt-0.5 block text-[11px] sm:text-xs whitespace-nowrap ${
                direction === 'A_TO_B' ? 'text-white/90' : 'text-[#777D87]'
              }`}
            >
              {t.twoWay.personAToB}
            </span>
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={direction === 'B_TO_A'}
          onClick={() => {
            setDirection('B_TO_A');
            setIsAvatarFullScreen(false);
            setIsCameraFullScreen(false);
          }}
          className={`flex min-h-[76px] flex-col sm:flex-row items-center sm:justify-start gap-2 sm:gap-3.5 rounded-2xl border px-3 sm:px-5 py-3 text-center sm:text-left transition-all cursor-pointer ${
            direction === 'B_TO_A'
              ? 'border-[#24B32B] bg-[#24B32B] text-white shadow-sm'
              : 'border-[#E2E8EC] bg-white text-[#24262B] hover:border-[#24B32B]'
          }`}
        >
          <span
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${
              direction === 'B_TO_A'
                ? 'bg-white/20 text-white'
                : 'bg-[#E8F6E8] text-[#168C24]'
            }`}
          >
            <SignToVoiceIcon className="h-6 w-6" />
          </span>
          <span className="min-w-0">
            <span className="block font-display text-sm sm:text-lg font-bold leading-tight whitespace-nowrap">
              {t.twoWay.cameraToVoice}
            </span>
            <span
              className={`mt-0.5 block text-[11px] sm:text-xs whitespace-nowrap ${
                direction === 'B_TO_A' ? 'text-white/90' : 'text-[#777D87]'
              }`}
            >
              {t.twoWay.personBToA}
            </span>
          </span>
        </button>
      </div>

      <SpeechStatusBar />

      {serverReady === false && (
        <div
          role="status"
          className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          {t.twoWay.serverWarning}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.48fr)_minmax(340px,0.82fr)] items-start gap-5">
        <div>
          {direction === 'A_TO_B' ? (
            <AvatarPanel
              signLanguage={signLanguage}
              sequence={sequence}
              status={playbackStatus}
              playbackTime={playbackTime}
              playbackRunId={playbackRunId}
              activeGloss={activeGloss}
              activeIndex={activeIndex}
              speed={speed}
              isTranslating={isTranslating}
              errorMessage={translationError}
              isFullScreen={isAvatarFullScreen}
              appearance={settings.avatarAppearance}
              onAppearanceChange={(app) => updateSettings({ avatarAppearance: app })}
              onToggleFullScreen={() => setIsAvatarFullScreen((v) => !v)}
              onPlay={handlePlay}
              onPause={handlePause}
              onReplay={handleReplay}
              onStop={handleStop}
              onSeek={handleSeek}
              onSpeedChange={setSpeed}
              onTimeUpdate={handleTimeUpdate}
              onPlaybackComplete={handlePlaybackComplete}
              onSubmitText={handlePersonASubmit}
              onTriggerQuickPhrase={handleTriggerQuickPhrase}
            />
          ) : (
            <CameraSignPanel
              signLanguage={signLanguage}
              isFullScreen={isCameraFullScreen}
              recentMessages={recentTextContext}
              onToggleFullScreen={() => setIsCameraFullScreen((v) => !v)}
              onRecognizedMessage={handleRecognizedSign}
              onSpeakText={speakWithPrefs}
            />
          )}
        </div>

        <ConversationTimeline
          messages={messages}
          activeMessageId={activeMessageId}
          onReplayAvatar={handleReplayMessageOnAvatar}
          onSpeakMessage={handleSpeakMessage}
          onClearHistory={() => {
            setMessages([]);
            setActiveMessageId(null);
          }}
        />
      </div>

      {direction === 'A_TO_B' && !isAvatarFullScreen && (
        <ISLPhraseLibrary
          signLanguage={signLanguage}
          onSelectPhrase={handleTriggerISLPhrase}
          compact
          title={t.twoWay.libraryTitle(signLanguage)}
        />
      )}
    </div>
  );
}
