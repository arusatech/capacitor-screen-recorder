import { WebPlugin } from '@capacitor/core';
import type {
  ElectronScreenRecorderBridge,
  ListSourcesOptions,
  ListSourcesResult,
  PermissionValue,
  RecordingPlatform,
  RecordingState,
  ScreenRecorderPermissionStatus,
  ScreenRecorderPlugin,
  StartRecordingOptions,
  StartRecordingResult,
  StatusResult,
  StopRecordingResult,
  SupportResult,
} from './definitions';
import { ScreenRecorderError, normalizeError, validateStartOptions } from './errors';

const PREFERRED_MIME_TYPES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=h264,opus',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4',
];

interface ActiveSession {
  recorder: MediaRecorder;
  displayStream: MediaStream;
  micStream: MediaStream | null;
  combinedStream: MediaStream;
  audioContext: AudioContext | null;
  chunks: Blob[];
  mimeType: string;
  startedAt: number;
  pausedAt: number | null;
  accumulatedPausedMs: number;
  sourceName?: string;
  maxDurationTimer: ReturnType<typeof setTimeout> | null;
  stopPromise: Promise<StopRecordingResult> | null;
  cancelled: boolean;
}

declare global {
  interface Window {
    __annadataScreenRecorderElectron?: ElectronScreenRecorderBridge;
    electronScreenRecorder?: ElectronScreenRecorderBridge;
  }
}

export class ScreenRecorderWeb extends WebPlugin implements ScreenRecorderPlugin {
  private state: RecordingState = 'idle';
  private session: ActiveSession | null = null;

  private getElectronBridge(): ElectronScreenRecorderBridge | null {
    try {
      if (typeof window === 'undefined') return null;
      return window.__annadataScreenRecorderElectron ?? window.electronScreenRecorder ?? null;
    } catch {
      return null;
    }
  }

  private detectPlatform(): RecordingPlatform {
    try {
      const bridge = this.getElectronBridge();
      if (bridge?.isElectron || bridge) {
        return 'electron';
      }
      if (typeof navigator !== 'undefined' && /electron/i.test(navigator.userAgent ?? '')) {
        return 'electron';
      }
      return 'web';
    } catch {
      return 'web';
    }
  }

