import type { PluginListenerHandle } from '@capacitor/core';

export type RecordingPlatform = 'web' | 'electron' | 'android' | 'ios';

export type RecordingState = 'idle' | 'starting' | 'recording' | 'paused' | 'stopping';

export type RecordingQuality = '480p' | '720p' | '1080p' | 'source';

export type CaptureSurface = 'screen' | 'window' | 'tab' | 'app';

export type PermissionValue = 'granted' | 'denied' | 'prompt';

export type ScreenRecorderErrorCode =
  | 'UNSUPPORTED'
  | 'PERMISSION_DENIED'
  | 'USER_CANCELLED'
  | 'ALREADY_RECORDING'
  | 'NOT_RECORDING'
  | 'INVALID_OPTIONS'
  | 'CAPTURE_FAILED'
  | 'ENCODING_FAILED'
  | 'STORAGE_FAILED'
  | 'INTERNAL_ERROR';

export interface CaptureSource {
  /** Platform-specific identifier (Electron desktopCapturer source id, etc.). */
  id: string;
  /** Human-readable display/window title. */
  name: string;
  /** Source kind: full screen or single application window. */
  type: 'screen' | 'window';
  /** Optional OS display identifier when type === 'screen'. */
  displayId?: string;
  /** Optional PNG/JPEG data URL preview for custom pickers. */
  thumbnailDataUrl?: string;
}

export interface StartRecordingOptions {
  /** Preferred capture surface hint ('screen' | 'window' | 'tab' | 'app'). */
  surface?: CaptureSurface;
  /** Specific source ID returned by listSources() (Electron). */
  sourceId?: string;
  /** Resolution preset (default: '720p'). */
  quality?: RecordingQuality;
  /** Target capture frame rate (default: 30). */
  frameRate?: number;
  /** Target video bitrate in bits/sec (overrides preset default). */
  videoBitsPerSecond?: number;
  /** Capture system / tab / app audio when supported (default: true). */
  audio?: boolean;
  /** Capture microphone audio and mix into output (default: false). */
  mic?: boolean;
  /** Web hint to prefer the current browser tab if supported (default: false). */
  preferCurrentTab?: boolean;
  /** Optional output base filename without extension (native platforms). */
  fileName?: string;
  /** Optional hard upper bound in seconds; auto-stops when reached. */
  maxDurationSec?: number;
}

export interface StartRecordingResult {
  state: RecordingState;
  startedAt: number;
  mimeType: string;
  platform: RecordingPlatform;
  sourceName?: string;
}

export interface StopRecordingResult {
  /** Native file path (Android/iOS) when written to disk. */
  filePath?: string;
  /** Object URL (Web/Electron) or Capacitor webView-converted URL. */
  webUrl?: string;
  /** Raw Blob available on Web/Electron for immediate use without extra fetch. */
  blob?: Blob;
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
  width?: number;
  height?: number;
  platform: RecordingPlatform;
}

export interface SupportResult {
  supported: boolean;
  platform: RecordingPlatform;
  /** True when the OS/browser or Electron bridge lets the user choose among multiple monitors. */
  supportsMultiScreenSelection: boolean;
  supportsSystemAudio: boolean;
  supportsMicrophone: boolean;
  supportsPauseResume: boolean;
  reason?: string;
}

export interface StatusResult {
  state: RecordingState;
  durationMs: number;
  startedAt?: number;
  platform: RecordingPlatform;
}

export interface ScreenRecorderPermissionStatus {
  screen: PermissionValue;
  microphone: PermissionValue;
}

export interface ListSourcesOptions {
  types?: Array<'screen' | 'window'>;
  includeThumbnails?: boolean;
}

export interface ListSourcesResult {
  sources: CaptureSource[];
  /** True when source selection happens natively via browser/OS picker instead of listSources(). */
  usesNativePicker: boolean;
}

export interface StateChangeEvent {
  state: RecordingState;
  platform: RecordingPlatform;
  durationMs: number;
}

export interface RecorderErrorEvent {
  code: ScreenRecorderErrorCode;
  message: string;
  platform: RecordingPlatform;
}

export interface TrackEndedEvent {
  reason: 'user_stopped_sharing' | 'max_duration' | 'stream_ended';
  platform: RecordingPlatform;
}

/**
 * Optional preload bridge exposed by Electron apps via `exposeScreenRecorderBridge()`.
 */
export interface ElectronScreenRecorderBridge {
  listSources: (options?: ListSourcesOptions) => Promise<CaptureSource[]>;
  selectSource: (sourceId: string) => Promise<{ ok: boolean }>;
  isElectron?: boolean;
}

export interface ScreenRecorderPlugin {
  isSupported(): Promise<SupportResult>;
  checkPermissions(): Promise<ScreenRecorderPermissionStatus>;
  requestPermissions(options?: { mic?: boolean }): Promise<ScreenRecorderPermissionStatus>;
  listSources(options?: ListSourcesOptions): Promise<ListSourcesResult>;
  start(options?: StartRecordingOptions): Promise<StartRecordingResult>;
  pause(): Promise<StatusResult>;
  resume(): Promise<StatusResult>;
  stop(): Promise<StopRecordingResult>;
  cancel(): Promise<{ cancelled: boolean }>;
  getStatus(): Promise<StatusResult>;
  addListener(
    eventName: 'stateChange',
    listenerFunc: (event: StateChangeEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'error',
    listenerFunc: (event: RecorderErrorEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'trackEnded',
    listenerFunc: (event: TrackEndedEvent) => void,
  ): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}
