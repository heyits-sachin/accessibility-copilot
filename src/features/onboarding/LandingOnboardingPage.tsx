import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  BookOpen,
  Eye,
  MessageSquare,
  Mic,
  MicOff,
  RotateCcw,
  Send,
  Settings,
  Square,
  Volume2,
} from 'lucide-react';
import { SoundWaveIcon } from '../../components/SpeechStatusBar';
import { useSettings } from '../../context/SettingsContext';
import { useSpeechSynthesis } from '../../hooks/useSpeechSynthesis';
import { getUiStrings, normalizeAppLanguage, type AppUiLanguage } from '../../i18n/translations';
import {
  isSpeechRecognitionSupported,
  mapSpokenLanguageToBcp47,
  startSpeechRecognition,
  type SpeechSessionHandle,
} from '../../services/speechService';
import {
  isAssistantSpeechEcho,
  matchStartupVoiceOption,
  STARTUP_ASSISTANT_OPTIONS,
  STARTUP_VOICE_PROMPT,
  type StartupAssistantOption,
} from '../../utils/voiceAssistantLogic';

const OPTION_ICONS = {
  vision: Eye,
  hearing_speech: MessageSquare,
  dyslexia: BookOpen,
} as const;

function isShortStartupSelection(text: string): boolean {
  const clean = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[.,!?;:"“”'’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(1|one|ek|एक|first|pehla|pehle|पहला|पहले|पहला विकल्प|option (1|one|first)|number (1|one)|2|two|do|दो|second|dusra|doosra|दूसरा|दूसरा विकल्प|option (2|two|second)|number (2|two)|3|three|teen|तीन|third|teesra|tisra|तीसरा|तीसरा विकल्प|option (3|three|third)|number (3|three))$/i.test(
    clean
  );
}

