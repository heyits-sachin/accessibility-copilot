import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import {
  AlertTriangle,
  Camera,
  CameraOff,
  Loader2,
  Mic,
  MicOff,
  RefreshCw,
  RotateCcw,
  ScanLine,
  Square,
  Upload,
  Volume2,
} from 'lucide-react';
import { SoundWaveIcon } from '../../components/SpeechStatusBar';
import { useSettings } from '../../context/SettingsContext';
import { useSpeechSynthesis } from '../../hooks/useSpeechSynthesis';
import { normalizeAppLanguage } from '../../i18n/translations';
import { askAboutScene, describeScene } from '../../services/api';
import {
  captureSampledFrame,
  getNextCameraDeviceId,
  requestCameraStream,
  stopCameraStream,
  type CameraDeviceInfo,
  type CameraFacingMode,
} from '../../services/cameraService';
import {
  detectObjectsLocally,
  estimateFrameBrightness,
} from '../../services/visionCvService';
import {
  analyzeDetectedObjects,
  buildSpokenCvSummary,
  formatDetectionsForPrompt,
} from '../../vision/spatialAnalyzer';
import {
  isSpeechRecognitionSupported,
  mapSpokenLanguageToBcp47,
  startSpeechRecognition,
  type SpeechSessionHandle,
} from '../../services/speechService';
import {
  isAssistantSpeechEcho,
  matchVisionVoiceCommand,
  VISION_ENTRY_PROMPTS,
} from '../../utils/voiceAssistantLogic';

interface SimpleScanResult {
  requestedText: string;
  isSpecificQuestion: boolean;
  description: string;
  safetyAlerts: string[];
  uncertainNote?: string;
}

interface LocalVisionAnalysis {
  context: string;
  fallbackText: string;
  safetyAlerts: string[];
}

