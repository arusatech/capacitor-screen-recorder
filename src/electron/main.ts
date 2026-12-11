import type { CaptureSource, ListSourcesOptions } from '../definitions';

export const ELECTRON_IPC_LIST_SOURCES = 'annadata:screen-recorder:list-sources';
export const ELECTRON_IPC_SELECT_SOURCE = 'annadata:screen-recorder:select-source';

interface ElectronDesktopCapturerSource {
  id: string;
  name: string;
  display_id?: string;
  thumbnail?: { toDataURL: () => string };
}

interface ElectronDesktopCapturer {
  getSources: (opts: {
    types: Array<'screen' | 'window'>;
    thumbnailSize?: { width: number; height: number };
    fetchWindowIcons?: boolean;
  }) => Promise<ElectronDesktopCapturerSource[]>;
}

interface ElectronIpcMain {
  handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => void;
  removeHandler?: (channel: string) => void;
}

interface ElectronSession {
  setDisplayMediaRequestHandler: (
    handler: (
      request: unknown,
      callback: (streams: { video?: ElectronDesktopCapturerSource; audio?: 'loopback' }) => void,
    ) => void,
  ) => void;
}

export interface ElectronMainSetupDeps {
  ipcMain: ElectronIpcMain;
  desktopCapturer: ElectronDesktopCapturer;
  session: ElectronSession;
  enableSystemAudioLoopback?: boolean;
}

/**
 * List available monitors and windows in the Electron main process.
 */
export async function listDesktopSources(
  desktopCapturer: ElectronDesktopCapturer,
  options?: ListSourcesOptions,
): Promise<CaptureSource[]> {
  try {
    const types: Array<'screen' | 'window'> =
      options?.types && options.types.length > 0 ? options.types : ['screen', 'window'];
    const includeThumbnails = options?.includeThumbnails ?? true;

    const rawSources = await desktopCapturer.getSources({
      types,
      thumbnailSize: includeThumbnails ? { width: 320, height: 180 } : { width: 0, height: 0 },
    });

    return rawSources.map((src): CaptureSource => ({
      id: src.id,
      name: src.name,
      type: src.id.startsWith('screen:') ? 'screen' : 'window',
      displayId: src.display_id || undefined,
      thumbnailDataUrl: includeThumbnails && src.thumbnail ? src.thumbnail.toDataURL() : undefined,
    }));
  } catch (err) {
    throw new Error(
      `[ScreenRecorder/Electron] Failed to list desktop sources: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Wire Electron's IPC and session display media handler so `ScreenRecorder.listSources()`
 * and `ScreenRecorder.start({ sourceId })` work seamlessly with multi-monitor selection.
 */
export function registerScreenRecorderElectronMain(deps: ElectronMainSetupDeps): () => void {
  try {
    const { ipcMain, desktopCapturer, session, enableSystemAudioLoopback = true } = deps;
    let selectedSourceId: string | null = null;

    ipcMain.handle(ELECTRON_IPC_LIST_SOURCES, async (_event, options) => {
      try {
        return await listDesktopSources(desktopCapturer, options as ListSourcesOptions | undefined);
      } catch (err) {
        console.error('[ScreenRecorder/Electron] listSources IPC failed:', err);
        throw err;
      }
    });

    ipcMain.handle(ELECTRON_IPC_SELECT_SOURCE, async (_event, sourceId) => {
      try {
        if (typeof sourceId !== 'string' || !sourceId.trim()) {
          throw new Error('Invalid sourceId');
        }
        selectedSourceId = sourceId.trim();
        return { ok: true };
      } catch (err) {
        console.error('[ScreenRecorder/Electron] selectSource IPC failed:', err);
        throw err;
      }
    });

    session.setDisplayMediaRequestHandler(async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
        const chosen =
          (selectedSourceId ? sources.find((s) => s.id === selectedSourceId) : undefined) ??
          sources.find((s) => s.id.startsWith('screen:')) ??
          sources[0];

        selectedSourceId = null;

        if (!chosen) {
          callback({});
          return;
        }

        callback({
          video: chosen,
          ...(enableSystemAudioLoopback ? { audio: 'loopback' as const } : {}),
        });
      } catch (err) {
        console.error('[ScreenRecorder/Electron] display media request failed:', err);
        callback({});
      }
    });

    return () => {
      try {
        ipcMain.removeHandler?.(ELECTRON_IPC_LIST_SOURCES);
        ipcMain.removeHandler?.(ELECTRON_IPC_SELECT_SOURCE);
      } catch (err) {
        console.warn('[ScreenRecorder/Electron] cleanup failed:', err);
      }
    };
  } catch (err) {
    throw new Error(
      `[ScreenRecorder/Electron] Failed to register main handlers: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
