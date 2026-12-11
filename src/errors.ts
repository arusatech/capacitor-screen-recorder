import type {
  RecordingPlatform,
  RecordingQuality,
  ScreenRecorderErrorCode,
  StartRecordingOptions,
} from './definitions';

export interface QualityPreset {
  maxWidth: number;
  maxHeight: number;
  videoBitsPerSecond: number;
  frameRate: number;
}

export interface NormalizedStartOptions {
  surface: 'screen' | 'window' | 'tab' | 'app';
  sourceId?: string;
  quality: RecordingQuality;
  preset: QualityPreset;
  frameRate: number;
  videoBitsPerSecond: number;
  audio: boolean;
  mic: boolean;
  preferCurrentTab: boolean;
  fileName?: string;
  maxDurationSec?: number;
}

const QUALITY_PRESETS: Record<RecordingQuality, QualityPreset> = {
  '480p': { maxWidth: 854, maxHeight: 480, videoBitsPerSecond: 1_200_000, frameRate: 24 },
  '720p': { maxWidth: 1280, maxHeight: 720, videoBitsPerSecond: 2_500_000, frameRate: 30 },
  '1080p': { maxWidth: 1920, maxHeight: 1080, videoBitsPerSecond: 5_000_000, frameRate: 30 },
  source: { maxWidth: 3840, maxHeight: 2160, videoBitsPerSecond: 6_000_000, frameRate: 30 },
};

export class ScreenRecorderError extends Error {
  public readonly code: ScreenRecorderErrorCode;
  public readonly platform: RecordingPlatform;
  public readonly causeError?: unknown;

  constructor(
    code: ScreenRecorderErrorCode,
    message: string,
    platform: RecordingPlatform,
    causeError?: unknown,
  ) {
    super(message);
    this.name = 'ScreenRecorderError';
    this.code = code;
    this.platform = platform;
    this.causeError = causeError;
  }
}

export function getQualityPreset(quality: RecordingQuality = '720p'): QualityPreset {
  try {
    const preset = QUALITY_PRESETS[quality];
    if (!preset) {
      return QUALITY_PRESETS['720p'];
    }
    return { ...preset };
  } catch {
    return { ...QUALITY_PRESETS['720p'] };
  }
}

export function normalizeError(
  err: unknown,
  platform: RecordingPlatform,
  fallbackCode: ScreenRecorderErrorCode = 'INTERNAL_ERROR',
): ScreenRecorderError {
  try {
    if (err instanceof ScreenRecorderError) {
      return err;
    }

    const domErr = err as { name?: string; message?: string; code?: string } | null | undefined;
    const name = typeof domErr?.name === 'string' ? domErr.name : '';
    const message =
      typeof domErr?.message === 'string' && domErr.message.trim().length > 0
        ? domErr.message
        : String(err ?? 'Unknown screen recorder error');

    if (name === 'NotAllowedError' || name === 'SecurityError') {
      const cancelled = /cancel|dismiss|denied by user|aborted/i.test(message);
      return new ScreenRecorderError(
        cancelled ? 'USER_CANCELLED' : 'PERMISSION_DENIED',
        message,
        platform,
        err,
      );
    }

    if (name === 'AbortError') {
      return new ScreenRecorderError('USER_CANCELLED', message, platform, err);
    }

    if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'OverconstrainedError') {
      return new ScreenRecorderError('CAPTURE_FAILED', message, platform, err);
    }

    if (name === 'NotSupportedError') {
      return new ScreenRecorderError('UNSUPPORTED', message, platform, err);
    }

    return new ScreenRecorderError(fallbackCode, message, platform, err);
  } catch (fatal) {
    return new ScreenRecorderError(
      'INTERNAL_ERROR',
      'Failed to normalize screen recorder error',
      platform,
      fatal,
    );
  }
}

export function validateStartOptions(
  options: StartRecordingOptions | undefined,
  platform: RecordingPlatform,
): NormalizedStartOptions {
  try {
    const opts = options ?? {};
    const quality: RecordingQuality = opts.quality ?? '720p';
    if (!Object.prototype.hasOwnProperty.call(QUALITY_PRESETS, quality)) {
      throw new ScreenRecorderError(
        'INVALID_OPTIONS',
        `Unsupported quality preset: ${String(quality)}`,
        platform,
      );
    }

    const preset = getQualityPreset(quality);
    const frameRate = opts.frameRate ?? preset.frameRate;
    if (!Number.isFinite(frameRate) || frameRate < 1 || frameRate > 120) {
      throw new ScreenRecorderError(
        'INVALID_OPTIONS',
        `Invalid frameRate (${String(frameRate)}): must be between 1 and 120`,
        platform,
      );
    }

    const videoBitsPerSecond = opts.videoBitsPerSecond ?? preset.videoBitsPerSecond;
    if (!Number.isFinite(videoBitsPerSecond) || videoBitsPerSecond < 100_000) {
      throw new ScreenRecorderError(
        'INVALID_OPTIONS',
        `Invalid videoBitsPerSecond (${String(videoBitsPerSecond)}): must be >= 100000`,
        platform,
      );
    }

    if (
      opts.maxDurationSec !== undefined &&
      (!Number.isFinite(opts.maxDurationSec) || opts.maxDurationSec <= 0)
    ) {
      throw new ScreenRecorderError(
        'INVALID_OPTIONS',
        `Invalid maxDurationSec (${String(opts.maxDurationSec)}): must be > 0`,
        platform,
      );
    }

    const surface = opts.surface ?? 'screen';
    if (!['screen', 'window', 'tab', 'app'].includes(surface)) {
      throw new ScreenRecorderError(
        'INVALID_OPTIONS',
        `Invalid capture surface: ${String(surface)}`,
        platform,
      );
    }

    const sanitizedFileName =
      typeof opts.fileName === 'string' && opts.fileName.trim().length > 0
        ? opts.fileName.trim().replace(/[^a-zA-Z0-9._-]/g, '_')
        : undefined;

    return {
      surface,
      sourceId: typeof opts.sourceId === 'string' && opts.sourceId.trim() ? opts.sourceId.trim() : undefined,
      quality,
      preset,
      frameRate: Math.round(frameRate),
      videoBitsPerSecond: Math.round(videoBitsPerSecond),
      audio: opts.audio ?? true,
      mic: opts.mic ?? false,
      preferCurrentTab: opts.preferCurrentTab ?? false,
      fileName: sanitizedFileName,
      maxDurationSec: opts.maxDurationSec,
    };
  } catch (err) {
    throw normalizeError(err, platform, 'INVALID_OPTIONS');
  }
}
