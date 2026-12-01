import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CameraOff,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Upload,
  Volume2,
} from 'lucide-react';
import {
  captureSampledFrame,
  detectPlaceholderVideoFeed,
  getNextCameraDeviceId,
  requestCameraStream,
  stopCameraStream,
  type CameraDeviceInfo,
  type CameraFacingMode,
} from '../services/cameraService';
import { recognizeSignFrames } from '../services/api';
import type {
  RecognizeSignResponse,
  SignLanguageCode,
} from '../types/communication';

type RecognitionState = 'off' | 'preview' | 'recording' | 'paused' | 'analyzing';

interface CameraSignPanelProps {
  signLanguage: SignLanguageCode;
  isFullScreen: boolean;
  recentMessages: string[];
  onToggleFullScreen: () => void;
  onRecognizedMessage: (result: RecognizeSignResponse) => void;
  onSpeakText: (text: string) => void;
}

const SAMPLE_INTERVAL_MS = 300;
const MAX_BUFFER_FRAMES = 5;

export default function CameraSignPanel({
  signLanguage,
  isFullScreen,
  recentMessages,
  onToggleFullScreen,
  onRecognizedMessage,
  onSpeakText,
}: CameraSignPanelProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const captureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sampleTimerRef = useRef<number | null>(null);
  const framesBufferRef = useRef<string[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const autoFallbackTriedRef = useRef(false);

  const [cameraState, setCameraState] = useState<RecognitionState>('off');
  const [facingMode, setFacingMode] = useState<CameraFacingMode>('user');
  const [canSwitchCamera, setCanSwitchCamera] = useState(false);
  const [devices, setDevices] = useState<CameraDeviceInfo[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState('');
  const [activeCameraLabel, setActiveCameraLabel] = useState('');
  const [isVirtualCamera, setIsVirtualCamera] = useState(false);
  const [sampledCount, setSampledCount] = useState(0);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<RecognizeSignResponse | null>(null);

  const clearSamplingLoop = useCallback(() => {
    if (sampleTimerRef.current !== null) {
      window.clearInterval(sampleTimerRef.current);
      sampleTimerRef.current = null;
    }
  }, []);

  const stopAllCamera = useCallback(() => {
    clearSamplingLoop();
    abortRef.current?.abort();
    abortRef.current = null;
    stopCameraStream(streamRef.current);
    streamRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    framesBufferRef.current = [];
    setSampledCount(0);
    setActiveCameraLabel('');
    setIsVirtualCamera(false);
    setCameraState('off');
  }, [clearSamplingLoop]);

  useEffect(() => {
    return () => {
      stopAllCamera();
    };
  }, [stopAllCamera]);

  useEffect(() => {
    if (!isFullScreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onToggleFullScreen();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFullScreen, onToggleFullScreen]);

  const attachStream = useCallback(async (stream: MediaStream) => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    try {
      await video.play();
    } catch {
      // Autoplay settles once user interacts
    }
  }, []);

  useEffect(() => {
    if (cameraState !== 'off' && streamRef.current && videoRef.current) {
      if (videoRef.current.srcObject !== streamRef.current) {
        void attachStream(streamRef.current);
      }
    }
  }, [attachStream, cameraState, isFullScreen, activeDeviceId]);

  const activateCamera = useCallback(
    async (
      requestedMode: CameraFacingMode = facingMode,
      autoStartRecording = false,
      preferredDeviceId?: string
    ) => {
      setCameraError(null);
      try {
        if (
          streamRef.current &&
          !preferredDeviceId &&
          requestedMode === facingMode &&
          streamRef.current.getVideoTracks().some((t) => t.readyState === 'live')
        ) {
          await attachStream(streamRef.current);
          setCameraState(autoStartRecording ? 'recording' : 'preview');
          return;
        }
        stopCameraStream(streamRef.current);
        const res = await requestCameraStream(requestedMode, preferredDeviceId);
        streamRef.current = res.stream;
        setFacingMode(res.facingMode);
        setDevices(res.devices);
        setActiveDeviceId(res.activeDeviceId);
        setActiveCameraLabel(res.activeLabel);
        setIsVirtualCamera(res.isVirtualCamera);
        setCanSwitchCamera(res.canSwitchCamera);
        await attachStream(res.stream);
        setCameraState(autoStartRecording ? 'recording' : 'preview');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to start camera.';
        setCameraError(msg);
        setCameraState('off');
      }
    },
    [attachStream, facingMode]
  );

  const analyzeBufferedFrames = useCallback(
    async (frames: string[]) => {
      if (frames.length === 0) return;
      clearSamplingLoop();
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setCameraState('analyzing');
      setCameraError(null);

      try {
        const result = await recognizeSignFrames(
          frames,
          signLanguage,
          recentMessages,
          controller.signal
        );
        setLastResult(result);
        onRecognizedMessage(result);
        setCameraState(streamRef.current ? 'preview' : 'off');
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        const msg = err instanceof Error ? err.message : 'Sign analysis failed.';
        setCameraError(msg);
        setCameraState(streamRef.current ? 'preview' : 'off');
      } finally {
        framesBufferRef.current = [];
        setSampledCount(0);
      }
    },
    [clearSamplingLoop, onRecognizedMessage, recentMessages, signLanguage]
  );

  const startRecognition = useCallback(async () => {
    setLastResult(null);
    setCameraError(null);
    if (!streamRef.current) {
      await activateCamera(facingMode, true, activeDeviceId || undefined);
    } else {
      setCameraState('recording');
    }
  }, [activateCamera, activeDeviceId, facingMode]);

  useEffect(() => {
    if (cameraState === 'off') {
      autoFallbackTriedRef.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      const video = videoRef.current;
      if (!video || !detectPlaceholderVideoFeed(video)) return;
      setIsVirtualCamera(true);
      if (!autoFallbackTriedRef.current && devices.length > 1) {
        const nextReal =
          devices.find((d) => d.deviceId !== activeDeviceId && !d.isVirtual) ??
          devices.find((d) => d.deviceId !== activeDeviceId);
        if (nextReal) {
          autoFallbackTriedRef.current = true;
          void activateCamera(facingMode, cameraState === 'recording', nextReal.deviceId);
        }
      }
    }, 650);
    return () => window.clearTimeout(timer);
  }, [activateCamera, activeDeviceId, cameraState, devices, facingMode]);

  useEffect(() => {
    if (cameraState !== 'recording') {
      clearSamplingLoop();
      return;
    }

    framesBufferRef.current = [];
    setSampledCount(0);

    const captureTick = () => {
      const video = videoRef.current;
      if (!video) return;
      if (!captureCanvasRef.current) {
        captureCanvasRef.current = document.createElement('canvas');
      }
      const captured = captureSampledFrame(video, captureCanvasRef.current);
      if (!captured) return;

      framesBufferRef.current.push(captured.dataUrl);
      setSampledCount(framesBufferRef.current.length);

      if (framesBufferRef.current.length >= MAX_BUFFER_FRAMES) {
        const snapshot = [...framesBufferRef.current];
        void analyzeBufferedFrames(snapshot);
      }
    };

    captureTick();
    sampleTimerRef.current = window.setInterval(captureTick, SAMPLE_INTERVAL_MS);

    return () => {
      clearSamplingLoop();
    };
  }, [analyzeBufferedFrames, cameraState, clearSamplingLoop]);

  const handlePauseRecognition = () => {
    clearSamplingLoop();
    setCameraState('paused');
  };

  const handleResumeRecognition = () => {
    setCameraState('recording');
  };

  const handleStopAndInterpret = () => {
    clearSamplingLoop();
    if (framesBufferRef.current.length > 0) {
      const snapshot = [...framesBufferRef.current];
      void analyzeBufferedFrames(snapshot);
    } else {
      setCameraState(streamRef.current ? 'preview' : 'off');
    }
  };

  const handleSwitchCamera = async () => {
    const wasRecording = cameraState === 'recording';
    clearSamplingLoop();
    const nextDeviceId = getNextCameraDeviceId(devices, activeDeviceId);
    if (nextDeviceId) {
      await activateCamera(facingMode, wasRecording, nextDeviceId);
      return;
    }
    const nextMode: CameraFacingMode = facingMode === 'user' ? 'environment' : 'user';
    await activateCamera(nextMode, wasRecording);
  };

  const handleSelectCameraDevice = async (deviceId: string) => {
    if (!deviceId || deviceId === activeDeviceId) return;
    const wasRecording = cameraState === 'recording';
    clearSamplingLoop();
    await activateCamera(facingMode, wasRecording, deviceId);
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []).slice(0, 6);
    if (files.length === 0) return;
    setCameraError(null);
    setLastResult(null);

    const dataUrls: string[] = [];
    for (const file of files) {
      if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
        setCameraError('Please select JPEG, PNG, or WebP sign photos.');
        return;
      }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Could not read selected image.'));
        reader.readAsDataURL(file);
      });
      dataUrls.push(dataUrl);
    }
    e.target.value = '';
    await analyzeBufferedFrames(dataUrls);
  };

  const isCameraActive = cameraState !== 'off';

  return (
    <section
      aria-label="Person B to Person A Live Camera Sign Recognition"
      className={
        isFullScreen
          ? 'fixed inset-0 z-50 flex flex-col bg-[#292B31]'
          : 'flex flex-col gap-4'
      }
    >
      {/* Live Dark Charcoal Camera Viewfinder */}
      <div
        className={
          isFullScreen
            ? 'relative flex-1 w-full overflow-hidden bg-[#292B31]'
            : 'relative h-[430px] sm:h-[490px] lg:h-[520px] w-full overflow-hidden rounded-2xl border border-[#E2E8EC] bg-[#292B31] shadow-sm'
        }
        data-testid="camera-sign-stage"
        data-camera-state={cameraState}
      >
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          className={`h-full w-full object-cover ${
            facingMode === 'user' && !isVirtualCamera ? '-scale-x-100' : ''
          } ${isCameraActive ? 'opacity-100' : 'opacity-0'}`}
        />

        {isCameraActive && (
          <div className="pointer-events-none absolute inset-6 sm:inset-10 rounded-2xl ring-1 ring-white/15" />
        )}

        {/* Camera Off Landing State */}
        {!isCameraActive && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center text-white">
            <button
              type="button"
              onClick={() => void activateCamera('user', false)}
              aria-label="Activate camera for sign language"
              className="btn-ac btn-ac-primary h-28 w-28 flex-col rounded-2xl"
            >
              <Camera className="h-12 w-12" strokeWidth={1.8} />
            </button>
            <h2 className="mt-5 font-display text-2xl font-bold text-white">
              Turn On Camera
            </h2>
            <p className="mt-1.5 max-w-sm text-sm text-white/75">
              Sign clearly in front of the lens ({signLanguage}). Translated speech plays aloud automatically.
            </p>

            <div className="mt-6">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                onChange={handleFileUpload}
                className="sr-only"
                id="sign-frame-upload"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="btn-ac btn-ac-dark-outline btn-ac-sm px-4 text-sm whitespace-nowrap"
              >
                <Upload className="h-4 w-4 text-[#24B32B]" />
                <span>Analyze Sign Photos</span>
              </button>
            </div>
          </div>
        )}

        {/* Top-Left Status Indicator */}
        <div className="absolute top-4 left-4 right-32 flex flex-wrap items-center gap-2">
          {cameraState === 'recording' && (
            <div className="inline-flex items-center gap-2.5 rounded-xl bg-[#24B32B] px-4 py-2 text-sm font-semibold text-white">
              <span className="h-2.5 w-2.5 rounded-full bg-white animate-pulse" aria-hidden="true" />
              <span>Capturing Signs · {sampledCount}/{MAX_BUFFER_FRAMES}</span>
            </div>
          )}
          {cameraState === 'paused' && (
            <div className="inline-flex items-center gap-2 rounded-xl bg-[#383B43] px-4 py-2 text-sm font-semibold text-white">
              <Pause className="h-4 w-4 text-[#24B32B]" />
              <span>Paused</span>
            </div>
          )}
          {cameraState === 'analyzing' && (
            <div className="inline-flex items-center gap-2.5 rounded-xl bg-[#292B31]/92 border border-white/10 px-4 py-2 text-sm font-semibold text-white">
              <span className="h-4 w-4 rounded-full border-2 border-[#24B32B] border-t-transparent animate-spin" />
              <span>Interpreting {signLanguage}...</span>
            </div>
          )}
          {cameraState === 'preview' && (
            <div className="inline-flex items-center gap-2 rounded-xl bg-[#292B31]/90 border border-white/10 px-3.5 py-2 text-xs sm:text-sm font-medium text-white max-w-full">
              <Camera className="h-4 w-4 shrink-0 text-[#24B32B]" />
              <span className="truncate">
                {activeCameraLabel ? `${activeCameraLabel} · ${signLanguage}` : `Camera Ready · ${signLanguage}`}
              </span>
            </div>
          )}
        </div>

        {/* Top-Right Camera Utility Controls */}
        <div className="absolute top-4 right-4 flex items-center gap-2">
          {isCameraActive && canSwitchCamera && (
            <button
              type="button"
              onClick={() => void handleSwitchCamera()}
              aria-label="Switch camera device"
              title="Switch to another camera"
              className="btn-ac btn-ac-dark-outline btn-ac-sm h-11 px-3.5 text-xs font-semibold whitespace-nowrap"
            >
              <RefreshCw className="h-4 w-4 text-[#24B32B]" />
              <span>Switch</span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleFullScreen}
            aria-label={isFullScreen ? 'Exit full-screen camera' : 'Open full-screen camera'}
            className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#383B43] text-white hover:bg-[#4A4E59] transition-colors cursor-pointer"
          >
            {isFullScreen ? <Minimize2 className="h-5 w-5" /> : <Maximize2 className="h-5 w-5" />}
          </button>
        </div>

        {/* In-Viewport Virtual Camera Banner */}
        {isCameraActive && isVirtualCamera && (
          <div className="absolute top-18 left-4 right-4 z-10 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#292B31]/95 border border-amber-400/40 px-3.5 py-2.5 text-xs text-white shadow-lg">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
              <span className="truncate sm:whitespace-normal">
                <strong className="text-amber-300">Virtual / Phone Link camera active</strong>
                {devices.length > 1
                  ? ' — tap Switch Camera to use your built-in webcam.'
                  : ' — disconnect Phone Link or allow your built-in webcam in browser site settings.'}
              </span>
            </div>
            {devices.length > 1 && (
              <button
                type="button"
                onClick={() => void handleSwitchCamera()}
                className="btn-ac btn-ac-primary btn-ac-sm px-3 text-xs whitespace-nowrap"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Switch Camera</span>
              </button>
            )}
          </div>
        )}

        {/* Analyzing Visual Progress Ring Overlay */}
        {cameraState === 'analyzing' && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#292B31]/70">
            <div className="flex flex-col items-center rounded-2xl bg-[#292B31] border border-white/10 px-8 py-6 text-white shadow-xl">
              <div className="h-14 w-14 rounded-full border-4 border-[#24B32B] border-t-transparent animate-spin" />
              <p className="mt-4 font-display text-lg font-bold">Reading Gesture Sequence</p>
            </div>
          </div>
        )}

        {/* Bottom Visual-First Recognition Control Bar */}
        {isCameraActive && (
          <div className="absolute bottom-4 left-4 right-4">
            <div className="mx-auto flex max-w-xl flex-wrap items-center justify-center gap-3 rounded-2xl bg-[#292B31]/95 border border-white/10 p-3 shadow-lg">
              {cameraState === 'preview' && (
                <button
                  type="button"
                  onClick={startRecognition}
                  aria-label="Start sign recognition"
                  className="btn-ac btn-ac-primary h-14 min-w-[190px] px-6 text-base whitespace-nowrap"
                >
                  <Play className="h-5 w-5 fill-current" />
                  <span>Start Signing</span>
                </button>
              )}

              {cameraState === 'recording' && (
                <>
                  <button
                    type="button"
                    onClick={handleStopAndInterpret}
                    aria-label="Stop signing and translate now"
                    className="btn-ac btn-ac-primary h-14 min-w-[175px] px-5 text-base whitespace-nowrap"
                  >
                    <Square className="h-5 w-5 fill-current" />
                    <span>Translate Now</span>
                  </button>
                  <button
                    type="button"
                    onClick={handlePauseRecognition}
                    aria-label="Pause sign recognition"
                    className="btn-ac btn-ac-dark-outline h-14 w-14 p-0"
                  >
                    <Pause className="h-6 w-6" />
                  </button>
                </>
              )}

              {cameraState === 'paused' && (
                <>
                  <button
                    type="button"
                    onClick={handleResumeRecognition}
                    aria-label="Resume sign recognition"
                    className="btn-ac btn-ac-primary h-14 min-w-[155px] px-5 text-base whitespace-nowrap"
                  >
                    <Play className="h-5 w-5 fill-current" />
                    <span>Resume</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleStopAndInterpret}
                    aria-label="Finish and translate"
                    className="btn-ac btn-ac-dark-outline h-14 px-5 text-base whitespace-nowrap"
                  >
                    <Square className="h-4 w-4 fill-current" />
                    <span>Finish</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={stopAllCamera}
                aria-label="Turn off camera"
                className="btn-ac btn-ac-dark-outline h-14 w-14 p-0"
              >
                <CameraOff className="h-5 w-5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* White Card: Camera Device Picker + Recognition Results */}
      {!isFullScreen && (
        <div className="ac-card p-5 space-y-3">
          {isCameraActive && devices.length > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E2E8EC] bg-[#F2F8FC] px-3.5 py-2.5">
              <label
                htmlFor="sign-camera-device-select"
                className="text-xs font-semibold text-[#24262B] whitespace-nowrap"
              >
                Camera Source ({devices.length}):
              </label>
              <div className="flex flex-1 min-w-[200px] items-center gap-2">
                <select
                  id="sign-camera-device-select"
                  value={activeDeviceId}
                  onChange={(e) => void handleSelectCameraDevice(e.target.value)}
                  className="h-10 flex-1 rounded-lg border border-[#E2E8EC] bg-white px-3 text-xs font-medium text-[#24262B] focus:border-[#24B32B] focus:outline-none"
                >
                  {devices.map((dev) => (
                    <option key={dev.deviceId} value={dev.deviceId}>
                      {dev.label}
                      {dev.isVirtual ? ' (Virtual)' : ''}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => void handleSwitchCamera()}
                  className="btn-ac btn-ac-surface btn-ac-sm px-3 text-xs whitespace-nowrap"
                >
                  <RefreshCw className="h-3.5 w-3.5 text-[#168C24]" />
                  <span>Switch</span>
                </button>
              </div>
            </div>
          )}

          {isCameraActive && isVirtualCamera && (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs leading-relaxed text-amber-900"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
              <span>
                <strong>Virtual camera active ({activeCameraLabel}):</strong>{' '}
                Select your built-in webcam in <strong>Camera Source</strong> above or upload sign photos.
              </span>
            </div>
          )}

          {cameraError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 p-3.5"
            >
              <p className="text-sm font-medium text-red-800">{cameraError}</p>
              <button
                type="button"
                onClick={() => void activateCamera('user', false)}
                className="btn-ac btn-ac-surface btn-ac-sm px-4 text-sm whitespace-nowrap"
              >
                <RotateCcw className="h-4 w-4 text-[#168C24]" />
                <span>Try Again</span>
              </button>
            </div>
          ) : lastResult && !lastResult.recognized ? (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#E2E8EC] bg-[#F2F8FC] p-4"
            >
              <div className="flex items-start gap-3">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[#E8F6E8] text-[#168C24]">
                  <RotateCcw className="h-6 w-6" />
                </div>
                <div>
                  <p className="font-display text-base font-bold text-[#24262B]">
                    Gesture Not Clear — Please Sign Again
                  </p>
                  <p className="mt-0.5 text-sm text-[#777D87]">{lastResult.retryReason}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={startRecognition}
                className="btn-ac btn-ac-primary btn-ac-sm px-5 text-sm whitespace-nowrap"
              >
                <RotateCcw className="h-4 w-4" />
                <span>Repeat Sign</span>
              </button>
            </div>
          ) : lastResult && lastResult.recognized ? (
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-xs text-[#168C24] font-semibold">
                  <span>Recognized ({signLanguage})</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {Math.round(lastResult.confidence * 100)}% confidence
                  </span>
                </div>
                <p className="mt-1 font-display text-xl font-bold text-[#24262B]">
                  “{lastResult.message}”
                </p>
                {lastResult.glosses.length > 0 && (
                  <p className="mt-1 font-mono text-xs text-[#777D87]">
                    {lastResult.glosses.join(' · ')}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => onSpeakText(lastResult.message)}
                aria-label="Speak translated message aloud again"
                className="btn-ac btn-ac-primary btn-ac-sm px-4 text-sm whitespace-nowrap"
              >
                <Volume2 className="h-5 w-5" />
                <span>Speak Aloud</span>
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-4 text-sm text-[#777D87]">
              <span>
                Start the camera and tap <strong className="text-[#24262B]">Start Signing</strong>. Up to 5 frames are analyzed together for hand and facial interpretation.
              </span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