export default function VisionAssistantPage() {
  const { settings } = useSettings();
  const speech = useSpeechSynthesis();

  const activeLang = normalizeAppLanguage(settings.appLanguage);
  const micSupported = isSpeechRecognitionSupported();

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(true);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [facingMode, setFacingMode] = useState<CameraFacingMode>('environment');
  const [cameraDevices, setCameraDevices] = useState<CameraDeviceInfo[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState('');
  const [uploadedPreview, setUploadedPreview] = useState<string | null>(null);

  const [isScanning, setIsScanning] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [questionText, setQuestionText] = useState('');
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<SimpleScanResult | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const uploadedImgRef = useRef<HTMLImageElement | null>(null);
  const captureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const micRef = useRef<SpeechSessionHandle | null>(null);
  const shouldKeepListeningRef = useRef(false);
  const micSessionIdRef = useRef(0);
  const restartListeningTimerRef = useRef<number | null>(null);
  const assistantSpeakingRef = useRef(false);
  const assistantSpeechTextRef = useRef('');
  const assistantSpeechRequestIdRef = useRef(0);
  const ignoreSpeechUntilRef = useRef(0);
  const cameraActiveRef = useRef(false);
  const uploadedPreviewRef = useRef<string | null>(null);
  const resumeVoiceAssistantRef = useRef<() => void>(() => {});
  const isUnmountedRef = useRef(false);
  const hasSpokenEntryRef = useRef(false);
  const scanInFlightRef = useRef(false);
  const scanRequestIdRef = useRef(0);
  const scanAbortControllerRef = useRef<AbortController | null>(null);

  const stopMic = useCallback(() => {
    shouldKeepListeningRef.current = false;
    micSessionIdRef.current += 1;
    if (restartListeningTimerRef.current !== null) {
      window.clearTimeout(restartListeningTimerRef.current);
      restartListeningTimerRef.current = null;
    }
    micRef.current?.abort();
    micRef.current = null;
    setIsListening(false);
  }, []);

  const stopCamera = useCallback(() => {
    stopCameraStream(streamRef.current);
    streamRef.current = null;
    cameraActiveRef.current = false;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraActive(false);
  }, []);

  const captureCurrentImage = useCallback((): {
    dataUrl: string | null;
    isLowLight: boolean;
    sourceEl: HTMLVideoElement | HTMLImageElement | null;
  } => {
    const canvas = captureCanvasRef.current;

    if (cameraActiveRef.current && videoRef.current && videoRef.current.videoWidth > 0 && canvas) {
      const sampled = captureSampledFrame(videoRef.current, canvas, 1024, 0.9);
      const { isLowLight } = estimateFrameBrightness(videoRef.current);
      return {
        dataUrl: sampled?.dataUrl ?? null,
        isLowLight,
        sourceEl: videoRef.current,
      };
    }

    if (uploadedPreviewRef.current) {
      let isLowLight = false;
      if (uploadedImgRef.current) {
        isLowLight = estimateFrameBrightness(uploadedImgRef.current).isLowLight;
      }
      return {
        dataUrl: uploadedPreviewRef.current,
        isLowLight,
        sourceEl: uploadedImgRef.current,
      };
    }

    return { dataUrl: null, isLowLight: false, sourceEl: null };
  }, []);

  const resumeVoiceAssistant = useCallback(() => {
    if (!settings.voiceAssistantEnabled || !micSupported) return;
    if (micRef.current || !shouldKeepListeningRef.current) return;
    window.setTimeout(() => {
      if (!isUnmountedRef.current && !micRef.current && shouldKeepListeningRef.current) {
        resumeVoiceAssistantRef.current();
      }
    }, 250);
  }, [micSupported, settings.voiceAssistantEnabled]);

  const speakAndResume = useCallback(
    (text: string, id: string) => {
      const speechRequestId = ++assistantSpeechRequestIdRef.current;
      assistantSpeakingRef.current = true;
      assistantSpeechTextRef.current = text;
      void speech
        .speak(text, {
          language: settings.speechLanguage,
          id,
          onEnd: () => {
            if (speechRequestId !== assistantSpeechRequestIdRef.current) return;
            assistantSpeakingRef.current = false;
            ignoreSpeechUntilRef.current = Date.now() + 500;
            resumeVoiceAssistant();
          },
        })
        .then((started) => {
          if (!started && speechRequestId === assistantSpeechRequestIdRef.current) {
            assistantSpeakingRef.current = false;
            assistantSpeechTextRef.current = '';
            ignoreSpeechUntilRef.current = Date.now() + 500;
            resumeVoiceAssistant();
          }
        });
    },
    [resumeVoiceAssistant, settings.speechLanguage, speech]
  );

  const stopAssistantSpeech = useCallback(() => {
    assistantSpeechRequestIdRef.current += 1;
    speech.stop();
    assistantSpeakingRef.current = false;
    assistantSpeechTextRef.current = '';
    ignoreSpeechUntilRef.current = 0;
  }, [speech]);

  const performScan = useCallback(
    async (customQuestion?: string) => {
      if (isUnmountedRef.current) return;

      const requestId = ++scanRequestIdRef.current;
      scanAbortControllerRef.current?.abort();
      const controller = new AbortController();
      scanAbortControllerRef.current = controller;
      stopAssistantSpeech();

      const { dataUrl, isLowLight, sourceEl } = captureCurrentImage();
      if (!dataUrl) {
        scanInFlightRef.current = false;
        scanAbortControllerRef.current = null;
        setIsScanning(false);
        const noImgMsg =
          activeLang === 'hindi'
            ? 'कैमरा या फोटो तैयार नहीं है। कृपया कैमरा चालू करें या फोटो अपलोड करें।'
            : activeLang === 'english'
              ? 'Camera or photo is not ready yet. Please turn on the camera or upload a photo.'
              : 'Camera ya photo ready nahi hai. Kripya camera chalu karein ya photo upload karein.';
        setScanError(noImgMsg);
        if (settings.voiceAssistantEnabled || settings.autoSpeak) {
          speakAndResume(noImgMsg, 'vision-no-frame');
        } else {
          resumeVoiceAssistant();
        }
        return;
      }

      scanInFlightRef.current = true;
      setScanError(null);
      setScanResult(null);
      setIsScanning(true);

      const trimmedQ = (customQuestion ?? questionText).trim();
      const isSpecificQuestion = trimmedQ.length > 0;
      const defaultRequestLabel =
        activeLang === 'hindi'
          ? 'आसपास की चीज़ें स्कैन करें'
          : activeLang === 'english'
            ? 'Scan what is around me'
            : 'Aas-paas ki cheezein scan karein';
      const requestedText = isSpecificQuestion ? trimmedQ : defaultRequestLabel;

      const localVisionPromise = (async (): Promise<LocalVisionAnalysis | null> => {
        if (!sourceEl) return null;
        try {
          const width =
            sourceEl instanceof HTMLVideoElement
              ? sourceEl.videoWidth
              : sourceEl.naturalWidth;
          const height =
            sourceEl instanceof HTMLVideoElement
              ? sourceEl.videoHeight
              : sourceEl.naturalHeight;
          if (width <= 0 || height <= 0) return null;

          const cvRun = await detectObjectsLocally(sourceEl, 10, 0.5);
          const analyzed = analyzeDetectedObjects(cvRun.detections, width, height, 0.5);

          const summary = buildSpokenCvSummary(analyzed, settings.aiLanguage);
          return {
            context: formatDetectionsForPrompt(analyzed),
            fallbackText: analyzed.length > 0 ? summary.text : '',
            safetyAlerts: summary.alerts,
          };
        } catch {
          return null;
        }
      })();
      const isCurrentRequest = () =>
        requestId === scanRequestIdRef.current &&
        !controller.signal.aborted &&
        !isUnmountedRef.current;

      try {
        let description = '';
        let safetyAlerts: string[] = [];
        let uncertainNote: string | undefined;
        const localVisionForPrompt = isSpecificQuestion
          ? null
          : await Promise.race([
              localVisionPromise,
              new Promise<null>((resolve) => {
                window.setTimeout(() => resolve(null), 300);
              }),
            ]);
        if (!isCurrentRequest()) return;

        if (isSpecificQuestion) {
          const res = await askAboutScene(
            dataUrl,
            trimmedQ,
            settings.aiLanguage,
            controller.signal
          );
          description = res.answer.trim();
        } else {
          const res = await describeScene(dataUrl, settings.aiLanguage, {
            mode: 'explore',
            cvContext: localVisionForPrompt?.context ?? '',
            isLowLight,
            signal: controller.signal,
          });
          description = res.description.trim();
          safetyAlerts = res.safetyAlerts ?? [];
          uncertainNote = res.uncertainNote;
        }

        if (isCurrentRequest()) {
          setScanResult({
            requestedText,
            isSpecificQuestion,
            description,
            safetyAlerts,
            uncertainNote,
          });
          setQuestionText('');
          if (settings.voiceAssistantEnabled || settings.autoSpeak) {
            speakAndResume(description, 'vision-scan-result');
          }
        }
      } catch (err) {
        if (!isCurrentRequest()) return;

        const localFallback = await Promise.race([
          localVisionPromise,
          new Promise<null>((resolve) => {
            window.setTimeout(() => resolve(null), 750);
          }),
        ]);
        if (!isCurrentRequest()) return;

        if (localFallback?.fallbackText) {
          setScanResult({
            requestedText,
            isSpecificQuestion,
            description: localFallback.fallbackText,
            safetyAlerts: localFallback.safetyAlerts,
          });
          if (settings.voiceAssistantEnabled || settings.autoSpeak) {
            speakAndResume(localFallback.fallbackText, 'vision-scan-fallback');
          }
        } else {
          const fallbackErr =
            err instanceof Error
              ? err.message
              : activeLang === 'hindi'
                ? 'स्कैन करने में समस्या आई। कृपया फिर से प्रयास करें।'
                : activeLang === 'english'
                  ? 'Could not scan this image right now. Please try again.'
                  : 'Scan karne mein problem aayi. Kripya dobara try karein.';
          setScanError(fallbackErr);
          if (settings.voiceAssistantEnabled || settings.autoSpeak) {
            speakAndResume(fallbackErr, 'vision-scan-error');
          } else {
            resumeVoiceAssistant();
          }
        }
      } finally {
        if (requestId === scanRequestIdRef.current) {
          scanInFlightRef.current = false;
          scanAbortControllerRef.current = null;
        }
        if (requestId === scanRequestIdRef.current && !isUnmountedRef.current) {
          setIsScanning(false);
        }
      }
    },
    [
      activeLang,
      captureCurrentImage,
      questionText,
      settings.aiLanguage,
      settings.autoSpeak,
      settings.speechLanguage,
      settings.voiceAssistantEnabled,
      resumeVoiceAssistant,
      speakAndResume,
      stopAssistantSpeech,
    ]
  );

  const startVoiceListen = useCallback(() => {
    if (!micSupported || isUnmountedRef.current) return;
    if (restartListeningTimerRef.current !== null) {
      window.clearTimeout(restartListeningTimerRef.current);
      restartListeningTimerRef.current = null;
    }
    micSessionIdRef.current += 1;
    const sessionId = micSessionIdRef.current;
    micRef.current?.abort();
    micRef.current = null;
    shouldKeepListeningRef.current = true;
    setScanError(null);

    const session = startSpeechRecognition({
      lang: mapSpokenLanguageToBcp47(settings.speechLanguage),
      continuous: true,
      onInterim: (interim) => {
        if (!isUnmountedRef.current && !scanInFlightRef.current && !assistantSpeakingRef.current) {
          setQuestionText(interim);
        }
      },
      onFinal: (finalText) => {
        if (isUnmountedRef.current) return;
        const intent = matchVisionVoiceCommand(finalText, activeLang);
        if (
          (assistantSpeakingRef.current ||
            Date.now() < ignoreSpeechUntilRef.current) &&
          isAssistantSpeechEcho(finalText, assistantSpeechTextRef.current)
        ) {
          return;
        }

        if (intent.type === 'stop') {
          stopAssistantSpeech();
          return;
        }
        if (intent.type === 'repeat') {
          if (scanResult?.description) {
            speakAndResume(scanResult.description, 'vision-repeat');
          } else {
            resumeVoiceAssistant();
          }
          return;
        }
        if (intent.type === 'ask') {
          setQuestionText(intent.question);
          void performScan(intent.question);
          return;
        }
        void performScan('');
      },
      onError: (message) => {
        if (sessionId !== micSessionIdRef.current || isUnmountedRef.current) return;
        if (/permission was denied|not supported/i.test(message)) {
          shouldKeepListeningRef.current = false;
          setCameraError(message);
        }
      },
      onEnd: () => {
        if (sessionId !== micSessionIdRef.current || isUnmountedRef.current) return;
        micRef.current = null;
        setIsListening(false);
        if (shouldKeepListeningRef.current && restartListeningTimerRef.current === null) {
          restartListeningTimerRef.current = window.setTimeout(() => {
            restartListeningTimerRef.current = null;
            resumeVoiceAssistantRef.current();
          }, 300);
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
    activeLang,
    micSupported,
    performScan,
    scanResult,
    settings.speechLanguage,
    speakAndResume,
    stopAssistantSpeech,
  ]);

  useEffect(() => {
    resumeVoiceAssistantRef.current = startVoiceListen;
  }, [startVoiceListen]);

  useEffect(() => {
    if (settings.voiceAssistantEnabled && micSupported) {
      resumeVoiceAssistantRef.current();
    } else {
      stopMic();
    }
  }, [micSupported, settings.voiceAssistantEnabled, stopMic]);

  const startCamera = useCallback(
    async (mode: CameraFacingMode = 'environment', preferredDeviceId?: string) => {
      setCameraError(null);
      setCameraStarting(true);
      stopCamera();

      try {
        const res = await requestCameraStream(mode, preferredDeviceId);

        if (isUnmountedRef.current) {
          stopCameraStream(res.stream);
          return;
        }

        streamRef.current = res.stream;
        setCameraDevices(res.devices);
        setActiveDeviceId(res.activeDeviceId);
        setUploadedPreview(null);
        uploadedPreviewRef.current = null;
        cameraActiveRef.current = true;
        setCameraActive(true);
        setCameraStarting(false);

        if (videoRef.current) {
          videoRef.current.srcObject = res.stream;
          try {
            await videoRef.current.play();
          } catch {
            // Browser autoplay handled on video ready
          }
          if (videoRef.current.videoWidth === 0) {
            await new Promise<void>((resolve) => {
              const video = videoRef.current;
              if (!video) {
                resolve();
                return;
              }
              const finish = () => {
                window.clearTimeout(timeout);
                video.removeEventListener('loadeddata', finish);
                resolve();
              };
              const timeout = window.setTimeout(finish, 2000);
              video.addEventListener('loadeddata', finish, { once: true });
            });
          }
        }

        // Check the live frame first, while voice recognition remains active.
        if (!hasSpokenEntryRef.current && settings.voiceAssistantEnabled) {
          hasSpokenEntryRef.current = true;
          const scanIdAtCheckStart = scanRequestIdRef.current;
          let objectDetected: boolean | null = null;
          const video = videoRef.current;
          if (video && video.videoWidth > 0) {
            try {
              const detection = await detectObjectsLocally(video, 10, 0.5);
              objectDetected = detection.detections.length > 0;
            } catch {
              objectDetected = null;
            }
          }

          if (
            isUnmountedRef.current ||
            scanIdAtCheckStart !== scanRequestIdRef.current
          ) {
            return;
          }

          const entryPrompt =
            objectDetected === true
              ? VISION_ENTRY_PROMPTS.cameraObjectDetected[activeLang]
              : objectDetected === false
                ? VISION_ENTRY_PROMPTS.cameraNoObjectDetected[activeLang]
                : VISION_ENTRY_PROMPTS.cameraReady[activeLang];
          speakAndResume(entryPrompt, 'vision-entry-prompt');
        }
      } catch (err) {
        if (isUnmountedRef.current) return;
        const msg =
          err instanceof Error
            ? err.message
            : activeLang === 'hindi'
              ? 'कैमरा एक्सेस नहीं मिला। आप फोटो अपलोड करके स्कैन कर सकते हैं।'
              : activeLang === 'english'
                ? 'Could not access the camera. You can upload a photo to scan.'
                : 'Camera access nahi mila. Aap photo upload karke scan kar sakte hain.';
        setCameraError(msg);
        cameraActiveRef.current = false;
        setCameraActive(false);
        setCameraStarting(false);

        if (!hasSpokenEntryRef.current && settings.voiceAssistantEnabled) {
          hasSpokenEntryRef.current = true;
          speakAndResume(
            VISION_ENTRY_PROMPTS.cameraUnavailable[activeLang],
            'vision-entry-fallback'
          );
        }
      }
    },
    [
      activeLang,
      settings.voiceAssistantEnabled,
      speakAndResume,
      stopCamera,
    ]
  );

  // Automatically request camera access as soon as the Vision tab opens
  useEffect(() => {
    isUnmountedRef.current = false;
    hasSpokenEntryRef.current = false;
    void startCamera('environment');

    return () => {
      isUnmountedRef.current = true;
      scanRequestIdRef.current += 1;
      scanAbortControllerRef.current?.abort();
      micRef.current?.abort();
      stopCameraStream(streamRef.current);
      streamRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ensure video srcObject attaches whenever cameraActive toggles true
  useEffect(() => {
    if (cameraActive && videoRef.current && streamRef.current) {
      if (videoRef.current.srcObject !== streamRef.current) {
        videoRef.current.srcObject = streamRef.current;
        void videoRef.current.play().catch(() => {});
      }
    }
  }, [cameraActive]);

  const handleSwitchCamera = () => {
    const nextId = getNextCameraDeviceId(cameraDevices, activeDeviceId);
    if (nextId) {
      void startCamera(facingMode, nextId);
      return;
    }
    const nextFacing: CameraFacingMode =
      facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(nextFacing);
    void startCamera(nextFacing);
  };

  const handlePhotoUpload = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setScanError(
        activeLang === 'hindi'
          ? 'कृपया एक सही फोटो चुनें (JPG, PNG, या WebP)।'
          : activeLang === 'english'
            ? 'Please select a valid image file (JPG, PNG, or WebP).'
            : 'Kripya ek valid photo select karein (JPG, PNG, ya WebP).'
      );
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && !isUnmountedRef.current) {
        stopCamera();
        setCameraError(null);
        setScanError(null);
        setUploadedPreview(reader.result);
        uploadedPreviewRef.current = reader.result;
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleQuestionSubmit = (e: FormEvent) => {
    e.preventDefault();
    void performScan(questionText);
  };

  const labels = {
    title:
      activeLang === 'hindi'
        ? 'विज़न स्कैनर'
        : activeLang === 'english'
          ? 'Vision Scanner'
          : 'Vision Scanner',
    subtitle:
      activeLang === 'hindi'
        ? 'जो स्कैन करना है कैमरा उसकी तरफ करें और स्कैन दबाएं — असिस्टेंट बोलकर बताएगा।'
        : activeLang === 'english'
          ? 'Point the camera at anything you want to scan — the assistant will explain it aloud.'
          : 'Jo scan karna hai camera uski taraf karein aur Scan dabayein — assistant bolkar batayega.',
    scanBtn: isScanning
      ? activeLang === 'hindi'
        ? 'स्कैन हो रहा है...'
        : activeLang === 'english'
          ? 'Scanning...'
          : 'Scan ho raha hai...'
      : activeLang === 'hindi'
        ? 'स्कैन करें'
        : activeLang === 'english'
          ? 'Scan Now'
          : 'Scan Karein',
    voiceBtn: isListening
      ? activeLang === 'hindi'
        ? 'सुन रहा है...'
        : activeLang === 'english'
          ? 'Listening...'
          : 'Sun raha hai...'
      : activeLang === 'hindi'
        ? 'बोलकर पूछें'
        : activeLang === 'english'
          ? 'Ask by Voice'
          : 'Bol kar Poochein',
    uploadBtn:
      activeLang === 'hindi'
        ? 'फोटो अपलोड'
        : activeLang === 'english'
          ? 'Upload Photo'
          : 'Photo Upload',
    retryCamera:
      activeLang === 'hindi'
        ? 'कैमरा चालू करें'
        : activeLang === 'english'
          ? 'Start Camera'
          : 'Camera Chalu Karein',
    questionPlaceholder:
      activeLang === 'hindi'
        ? 'वैकल्पिक: क्या जानना चाहते हैं? (जैसे: मेरे सामने क्या है? / इस पर क्या लिखा है?)'
        : activeLang === 'english'
          ? 'Optional: What should I check? (e.g., What is in front of me? / What is written here?)'
          : 'Optional: Kya jaanna hai? (jaise: mere saamne kya hai? / is par kya likha hai?)',
    requestedLabel:
      activeLang === 'hindi'
        ? 'आपने जो स्कैन करने को कहा'
        : activeLang === 'english'
          ? 'What You Asked to Scan'
          : 'Aapne Jo Scan Karne Ko Kaha',
    resultLabel:
      activeLang === 'hindi'
        ? 'स्कैन का सटीक विवरण'
        : activeLang === 'english'
          ? 'Accurate Scan Result'
          : 'Scan Ka Sateek Result',
    replayBtn:
      activeLang === 'hindi'
        ? 'दोबारा सुनें'
        : activeLang === 'english'
          ? 'Replay Voice'
          : 'Dobara Sunein',
    stopBtn:
      activeLang === 'hindi'
        ? 'आवाज़ रोकें'
        : activeLang === 'english'
          ? 'Stop Voice'
          : 'Awaaz Rokein',
    emptyHint:
      activeLang === 'hindi'
        ? 'स्कैन करें बटन दबाएं या बोलें "स्कैन करो" — स्कैन होते ही असिस्टेंट आपको बोलकर बताएगा।'
        : activeLang === 'english'
          ? 'Tap Scan Now or say "Scan" — the assistant will immediately tell you aloud what is in front of you.'
          : 'Scan Karein button dabayein ya bolein "Scan karo" — scan hote hi assistant aapko bolkar batayega ki aas-paas kya hai.',
  };

  const liveBadge = isScanning
    ? labels.scanBtn
    : isListening
      ? labels.voiceBtn
      : speech.isSpeaking
        ? activeLang === 'hindi'
          ? 'बोलकर बता रहा है'
          : activeLang === 'english'
            ? 'Speaking aloud'
            : 'Bolkar bata raha hai'
        : cameraActive
          ? activeLang === 'hindi'
            ? 'कैमरा लाइव है'
            : activeLang === 'english'
              ? 'Camera Live'
              : 'Camera Live Hai'
          : uploadedPreview
            ? activeLang === 'hindi'
              ? 'फोटो तैयार है'
              : activeLang === 'english'
                ? 'Photo Ready'
                : 'Photo Ready Hai'
            : cameraStarting
              ? activeLang === 'hindi'
                ? 'कैमरा शुरू हो रहा है...'
                : activeLang === 'english'
                  ? 'Starting camera...'
                  : 'Camera shuru ho raha hai...'
              : activeLang === 'hindi'
                ? 'कैमरा बंद है'
                : activeLang === 'english'
                  ? 'Camera Off'
                  : 'Camera Band Hai';

  return (
    <div className="mx-auto max-w-4xl space-y-5 pb-6">
      {/* Ultra-Simple Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-[#24262B]">
            {labels.title}
          </h1>
          <p className="mt-1 text-sm text-[#777D87]">{labels.subtitle}</p>
        </div>

        <span
          data-testid="vision-status-badge"
          className="inline-flex items-center gap-2 rounded-xl border border-[#E2E8EC] bg-white px-3.5 py-2 text-xs font-semibold text-[#24262B]"
        >
          <span
            className={`h-2 w-2 rounded-full ${
              cameraActive || uploadedPreview ? 'bg-[#24B32B]' : 'bg-[#777D87]'
            }`}
            aria-hidden="true"
          />
          <span>{liveBadge}</span>
        </span>
      </div>

      <canvas ref={captureCanvasRef} className="hidden" aria-hidden="true" />

      {/* Main Dark Charcoal Camera / Preview Stage */}
      <section aria-label="Vision Camera" className="surface-card overflow-hidden rounded-2xl">
        <div className="relative h-[320px] sm:h-[400px] w-full overflow-hidden bg-[#292B31]">
          {cameraActive ? (
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className="h-full w-full object-cover"
            />
          ) : uploadedPreview ? (
            <img
              ref={uploadedImgRef}
              src={uploadedPreview}
              alt="Selected photo ready for scanning"
              className="h-full w-full object-contain bg-[#292B31]"
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center p-6 text-center text-white">
              {cameraStarting ? (
                <>
                  <Loader2 className="h-10 w-10 animate-spin text-[#24B32B]" aria-hidden="true" />
                  <p className="mt-4 font-display text-lg font-bold">{liveBadge}</p>
                </>
              ) : (
                <>
                  <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-[#383B43] text-white/80">
                    <CameraOff className="h-8 w-8" aria-hidden="true" />
                  </div>
                  <p className="mt-4 max-w-md text-sm text-white/85">
                    {cameraError ||
                      (activeLang === 'hindi'
                        ? 'कैमरा चालू करें या स्कैन करने के लिए फोटो चुनें।'
                        : activeLang === 'english'
                          ? 'Turn on your camera or upload a photo to scan.'
                          : 'Camera chalu karein ya scan karne ke liye photo upload karein.')}
                  </p>
                  <button
                    type="button"
                    onClick={() => void startCamera(facingMode)}
                    className="btn-ac btn-ac-primary mt-4 px-5 text-sm"
                  >
                    <Camera className="h-4 w-4" aria-hidden="true" />
                    <span>{labels.retryCamera}</span>
                  </button>
                </>
              )}
            </div>
          )}

          {/* Subtle Scanning Overlay */}
          {isScanning && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#292B31]/40 backdrop-blur-[1px]">
              <div className="flex items-center gap-2.5 rounded-xl bg-[#292B31]/95 px-4 py-2.5 text-sm font-semibold text-white shadow-lg">
                <Loader2 className="h-4 w-4 animate-spin text-[#24B32B]" aria-hidden="true" />
                <span>{labels.scanBtn}</span>
              </div>
            </div>
          )}

          {/* Minimal Top-Right Camera Utility Icons */}
          <div className="absolute right-3 top-3 flex items-center gap-2">
            {cameraActive && (
              <>
                <button
                  type="button"
                  onClick={handleSwitchCamera}
                  aria-label="Switch camera"
                  className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#292B31]/85 text-white hover:bg-[#383B43] transition-colors cursor-pointer"
                >
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={stopCamera}
                  aria-label="Turn off camera"
                  className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#292B31]/85 text-white hover:bg-[#383B43] transition-colors cursor-pointer"
                >
                  <CameraOff className="h-4 w-4" aria-hidden="true" />
                </button>
              </>
            )}
            {!cameraActive && !cameraStarting && uploadedPreview && (
              <button
                type="button"
                onClick={() => void startCamera(facingMode)}
                className="flex items-center gap-1.5 rounded-xl bg-[#292B31]/90 px-3 py-2 text-xs font-semibold text-white hover:bg-[#383B43] cursor-pointer"
              >
                <Camera className="h-3.5 w-3.5 text-[#24B32B]" aria-hidden="true" />
                <span>{labels.retryCamera}</span>
              </button>
            )}
          </div>
        </div>

        {/* Clean Action Bar — ONE Prominent Primary Scan Button + Voice + Photo Fallback */}
        <div className="p-4 sm:p-5 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-[1.5fr_1fr_1fr] gap-2.5">
            <button
              type="button"
              data-testid="vision-scan-btn"
              onClick={() => void performScan()}
              disabled={isScanning || (!cameraActive && !uploadedPreview)}
              className="btn-ac btn-ac-primary h-13 text-base"
            >
              {isScanning ? (
                <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
              ) : (
                <ScanLine className="h-5 w-5" aria-hidden="true" />
              )}
              <span>{labels.scanBtn}</span>
            </button>

            {micSupported && (
              <button
                type="button"
                data-testid="vision-voice-btn"
                onClick={() => (isListening ? stopMic() : startVoiceListen())}
                disabled={isScanning}
                className={`btn-ac h-13 text-sm ${
                  isListening
                    ? 'bg-red-600 text-white hover:bg-red-700'
                    : 'btn-ac-secondary'
                }`}
              >
                {isListening ? (
                  <MicOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Mic className="h-4 w-4" aria-hidden="true" />
                )}
                <span>{labels.voiceBtn}</span>
              </button>
            )}

            <label className="btn-ac btn-ac-surface h-13 text-sm cursor-pointer">
              <Upload className="h-4 w-4 text-[#168C24]" aria-hidden="true" />
              <span>{labels.uploadBtn}</span>
              <input
                data-testid="vision-upload-input"
                type="file"
                accept="image/*"
                onChange={handlePhotoUpload}
                className="sr-only"
              />
            </label>
          </div>

          {/* Optional Simple Question Input */}
          <form onSubmit={handleQuestionSubmit} className="flex items-center gap-2">
            <label htmlFor="vision-question-input" className="sr-only">
              {labels.questionPlaceholder}
            </label>
            <input
              id="vision-question-input"
              data-testid="vision-question-input"
              type="text"
              value={questionText}
              onChange={(e) => setQuestionText(e.target.value)}
              placeholder={labels.questionPlaceholder}
              className="h-11 flex-1 rounded-xl border border-[#E2E8EC] bg-[#F2F8FC] px-4 text-sm text-[#24262B] placeholder:text-[#777D87] focus:border-[#24B32B] focus:bg-white focus:outline-none"
            />
          </form>

          {scanError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs sm:text-sm font-medium text-red-700"
            >
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{scanError}</span>
            </div>
          )}
        </div>
      </section>

      {/* Spoken Scan Result Card */}
      <section
        data-testid="vision-result-card"
        aria-live="polite"
        className="surface-card rounded-2xl p-5 sm:p-6 space-y-4"
      >
        {scanResult ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#E8F6E8] text-[#168C24]">
                  {speech.isSpeaking ? (
                    <SoundWaveIcon active />
                  ) : (
                    <Volume2 className="h-4 w-4" aria-hidden="true" />
                  )}
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wider text-[#168C24]">
                    {labels.resultLabel}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="vision-replay-btn"
                  onClick={() =>
                    speakAndResume(scanResult.description, 'vision-replay')
                  }
                  className="btn-ac btn-ac-secondary btn-ac-sm px-3.5 text-xs"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{labels.replayBtn}</span>
                </button>

                <button
                  type="button"
                  onClick={stopAssistantSpeech}
                  disabled={!speech.isSpeaking && !speech.isLoadingAudio}
                  className="btn-ac btn-ac-surface btn-ac-sm px-3.5 text-xs"
                >
                  <Square className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{labels.stopBtn}</span>
                </button>
              </div>
            </div>

            {/* Echoes exactly what the user asked/requested to scan */}
            <div className="rounded-xl border border-[#E2E8EC] bg-[#F2F8FC] px-4 py-3">
              <p className="text-xs font-semibold text-[#777D87]">
                {labels.requestedLabel}
              </p>
              <p
                data-testid="vision-requested-echo"
                className="mt-0.5 text-sm font-semibold text-[#24262B]"
              >
                {scanResult.requestedText}
              </p>
            </div>

            {/* Safety Alerts if any obstacles/hazards detected */}
            {scanResult.safetyAlerts.length > 0 && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 space-y-1">
                {scanResult.safetyAlerts.map((alert, idx) => (
                  <p key={idx} className="flex items-center gap-2 text-xs sm:text-sm font-semibold text-amber-900">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                    <span>{alert}</span>
                  </p>
                ))}
              </div>
            )}

            {/* Main Clear Scan Description */}
            <p
              data-testid="vision-scan-description"
              className="text-base sm:text-lg leading-relaxed text-[#24262B]"
            >
              {scanResult.description}
            </p>

            {scanResult.uncertainNote && (
              <p className="text-xs text-[#777D87]">{scanResult.uncertainNote}</p>
            )}
          </>
        ) : (
          <div className="flex items-center gap-3 text-sm text-[#777D87]">
            <Volume2 className="h-5 w-5 shrink-0 text-[#24B32B]" aria-hidden="true" />
            <p>{labels.emptyHint}</p>
          </div>
        )}
      </section>
    </div>
  );
}
