import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenRecorderError, normalizeError, validateStartOptions } from '../errors';
import { ScreenRecorderWeb } from '../web';

class MockMediaTrack {
  public label = 'Entire Screen 1';
  public onended: (() => void) | null = null;
  public stopped = false;

  stop(): void {
    this.stopped = true;
  }

  getSettings(): { width: number; height: number } {
    return { width: 1280, height: 720 };
  }
}

class MockMediaStream {
  private readonly videoTracks: MockMediaTrack[];
  private readonly audioTracks: MockMediaTrack[];

  constructor(tracks?: MockMediaTrack[], audioTracks: MockMediaTrack[] = []) {
    this.videoTracks = tracks ?? [new MockMediaTrack()];
    this.audioTracks = audioTracks;
  }

  getVideoTracks(): MockMediaTrack[] {
    return this.videoTracks;
  }

  getAudioTracks(): MockMediaTrack[] {
    return this.audioTracks;
  }

  getTracks(): MockMediaTrack[] {
    return [...this.videoTracks, ...this.audioTracks];
  }
}

class MockMediaRecorder {
  public static isTypeSupported = vi.fn((mime: string) => mime === 'video/webm;codecs=vp9,opus');
  public state: 'inactive' | 'recording' | 'paused' = 'inactive';
  public mimeType = 'video/webm;codecs=vp9,opus';
  public ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  public onstop: (() => void) | null = null;
  public onerror: ((ev: Event) => void) | null = null;

  constructor(
    public readonly stream: MediaStream,
    public readonly options?: MediaRecorderOptions,
  ) {
    if (options?.mimeType) {
      this.mimeType = options.mimeType;
    }
  }

  start(): void {
    this.state = 'recording';
  }

  pause(): void {
    this.state = 'paused';
  }

  resume(): void {
    this.state = 'recording';
  }

  stop(): void {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['mock-video-bytes'], { type: this.mimeType }) });
    this.onstop?.();
  }
}

describe('errors & validation', () => {
  it('validates defaults and rejects invalid options', () => {
    const ok = validateStartOptions({ quality: '1080p', audio: true, mic: false }, 'web');
    expect(ok.preset.maxWidth).toBe(1920);
    expect(ok.frameRate).toBe(30);

    expect(() => validateStartOptions({ frameRate: 999 }, 'web')).toThrow(ScreenRecorderError);
    expect(() => validateStartOptions({ videoBitsPerSecond: 10 }, 'web')).toThrow(ScreenRecorderError);
    expect(() => validateStartOptions({ maxDurationSec: -5 }, 'web')).toThrow(ScreenRecorderError);
  });

  it('normalizes browser permission and cancel errors', () => {
    const cancelled = normalizeError({ name: 'NotAllowedError', message: 'Permission denied by user' }, 'web');
    expect(cancelled.code).toBe('USER_CANCELLED');

    const denied = normalizeError({ name: 'SecurityError', message: 'Policy disallowed' }, 'web');
    expect(denied.code).toBe('PERMISSION_DENIED');

    const aborted = normalizeError({ name: 'AbortError', message: 'Aborted' }, 'web');
    expect(aborted.code).toBe('USER_CANCELLED');
  });
});

describe('ScreenRecorderWeb', () => {
  const originalNavigator = globalThis.navigator;
  const originalMediaRecorder = globalThis.MediaRecorder;
  const originalMediaStream = globalThis.MediaStream;
  const originalCreateObjectURL = URL.createObjectURL;

  beforeEach(() => {
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = MockMediaRecorder;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockMediaStream;
    URL.createObjectURL = vi.fn(() => 'blob:mock-screen-recording');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0',
        mediaDevices: {
          getDisplayMedia: vi.fn(async () => new MockMediaStream()),
          getUserMedia: vi.fn(async () => new MockMediaStream([], [new MockMediaTrack()])),
        },
      },
    });
  });

  afterEach(() => {
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = originalMediaRecorder;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = originalMediaStream;
    URL.createObjectURL = originalCreateObjectURL;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    });
    if (typeof window !== 'undefined') {
      delete window.__annadataScreenRecorderElectron;
    }
    vi.restoreAllMocks();
  });

  it('reports supported capabilities on Web', async () => {
    const plugin = new ScreenRecorderWeb();
    const res = await plugin.isSupported();
    expect(res.supported).toBe(true);
    expect(res.platform).toBe('web');
    expect(res.supportsMultiScreenSelection).toBe(true);
  });

  it('runs full start -> pause -> resume -> stop lifecycle', async () => {
    const plugin = new ScreenRecorderWeb();
    const started = await plugin.start({ surface: 'screen', quality: '720p', audio: true, mic: false });
    expect(started.state).toBe('recording');
    expect(started.sourceName).toBe('Entire Screen 1');

    const paused = await plugin.pause();
    expect(paused.state).toBe('paused');

    const resumed = await plugin.resume();
    expect(resumed.state).toBe('recording');

    const stopped = await plugin.stop();
    expect(stopped.webUrl).toBe('blob:mock-screen-recording');
    expect(stopped.sizeBytes).toBeGreaterThan(0);
    expect(stopped.width).toBe(1280);
    expect(stopped.height).toBe(720);

    const status = await plugin.getStatus();
    expect(status.state).toBe('idle');
  });

  it('prevents double-start and stopping while idle', async () => {
    const plugin = new ScreenRecorderWeb();
    await expect(plugin.stop()).rejects.toMatchObject({ code: 'NOT_RECORDING' });

    await plugin.start();
    await expect(plugin.start()).rejects.toMatchObject({ code: 'ALREADY_RECORDING' });

    const cancelled = await plugin.cancel();
    expect(cancelled.cancelled).toBe(true);
    expect((await plugin.getStatus()).state).toBe('idle');
  });

  it('uses Electron bridge for multi-screen listing and source selection', async () => {
    const selectSource = vi.fn(async () => ({ ok: true }));
    const listSources = vi.fn(async () => [
      { id: 'screen:0:0', name: 'Display 1', type: 'screen' as const, displayId: '0' },
      { id: 'screen:1:0', name: 'Display 2', type: 'screen' as const, displayId: '1' },
    ]);
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __annadataScreenRecorderElectron: { isElectron: true, listSources, selectSource },
    };

    const plugin = new ScreenRecorderWeb();
    const sources = await plugin.listSources();
    expect(sources.usesNativePicker).toBe(false);
    expect(sources.sources).toHaveLength(2);

    await plugin.start({ sourceId: 'screen:1:0' });
    expect(selectSource).toHaveBeenCalledWith('screen:1:0');
    await plugin.cancel();
  });
});
