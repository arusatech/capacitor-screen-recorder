import type {
  CaptureSource,
  ElectronScreenRecorderBridge,
  ListSourcesOptions,
} from '../definitions';

export const ELECTRON_IPC_LIST_SOURCES = 'annadata:screen-recorder:list-sources';
export const ELECTRON_IPC_SELECT_SOURCE = 'annadata:screen-recorder:select-source';

interface ElectronContextBridge {
  exposeInMainWorld: (apiKey: string, api: unknown) => void;
}

interface ElectronIpcRenderer {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
}

/**
 * Expose a narrow, safe screen-recorder bridge to the renderer process in Electron preload.
 */
export function exposeScreenRecorderBridge(
  contextBridge: ElectronContextBridge,
  ipcRenderer: ElectronIpcRenderer,
  globalKey = '__annadataScreenRecorderElectron',
): void {
  try {
    const bridge: ElectronScreenRecorderBridge = {
      isElectron: true,
      listSources: async (options?: ListSourcesOptions): Promise<CaptureSource[]> => {
        try {
          const result = await ipcRenderer.invoke(ELECTRON_IPC_LIST_SOURCES, options);
          return Array.isArray(result) ? (result as CaptureSource[]) : [];
        } catch (err) {
          throw new Error(
            `[ScreenRecorder/Electron] listSources failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
      selectSource: async (sourceId: string): Promise<{ ok: boolean }> => {
        try {
          const result = await ipcRenderer.invoke(ELECTRON_IPC_SELECT_SOURCE, sourceId);
          return (result as { ok: boolean }) ?? { ok: true };
        } catch (err) {
          throw new Error(
            `[ScreenRecorder/Electron] selectSource failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    };

    contextBridge.exposeInMainWorld(globalKey, bridge);
  } catch (err) {
    throw new Error(
      `[ScreenRecorder/Electron] Failed to expose preload bridge: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