export default function LandingOnboardingPage() {
  const navigate = useNavigate();
  const { settings, updateSettings } = useSettings();
  const speech = useSpeechSynthesis();

  const activeLang = normalizeAppLanguage(settings.appLanguage);
  const micSupported = isSpeechRecognitionSupported();

  const [isListening, setIsListening] = useState(false);
  const [heardText, setHeardText] = useState('');
  const [typedReply, setTypedReply] = useState('');
  const [assistantFeedback, setAssistantFeedback] = useState('');
  const [needsGestureUnlock, setNeedsGestureUnlock] = useState(false);

  const micRef = useRef<SpeechSessionHandle | null>(null);
  const hasAutoGreetedRef = useRef(false);
  const isUnmountedRef = useRef(false);
  const isNavigatingRef = useRef(false);
  const shouldKeepListeningRef = useRef(false);
  const restartListeningTimerRef = useRef<number | null>(null);
  const assistantSpeakingRef = useRef(false);
  const assistantSpeechTextRef = useRef('');
  const startListeningRef = useRef<() => void>(() => {});
  const speakStartupGreetingRef = useRef<() => void>(() => {});
  const { speak, stop: stopSpeech } = speech;

  const stopMic = useCallback(() => {
    shouldKeepListeningRef.current = false;
    if (restartListeningTimerRef.current !== null) {
      window.clearTimeout(restartListeningTimerRef.current);
      restartListeningTimerRef.current = null;
    }
    micRef.current?.abort();
    micRef.current = null;
    setIsListening(false);
  }, []);

  const redirectToOption = useCallback(
    (option: StartupAssistantOption) => {
      if (isNavigatingRef.current) return;
      isNavigatingRef.current = true;
      stopMic();
      stopSpeech();
      assistantSpeakingRef.current = false;
      assistantSpeechTextRef.current = '';

      const confirmLine = option.confirmation[activeLang];
      setAssistantFeedback(confirmLine);

      // Update profile metadata cleanly without blocking instant navigation
      updateSettings({
        onboardingCompleted: true,
        selectedProfile:
          option.id === 'vision'
            ? 'blind'
            : option.id === 'hearing_speech'
              ? 'deaf'
              : 'dyslexia',
      });

      if (settings.voiceAssistantEnabled) {
        void speak(confirmLine, {
          language: settings.speechLanguage,
          id: `startup-confirm-${option.id}`,
        });
      }

      window.setTimeout(() => {
        if (!isUnmountedRef.current) {
          navigate(option.route, {
            state: { fromVoiceAssistant: true },
          });
        }
      }, 350);
    },
    [
      activeLang,
      navigate,
      settings.speechLanguage,
      settings.voiceAssistantEnabled,
      speak,
      stopMic,
      stopSpeech,
      updateSettings,
    ]
  );

  const handleUserReply = useCallback(
    (replyText: string) => {
      const clean = replyText.trim();
      if (!clean) return;
      setHeardText(clean);

      const matched = matchStartupVoiceOption(clean);
      if (matched) {
        redirectToOption(matched);
        return;
      }

      const clarifyMsg =
        activeLang === 'hindi'
          ? 'स्पष्ट समझ नहीं आया। कृपया बताएं कि आपको आसपास देखने, सुनने या बोलने, अथवा पढ़ने और लिखने में किस तरह की मदद चाहिए।'
          : activeLang === 'english'
            ? 'I could not match that option. Please say: see things around me, hearing or speaking help, or writing and understanding help.'
            : 'Clear samajh nahi aaya. Kripya batayein ki aapko aas paas dekhne, sunne ya bolne, ya padhne aur likhne mein kis tarah ki help chahiye.';

      setAssistantFeedback(clarifyMsg);
      if (settings.voiceAssistantEnabled) {
        assistantSpeakingRef.current = true;
        assistantSpeechTextRef.current = clarifyMsg;
        void speak(clarifyMsg, {
          language: settings.speechLanguage,
          id: 'startup-clarify',
          onEnd: () => {
            assistantSpeakingRef.current = false;
            assistantSpeechTextRef.current = '';
            if (!micRef.current) startListeningRef.current();
          },
        }).then((started) => {
          if (!started && !isUnmountedRef.current) {
            assistantSpeakingRef.current = false;
            assistantSpeechTextRef.current = '';
            if (!micRef.current) startListeningRef.current();
          }
        });
      }
    },
    [
      activeLang,
      redirectToOption,
      settings.speechLanguage,
      settings.voiceAssistantEnabled,
      speak,
    ]
  );

  const startListening = useCallback(() => {
    if (!micSupported || isNavigatingRef.current || isUnmountedRef.current) {
      return;
    }
    micRef.current?.abort();
    micRef.current = null;
    shouldKeepListeningRef.current = true;
    setAssistantFeedback('');

    const session = startSpeechRecognition({
      lang: mapSpokenLanguageToBcp47(settings.speechLanguage),
      continuous: true,
      onInterim: (interim) => {
        if (!isUnmountedRef.current) setHeardText(interim);
      },
      onFinal: (finalTranscript) => {
        if (isUnmountedRef.current) return;
        if (assistantSpeakingRef.current) {
          const matched = matchStartupVoiceOption(finalTranscript);
          if (!matched) return;
          if (
            !isShortStartupSelection(finalTranscript) &&
            isAssistantSpeechEcho(
              finalTranscript,
              assistantSpeechTextRef.current
            )
          ) {
            return;
          }
        }
        handleUserReply(finalTranscript);
      },
      onError: (message) => {
        if (isUnmountedRef.current) return;
        if (/permission was denied|not supported/i.test(message)) {
          shouldKeepListeningRef.current = false;
          setAssistantFeedback(message);
        }
      },
      onEnd: () => {
        if (isUnmountedRef.current) return;
        setIsListening(false);
        if (shouldKeepListeningRef.current && !isNavigatingRef.current) {
          restartListeningTimerRef.current = window.setTimeout(() => {
            restartListeningTimerRef.current = null;
            startListeningRef.current();
          }, 250);
        }
      },
    });

    if (session) {
      micRef.current = session;
      setIsListening(true);
    } else {
      shouldKeepListeningRef.current = false;
      setIsListening(false);
    }
  }, [
    handleUserReply,
    micSupported,
    settings.speechLanguage,
  ]);

  useEffect(() => {
    startListeningRef.current = startListening;
  }, [startListening]);

  const speakStartupGreeting = useCallback(async () => {
    if (isNavigatingRef.current || isUnmountedRef.current) return;
    stopSpeech();
    if (!shouldKeepListeningRef.current) {
      startListeningRef.current();
    }
    setAssistantFeedback('');
    setNeedsGestureUnlock(false);

    const promptText = STARTUP_VOICE_PROMPT[activeLang];
    assistantSpeakingRef.current = true;
    assistantSpeechTextRef.current = promptText;
    const ok = await speak(promptText, {
      language: settings.speechLanguage,
      id: 'startup-voice-greeting',
      onEnd: () => {
        assistantSpeakingRef.current = false;
        assistantSpeechTextRef.current = '';
        if (
          !isUnmountedRef.current &&
          !isNavigatingRef.current &&
          !micRef.current
        ) {
          startListeningRef.current();
        }
      },
    });

    if (!ok && !isUnmountedRef.current) {
      assistantSpeakingRef.current = false;
      assistantSpeechTextRef.current = '';
      setNeedsGestureUnlock(true);
    }
  }, [
    activeLang,
    settings.speechLanguage,
    speak,
    stopSpeech,
  ]);

  useEffect(() => {
    speakStartupGreetingRef.current = () => {
      void speakStartupGreeting();
    };
  }, [speakStartupGreeting]);

  // Automatically greet and listen as soon as the website opens when Voice Assistant is enabled
  useEffect(() => {
    isUnmountedRef.current = false;
    isNavigatingRef.current = false;

    if (!settings.voiceAssistantEnabled) {
      hasAutoGreetedRef.current = false;
      stopMic();
      return;
    }

    if (hasAutoGreetedRef.current) return;
    hasAutoGreetedRef.current = true;

    if (micSupported) startListeningRef.current();
    const timer = window.setTimeout(() => {
      if (!isUnmountedRef.current && settings.voiceAssistantEnabled) {
        speakStartupGreetingRef.current();
      }
    }, 350);

    return () => {
      window.clearTimeout(timer);
    };
  }, [micSupported, settings.voiceAssistantEnabled, stopMic]);

  // If browser autoplay blocked initial audio before first tap, resume smoothly on first interaction
  useEffect(() => {
    if (!needsGestureUnlock || !settings.voiceAssistantEnabled) return;
    const onFirstGesture = () => {
      setNeedsGestureUnlock(false);
      void speakStartupGreeting();
    };
    window.addEventListener('pointerdown', onFirstGesture, { once: true });
    window.addEventListener('keydown', onFirstGesture, { once: true });
    return () => {
      window.removeEventListener('pointerdown', onFirstGesture);
      window.removeEventListener('keydown', onFirstGesture);
    };
  }, [needsGestureUnlock, settings.voiceAssistantEnabled, speakStartupGreeting]);

  useEffect(() => {
    return () => {
      isUnmountedRef.current = true;
      shouldKeepListeningRef.current = false;
      if (restartListeningTimerRef.current !== null) {
        window.clearTimeout(restartListeningTimerRef.current);
      }
      micRef.current?.abort();
    };
  }, []);

  const handleTextSubmit = (e: FormEvent) => {
    e.preventDefault();
    const clean = typedReply.trim();
    if (!clean) return;
    setTypedReply('');
    handleUserReply(clean);
  };

  const assistantStatusLabel = !settings.voiceAssistantEnabled
    ? activeLang === 'hindi'
      ? 'वॉइस असिस्टेंट बंद है (सेटिंग्स में चालू करें)'
      : activeLang === 'english'
        ? 'Voice Assistant is Off (Enable in Settings)'
        : 'Voice Assistant Band Hai (Settings mein On karein)'
    : speech.isSpeaking || speech.isLoadingAudio
      ? activeLang === 'hindi'
        ? 'लाइव · बोल रहा है...'
        : activeLang === 'english'
          ? 'Live · Speaking...'
          : 'Live · Bol raha hai...'
      : isListening
        ? activeLang === 'hindi'
          ? 'लाइव · आपका जवाब सुन रहा है...'
          : activeLang === 'english'
            ? 'Live · Listening for your answer...'
            : 'Live · Aapka jawab sun raha hai...'
        : activeLang === 'hindi'
          ? 'लाइव · आपके जवाब का इंतज़ार है'
          : activeLang === 'english'
            ? 'Live · Waiting for your response'
            : 'Live · Aapke jawab ka intezaar hai';

  const promptHeading =
    activeLang === 'hindi'
      ? 'आपको किस प्रकार की मदद चाहिए?'
      : activeLang === 'english'
        ? 'What kind of help do you need?'
        : 'Aapko kis type ki help chahiye?';

  const promptSub =
    activeLang === 'hindi'
      ? 'अपना जवाब बोलें या नीचे दिए गए तीन विकल्पों में से किसी एक पर टैप करें।'
      : activeLang === 'english'
        ? 'Speak your answer aloud or tap one of the three options below.'
        : 'Apna jawab bolkar batayein ya neeche diye gaye teen options mein se ek chunein.';

  const speakBtnLabel = isListening
    ? activeLang === 'hindi'
      ? 'सुन रहा है... रोकें'
      : activeLang === 'english'
        ? 'Listening... Stop'
        : 'Sun raha hai... Rokein'
    : activeLang === 'hindi'
      ? 'बोलकर जवाब दें'
      : activeLang === 'english'
        ? 'Speak Answer'
        : 'Bolkar Jawab Dein';

  const replayLabel =
    activeLang === 'hindi'
      ? 'दोबारा सुनें'
      : activeLang === 'english'
        ? 'Replay Prompt'
        : 'Dobara Sunein';

  const stopLabel =
    activeLang === 'hindi'
      ? 'रोकें'
      : activeLang === 'english'
        ? 'Stop'
        : 'Rokein';

  const inputPlaceholder =
    activeLang === 'hindi'
      ? 'या यहाँ लिखें (जैसे: मुझे आसपास की चीज़ें देखनी हैं)...'
      : activeLang === 'english'
        ? 'Or type your answer (e.g. I want to see things around me)...'
        : 'Ya yahan likhein (jaise: mujhe aas paas ki chize dekhni hai)...';

  const landing = getUiStrings(activeLang).landing;

  return (
    <div className="mx-auto max-w-4xl space-y-6 pb-8">
        <section className="surface-card grid items-center gap-5 overflow-hidden rounded-2xl p-5 sm:grid-cols-[minmax(0,1fr)_minmax(240px,0.8fr)] sm:p-7">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-[#168C24]">
              Accessibility Copilot
            </p>
            <h1 className="mt-2 font-display text-2xl font-extrabold text-[#24262B] sm:text-3xl">
              {landing.heroTitle}
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-[#777D87]">
              {landing.heroSubtitle}
            </p>
          </div>
          <img
            src="/images/accessibility-hero.png"
            alt=""
            className="mx-auto max-h-56 w-full max-w-sm object-contain"
          />
        </section>

      {/* Live Voice Assistant Card — Speaks & Displays the 3 Core Questions */}
      <section
        data-testid="voice-assistant-card"
        aria-label="Live Voice Assistant"
        className="surface-charcoal rounded-2xl p-6 sm:p-8 space-y-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${
                settings.voiceAssistantEnabled
                  ? 'bg-[#24B32B] text-white'
                  : 'bg-[#383B43] text-white/60'
              }`}
            >
              {speech.isSpeaking || speech.isLoadingAudio ? (
                <SoundWaveIcon active />
              ) : (
                <Volume2 className="h-5 w-5" aria-hidden="true" />
              )}
            </div>
            <div>
              <p
                data-testid="voice-assistant-status"
                className="text-xs font-semibold uppercase tracking-wider text-[#7CE582]"
              >
                {assistantStatusLabel}
              </p>
              <h1 className="font-display text-2xl sm:text-3xl font-bold text-white">
                {promptHeading}
              </h1>
            </div>
          </div>

          {/* Compact Language Switcher (Hinglish default, Hindi, English) */}
          <div className="flex items-center gap-1.5">
            {(
              [
                { code: 'hinglish' as AppUiLanguage, label: 'Hinglish' },
                { code: 'hindi' as AppUiLanguage, label: 'हिन्दी' },
                { code: 'english' as AppUiLanguage, label: 'EN' },
              ]
            ).map((opt) => (
              <button
                key={opt.code}
                type="button"
                onClick={() =>
                  updateSettings({
                    appLanguage: opt.code,
                    aiLanguage: opt.code,
                    speechLanguage: opt.code,
                  })
                }
                aria-pressed={activeLang === opt.code}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                  activeLang === opt.code
                    ? 'bg-[#24B32B] text-white'
                    : 'bg-[#383B43] text-white/75 hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <p className="text-sm sm:text-base text-white/85 leading-relaxed">
          {promptSub}
        </p>

        {/* Visible Spoken Prompt Box ("bolrga bhi aur dikhega bhi") */}
        <div className="rounded-xl bg-[#383B43]/80 p-4 text-sm text-white/95 leading-relaxed">
          {STARTUP_VOICE_PROMPT[activeLang]}
        </div>

        {/* Live Voice Controls */}
        <div className="flex flex-wrap items-center gap-2.5">
          {micSupported && (
            <button
              type="button"
              data-testid="voice-assistant-listen-btn"
              onClick={() => (isListening ? stopMic() : startListening())}
              className={`btn-ac px-5 text-sm ${
                isListening ? 'bg-red-600 text-white hover:bg-red-700' : 'btn-ac-primary'
              }`}
            >
              {isListening ? (
                <MicOff className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Mic className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{speakBtnLabel}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="voice-assistant-replay-btn"
            onClick={() => void speakStartupGreeting()}
            className="btn-ac btn-ac-dark-outline px-4 text-sm"
          >
            <RotateCcw className="h-4 w-4 text-[#7CE582]" aria-hidden="true" />
            <span>{replayLabel}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              stopMic();
              speech.stop();
            }}
            disabled={!speech.isSpeaking && !speech.isLoadingAudio && !isListening}
            className="btn-ac btn-ac-dark-outline px-4 text-sm"
          >
            <Square className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{stopLabel}</span>
          </button>

          <Link
            to="/settings"
            className="ml-auto inline-flex items-center gap-1.5 rounded-xl bg-[#383B43] px-3 py-2 text-xs font-semibold text-white/80 hover:text-white transition-colors"
          >
            <Settings className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {activeLang === 'hindi'
                ? 'असिस्टेंट सेटिंग्स'
                : activeLang === 'english'
                  ? 'Assistant Settings'
                  : 'Assistant Settings'}
            </span>
          </Link>
        </div>

        {/* Quick Text Fallback Input for Voice Assistant Commands */}
        <form onSubmit={handleTextSubmit} className="flex items-center gap-2 pt-1">
          <label htmlFor="voice-assistant-reply-input" className="sr-only">
            {inputPlaceholder}
          </label>
          <input
            id="voice-assistant-reply-input"
            data-testid="voice-assistant-input"
            type="text"
            value={typedReply}
            onChange={(e) => setTypedReply(e.target.value)}
            placeholder={inputPlaceholder}
            className="h-11 flex-1 rounded-xl border border-white/15 bg-[#1F2126] px-4 text-sm text-white placeholder:text-white/50 focus:border-[#24B32B] focus:outline-none"
          />
          <button
            type="submit"
            data-testid="voice-assistant-submit-btn"
            disabled={!typedReply.trim()}
            className="btn-ac btn-ac-primary !min-h-[44px] h-11 px-4 text-sm"
          >
            <Send className="h-4 w-4" aria-hidden="true" />
            <span className="hidden sm:inline">
              {activeLang === 'hindi' ? 'भेजें' : activeLang === 'english' ? 'Send' : 'Bhejein'}
            </span>
          </button>
        </form>

        {(heardText || assistantFeedback) && (
          <div className="rounded-xl border border-white/10 bg-[#1F2126]/80 px-4 py-2.5 text-xs sm:text-sm text-white/90 space-y-1">
            {heardText && (
              <p>
                <span className="font-semibold text-[#7CE582]">
                  {activeLang === 'hindi'
                    ? 'सुना गया: '
                    : activeLang === 'english'
                      ? 'Heard: '
                      : 'Suna gaya: '}
                </span>
                “{heardText}”
              </p>
            )}
            {assistantFeedback && <p className="text-white/80">{assistantFeedback}</p>}
          </div>
        )}
      </section>

      {/* Exactly 3 Ultra-Simple Accessibility Options */}
      <section aria-label="Choose your assistance" className="space-y-3">
        <div className="grid grid-cols-1 gap-3.5">
          {STARTUP_ASSISTANT_OPTIONS.map((option) => {
            const Icon = OPTION_ICONS[option.id];
            return (
              <button
                key={option.id}
                type="button"
                data-testid={`startup-option-${option.id}`}
                onClick={() => redirectToOption(option)}
                className="surface-card group flex w-full items-center justify-between gap-4 rounded-2xl p-5 sm:p-6 text-left transition-all hover:border-[#24B32B] hover:bg-[#F7FBF7] cursor-pointer"
              >
                <div className="flex items-start sm:items-center gap-4">
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[#E8F6E8] text-[#168C24] group-hover:bg-[#24B32B] group-hover:text-white transition-colors">
                    <Icon className="h-6 w-6" aria-hidden="true" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs font-semibold uppercase tracking-wider text-[#168C24]">
                      Option {option.number}
                    </p>
                    <h2 className="font-display text-lg sm:text-xl font-bold text-[#24262B]">
                      {option.title[activeLang]}
                    </h2>
                    <p className="text-sm text-[#777D87]">
                      {option.question[activeLang]}
                    </p>
                  </div>
                </div>

                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#F2F8FC] text-[#24262B] group-hover:bg-[#24B32B] group-hover:text-white transition-colors">
                  <ArrowRight className="h-5 w-5" aria-hidden="true" />
                </span>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