  private pickMimeType(): string {
    try {
      if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
        return 'video/webm';
      }
      for (const candidate of PREFERRED_MIME_TYPES) {
        if (MediaRecorder.isTypeSupported(candidate)) {
          return candidate;
        }
      }
      return 'video/webm';
    } catch {
      return 'video/webm';
    }
  }

  private computeDurationMs(session: ActiveSession | null): number {
    try {
      if (!session) return 0;
      const now = session.pausedAt ?? Date.now();
      return Math.max(0, now - session.startedAt - session.accumulatedPausedMs);
    } catch {
      return 0;
    }
  }

  private transitionState(next: RecordingState): void {
    try {
      this.state = next;
      this.notifyListeners('stateChange', {
        state: next,
        platform: this.detectPlatform(),
        durationMs: this.computeDurationMs(this.session),
      });
    } catch (err) {
      console.warn('[ScreenRecorder] Failed to emit stateChange:', err);
    }
  }

  private emitError(err: ScreenRecorderError): void {
    try {
      this.notifyListeners('error', {
        code: err.code,
        message: err.message,
        platform: err.platform,
      });
    } catch (notifyErr) {
      console.warn('[ScreenRecorder] Failed to emit error event:', notifyErr);
    }
  }

  private stopStreamTracks(stream: MediaStream | null | undefined): void {
    try {
      if (!stream) return;
      for (const track of stream.getTracks()) {
        try {
          track.onended = null;
          track.stop();
        } catch {
          // Ignore individual track stop failures during teardown.
        }
      }
    } catch (err) {
      console.warn('[ScreenRecorder] Error stopping media tracks:', err);
    }
  }

  private cleanupSession(session: ActiveSession | null): void {
    try {
      if (!session) return;
      if (session.maxDurationTimer) {
        clearTimeout(session.maxDurationTimer);
        session.maxDurationTimer = null;
      }
      this.stopStreamTracks(session.displayStream);
      this.stopStreamTracks(session.micStream);
      if (session.audioContext) {
        try {
          void session.audioContext.close();
        } catch {
          // Ignore AudioContext close error.
        }
        session.audioContext = null;
      }
      if (this.session === session) {
        this.session = null;
      }
    } catch (err) {
      console.warn('[ScreenRecorder] Session cleanup encountered an error:', err);
    }
  }

  private buildCombinedStream(
    displayStream: MediaStream,
    micStream: MediaStream | null,
  ): { combinedStream: MediaStream; audioContext: AudioContext | null } {
    try {
      const videoTracks = displayStream.getVideoTracks();
      const displayAudioTracks = displayStream.getAudioTracks();
      const micAudioTracks = micStream ? micStream.getAudioTracks() : [];

      if (displayAudioTracks.length > 0 && micAudioTracks.length > 0 && typeof AudioContext !== 'undefined') {
        const audioContext = new AudioContext();
        const dest = audioContext.createMediaStreamDestination();
        const displaySrc = audioContext.createMediaStreamSource(new MediaStream(displayAudioTracks));
        const micSrc = audioContext.createMediaStreamSource(new MediaStream(micAudioTracks));
        displaySrc.connect(dest);
        micSrc.connect(dest);
        return {
          combinedStream: new MediaStream([...videoTracks, ...dest.stream.getAudioTracks()]),
          audioContext,
        };
      }

      const audioTracks = [...displayAudioTracks, ...micAudioTracks];
      return {
        combinedStream: new MediaStream([...videoTracks, ...audioTracks]),
        audioContext: null,
      };
    } catch (err) {
      console.warn('[ScreenRecorder] Audio mixing failed; falling back to display tracks only:', err);
      return {
        combinedStream: new MediaStream(displayStream.getTracks()),
        audioContext: null,
      };
    }
  }

  async isSupported(): Promise<SupportResult> {
    const platform = this.detectPlatform();
    try {
      const hasDisplayMedia =
        typeof navigator !== 'undefined' &&
        typeof navigator.mediaDevices?.getDisplayMedia === 'function';
      const hasMediaRecorder = typeof MediaRecorder !== 'undefined';

      if (!hasDisplayMedia || !hasMediaRecorder) {
        return {
          supported: false,
          platform,
          supportsMultiScreenSelection: false,
          supportsSystemAudio: false,
          supportsMicrophone: false,
          supportsPauseResume: false,
          reason: !hasDisplayMedia
            ? 'navigator.mediaDevices.getDisplayMedia is unavailable in this browser/WebView'
            : 'MediaRecorder API is unavailable in this browser/WebView',
        };
      }

      return {
        supported: true,
        platform,
        supportsMultiScreenSelection: true,
        supportsSystemAudio: true,
        supportsMicrophone: typeof navigator.mediaDevices?.getUserMedia === 'function',
        supportsPauseResume: typeof MediaRecorder.prototype?.pause === 'function',
      };
    } catch (err) {
      const normalized = normalizeError(err, platform, 'UNSUPPORTED');
      return {
        supported: false,
        platform,
        supportsMultiScreenSelection: false,
        supportsSystemAudio: false,
        supportsMicrophone: false,
        supportsPauseResume: false,
        reason: normalized.message,
      };
    }
  }

  async checkPermissions(): Promise<ScreenRecorderPermissionStatus> {
    const platform = this.detectPlatform();
    try {
      let microphone: PermissionValue = 'prompt';
      if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
        try {
          const micPerm = await navigator.permissions.query({
            name: 'microphone' as PermissionName,
          });
          if (micPerm.state === 'granted' || micPerm.state === 'denied') {
            microphone = micPerm.state;
          }
        } catch {
          microphone = 'prompt';
        }
      }

      // Browsers always prompt per screen-capture session via getDisplayMedia.
      return {
        screen: 'prompt',
        microphone,
      };
    } catch (err) {
      throw normalizeError(err, platform, 'PERMISSION_DENIED');
    }
  }

  async requestPermissions(options?: { mic?: boolean }): Promise<ScreenRecorderPermissionStatus> {
    const platform = this.detectPlatform();
    try {
      let microphone: PermissionValue = 'prompt';
      if (options?.mic && typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia) {
        try {
          const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          this.stopStreamTracks(tempStream);
          microphone = 'granted';
        } catch (micErr) {
          const normalizedMic = normalizeError(micErr, platform, 'PERMISSION_DENIED');
          microphone = normalizedMic.code === 'PERMISSION_DENIED' ? 'denied' : 'prompt';
        }
      }
      return {
        screen: 'prompt',
        microphone,
      };
    } catch (err) {
      throw normalizeError(err, platform, 'PERMISSION_DENIED');
    }
  }

  async listSources(options?: ListSourcesOptions): Promise<ListSourcesResult> {
    const platform = this.detectPlatform();
    try {
      const bridge = this.getElectronBridge();
      if (bridge && typeof bridge.listSources === 'function') {
        const sources = await bridge.listSources(options);
        return {
          sources: Array.isArray(sources) ? sources : [],
          usesNativePicker: false,
        };
      }
      // On standard browsers/PWAs, getDisplayMedia displays the native OS/browser monitor picker.
      return {
        sources: [],
        usesNativePicker: true,
      };
    } catch (err) {
      throw normalizeError(err, platform, 'CAPTURE_FAILED');
    }
  }

  async start(options?: StartRecordingOptions): Promise<StartRecordingResult> {
    const platform = this.detectPlatform();
    let displayStream: MediaStream | null = null;
    let micStream: MediaStream | null = null;
    let audioContext: AudioContext | null = null;
    let didEnterStarting = false;

    try {
      if (this.state !== 'idle' || this.session !== null) {
        throw new ScreenRecorderError(
          'ALREADY_RECORDING',
          `Cannot start recording while state is '${this.state}'`,
          platform,
        );
      }

      const support = await this.isSupported();
      if (!support.supported) {
        throw new ScreenRecorderError(
          'UNSUPPORTED',
          support.reason ?? 'Screen recording is not supported on this platform',
          platform,
        );
      }

      const normalized = validateStartOptions(options, platform);
      this.transitionState('starting');
      didEnterStarting = true;

      const bridge = this.getElectronBridge();
      if (normalized.sourceId && bridge && typeof bridge.selectSource === 'function') {
        await bridge.selectSource(normalized.sourceId);
      }

      const videoConstraints: MediaTrackConstraints & { displaySurface?: string } = {
        frameRate: { ideal: normalized.frameRate, max: normalized.frameRate },
        width: { ideal: normalized.preset.maxWidth, max: normalized.preset.maxWidth },
        height: { ideal: normalized.preset.maxHeight, max: normalized.preset.maxHeight },
      };

      if (normalized.surface === 'screen') {
        videoConstraints.displaySurface = 'monitor';
      } else if (normalized.surface === 'window') {
        videoConstraints.displaySurface = 'window';
      } else if (normalized.surface === 'tab') {
        videoConstraints.displaySurface = 'browser';
      }

      const displayOptions: DisplayMediaStreamOptions & { preferCurrentTab?: boolean } = {
        video: videoConstraints,
        audio: normalized.audio,
      };
      if (normalized.preferCurrentTab) {
        displayOptions.preferCurrentTab = true;
      }

      displayStream = await navigator.mediaDevices.getDisplayMedia(displayOptions);
      const primaryVideoTrack = displayStream.getVideoTracks()[0];
      if (!primaryVideoTrack) {
        throw new ScreenRecorderError(
          'CAPTURE_FAILED',
          'Display capture stream contains no video track',
          platform,
        );
      }

      if (normalized.mic && navigator.mediaDevices?.getUserMedia) {
        try {
          micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } catch (micErr) {
          throw normalizeError(micErr, platform, 'PERMISSION_DENIED');
        }
      }

      const mixed = this.buildCombinedStream(displayStream, micStream);
      audioContext = mixed.audioContext;

      const mimeType = this.pickMimeType();
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(mixed.combinedStream, {
          mimeType,
          videoBitsPerSecond: normalized.videoBitsPerSecond,
        });
      } catch {
        recorder = new MediaRecorder(mixed.combinedStream);
      }

      const resolvedMime = recorder.mimeType || mimeType || 'video/webm';
      const session: ActiveSession = {
        recorder,
        displayStream,
        micStream,
        combinedStream: mixed.combinedStream,
        audioContext,
        chunks: [],
        mimeType: resolvedMime,
        startedAt: Date.now(),
        pausedAt: null,
        accumulatedPausedMs: 0,
        sourceName: primaryVideoTrack.label || undefined,
        maxDurationTimer: null,
        stopPromise: null,
        cancelled: false,
      };

      recorder.ondataavailable = (event: BlobEvent) => {
        try {
          if (event.data && event.data.size > 0) {
            session.chunks.push(event.data);
          }
        } catch (chunkErr) {
          console.warn('[ScreenRecorder] Failed to capture chunk:', chunkErr);
        }
      };

      recorder.onerror = (event: Event) => {
        try {
          const recErr = normalizeError(
            (event as unknown as { error?: unknown }).error ?? event,
            platform,
            'ENCODING_FAILED',
          );
          this.emitError(recErr);
        } catch (handlerErr) {
          console.error('[ScreenRecorder] Error handler failed:', handlerErr);
        }
      };

      primaryVideoTrack.onended = () => {
        try {
          if (this.session === session && (this.state === 'recording' || this.state === 'paused')) {
            this.notifyListeners('trackEnded', {
              reason: 'user_stopped_sharing',
              platform,
            });
            void this.stop().catch((stopErr) => {
              this.emitError(normalizeError(stopErr, platform, 'CAPTURE_FAILED'));
            });
          }
        } catch (endedErr) {
          console.warn('[ScreenRecorder] Track ended handler failed:', endedErr);
        }
      };

      if (normalized.maxDurationSec) {
        session.maxDurationTimer = setTimeout(() => {
          try {
            if (this.session === session && (this.state === 'recording' || this.state === 'paused')) {
              this.notifyListeners('trackEnded', {
                reason: 'max_duration',
                platform,
              });
              void this.stop().catch((stopErr) => {
                this.emitError(normalizeError(stopErr, platform, 'CAPTURE_FAILED'));
              });
            }
          } catch (timerErr) {
            console.warn('[ScreenRecorder] Max duration timer failed:', timerErr);
          }
        }, normalized.maxDurationSec * 1000);
      }

      this.session = session;
      recorder.start(1000);
      this.transitionState('recording');

      return {
        state: 'recording',
        startedAt: session.startedAt,
        mimeType: session.mimeType,
        platform,
        sourceName: session.sourceName,
      };
    } catch (err) {
      this.stopStreamTracks(displayStream);
      this.stopStreamTracks(micStream);
      if (audioContext) {
        try {
          void audioContext.close();
        } catch {
          // Ignore teardown error.
        }
      }
      if (didEnterStarting) {
        this.session = null;
        this.transitionState('idle');
      }
      const normalizedErr = normalizeError(err, platform, 'CAPTURE_FAILED');
      this.emitError(normalizedErr);
      throw normalizedErr;
    }
  }

  async pause(): Promise<StatusResult> {
    const platform = this.detectPlatform();
    try {
      if (!this.session || this.state !== 'recording') {
        throw new ScreenRecorderError(
          'NOT_RECORDING',
          `Cannot pause when state is '${this.state}'`,
          platform,
        );
      }
      if (typeof this.session.recorder.pause !== 'function') {
        throw new ScreenRecorderError('UNSUPPORTED', 'Pause is not supported by MediaRecorder', platform);
      }
      this.session.recorder.pause();
      this.session.pausedAt = Date.now();
      this.transitionState('paused');
      return await this.getStatus();
    } catch (err) {
      const normalized = normalizeError(err, platform, 'CAPTURE_FAILED');
      this.emitError(normalized);
      throw normalized;
    }
  }

  async resume(): Promise<StatusResult> {
    const platform = this.detectPlatform();
    try {
      if (!this.session || this.state !== 'paused') {
        throw new ScreenRecorderError(
          'NOT_RECORDING',
          `Cannot resume when state is '${this.state}'`,
          platform,
        );
      }
      if (typeof this.session.recorder.resume !== 'function') {
        throw new ScreenRecorderError('UNSUPPORTED', 'Resume is not supported by MediaRecorder', platform);
      }
      if (this.session.pausedAt !== null) {
        this.session.accumulatedPausedMs += Math.max(0, Date.now() - this.session.pausedAt);
        this.session.pausedAt = null;
      }
      this.session.recorder.resume();
      this.transitionState('recording');
      return await this.getStatus();
    } catch (err) {
      const normalized = normalizeError(err, platform, 'CAPTURE_FAILED');
      this.emitError(normalized);
      throw normalized;
    }
  }

  async stop(): Promise<StopRecordingResult> {
    const platform = this.detectPlatform();
    try {
      const active = this.session;
      if (!active || (this.state !== 'recording' && this.state !== 'paused' && this.state !== 'stopping')) {
        throw new ScreenRecorderError(
          'NOT_RECORDING',
          `Cannot stop when state is '${this.state}'`,
          platform,
        );
      }

      if (active.stopPromise) {
        return await active.stopPromise;
      }

      this.transitionState('stopping');

      const videoTrack = active.displayStream.getVideoTracks()[0];
      const settings = videoTrack?.getSettings?.();
      const durationMs = this.computeDurationMs(active);

      active.stopPromise = new Promise<StopRecordingResult>((resolve, reject) => {
        try {
          const finalize = () => {
            try {
              const blob = new Blob(active.chunks, { type: active.mimeType });
              const webUrl = URL.createObjectURL(blob);
              this.cleanupSession(active);
              this.transitionState('idle');
              resolve({
                webUrl,
                blob,
                mimeType: active.mimeType,
                durationMs,
                sizeBytes: blob.size,
                width: typeof settings?.width === 'number' ? settings.width : undefined,
                height: typeof settings?.height === 'number' ? settings.height : undefined,
                platform,
              });
            } catch (finalErr) {
              this.cleanupSession(active);
              this.transitionState('idle');
              reject(normalizeError(finalErr, platform, 'ENCODING_FAILED'));
            }
          };

          if (active.recorder.state === 'inactive') {
            finalize();
            return;
          }

          active.recorder.onstop = () => {
            finalize();
          };
          active.recorder.stop();
        } catch (stopErr) {
          this.cleanupSession(active);
          this.transitionState('idle');
          reject(normalizeError(stopErr, platform, 'ENCODING_FAILED'));
        }
      });

      return await active.stopPromise;
    } catch (err) {
      const normalized = normalizeError(err, platform, 'ENCODING_FAILED');
      this.emitError(normalized);
      throw normalized;
    }
  }

  async cancel(): Promise<{ cancelled: boolean }> {
    const platform = this.detectPlatform();
    try {
      const active = this.session;
      if (!active) {
        this.transitionState('idle');
        return { cancelled: false };
      }

      active.cancelled = true;
      active.recorder.onstop = null;
      active.recorder.ondataavailable = null;
      try {
        if (active.recorder.state !== 'inactive') {
          active.recorder.stop();
        }
      } catch {
        // Ignore recorder stop failure on cancel.
      }
      active.chunks = [];
      this.cleanupSession(active);
      this.transitionState('idle');
      return { cancelled: true };
    } catch (err) {
      const normalized = normalizeError(err, platform, 'INTERNAL_ERROR');
      this.emitError(normalized);
      throw normalized;
    }
  }

  async getStatus(): Promise<StatusResult> {
    const platform = this.detectPlatform();
    try {
      return {
        state: this.state,
        durationMs: this.computeDurationMs(this.session),
        startedAt: this.session?.startedAt,
        platform,
      };
    } catch (err) {
      throw normalizeError(err, platform, 'INTERNAL_ERROR');
    }
  }
}
