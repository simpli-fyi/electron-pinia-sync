/**
 * Main process synchronization manager
 * Manages Pinia stores in the Main process and handles IPC communication
 */

import type {IpcMainInvokeEvent, WebContents} from 'electron';
import {BrowserWindow, ipcMain} from 'electron';
import {nextTick} from 'vue';
import {createPinia, MutationType, type Pinia, type StateTree, type Store as PiniaStore} from 'pinia';
import ElectronStore from 'electron-store';
import type {
  PersistOptions,
  StatePatchMessage,
  StatePullRequest,
  StatePullResponse,
  StateUpdateMessage,
} from '../types';
import {IPC_CHANNELS} from '../types';
import {createDebugLogger, type DebugLogger, formatPatchForDebug, formatStateForDebug} from '../debug';
import {toRawState} from "../utils/toRawState";
import {applyPatch} from "../utils/applyPatch";
import {resolveDefaultExport} from "../utils/defaultExport";
import {applyStateChange, createStateChange} from "../utils/stateChange";
import type {MainSyncOptions, PiniaWithStores, StoreMetadata} from "./models";

const Store = resolveDefaultExport(ElectronStore);

export class MainSync {
  private pinia: Pinia;
  private electronStore: ElectronStore<Record<string, StateTree>>;
  private storeMetadata = new Map<string, StoreMetadata>();
  private debug: DebugLogger;

  constructor(options: MainSyncOptions = {}) {
    this.debug = createDebugLogger('electron-pinia-sync:main', options.debug ?? false, options.logger);
    this.debug.debug('Initializing MainSync');

    this.pinia = options.pinia ?? createPinia();
    this.electronStore = new Store<Record<string, StateTree>>({
      name: 'pinia-sync-store',
      ...options.storeOptions,
    });

    this.debug.verbose('electron-store initialized with options:', options.storeOptions);
    this.setupIpcHandlers();
    this.debug.debug('MainSync initialized successfully');
  }

  /**
   * Get the Pinia instance managed by this sync manager
   */
  public getPinia(): Pinia {
    return this.pinia;
  }

  /**
   * Register a store with the sync manager
   */
  public registerStore(
    storeId: string,
    store: PiniaStore,
    options: { persist?: boolean | PersistOptions } = {}
  ): void {
    this.debug.debug(`Registering store: ${storeId}`);
    const persistConfig = this.normalizePersistOptions(options.persist);

    // Initialize previous state for diffing
    const previousState = toRawState(store.$state);

    this.storeMetadata.set(storeId, {
      persist: persistConfig,
      previousState,
    });

    // Load persisted state if enabled
    if (persistConfig) {
      const key = persistConfig.key ?? storeId;
      const persistedState = this.electronStore.get(key);

      if (persistedState) {
        this.debug.verbose(`Loading persisted state for ${storeId}:`, formatStateForDebug(persistedState));
        // Use applyPatch to replace top-level keys (handles deletions correctly)
        applyPatch(store, persistedState);
        this.storeMetadata.get(storeId)!.previousState = toRawState(store.$state);
      } else {
        this.debug.verbose(`No persisted state found for ${storeId}`);
      }
    }

    // Subscribe to store changes
    store.$subscribe((mutation) => {
      this.publishChanges(storeId, store);
      // Pinia does not report direct changes made in the same tick as a $patch, so look again
      if (mutation.type !== MutationType.direct) {
        void nextTick(() => this.publishChanges(storeId, store));
      }
    }, {detached: true});

    this.debug.debug(`Store ${storeId} registered successfully (persist: ${!!persistConfig})`);
  }

  /**
   * Persist and broadcast everything that changed in a store since the last call
   */
  private publishChanges(storeId: string, store: PiniaStore): void {
    const metadata = this.storeMetadata.get(storeId);
    if (!metadata) {
      this.debug.warn(`Store metadata not found for ${storeId}`);
      return;
    }

    const serializedState = toRawState(store.$state);
    const change = createStateChange(metadata.previousState, serializedState);
    if (!change) {
      this.debug.verbose(`No changes detected for ${storeId}, skipping broadcast`);
      return;
    }

    this.debug.verbose(`Store ${storeId} changed:`, formatStateForDebug(serializedState));
    metadata.previousState = serializedState;

    if (metadata.persist) {
      const key = metadata.persist.key ?? storeId;
      this.electronStore.set(key, serializedState);
      this.debug.verbose(`Persisted state for ${storeId} to key: ${key}`);
    }

    this.broadcastStateUpdate(storeId, change.patch);
  }

  /**
   * Normalize persist options to standard format
   */
  private normalizePersistOptions(
    persist?: boolean | PersistOptions
  ): PersistOptions | false {
    if (persist === true) {
      return {enabled: true};
    } else if (persist === false || persist === undefined) {
      return false;
    } else {
      return persist;
    }
  }

  /**
   * Setup IPC handlers for communication with renderers
   */
  private setupIpcHandlers(): void {
    this.debug.debug('Setting up IPC handlers');

    // Handle state pull requests
    ipcMain.handle(
      IPC_CHANNELS.STATE_PULL,
      async (_event: IpcMainInvokeEvent, request: StatePullRequest): Promise<StatePullResponse> => {
        this.debug.debug(`IPC handler called: STATE_PULL for store: ${request.storeId}`);
        const store = (this.pinia as PiniaWithStores)._s.get(request.storeId);

        if (store) {
          this.debug.verbose(`Sending state for ${request.storeId}:`, formatStateForDebug(store.$state));
        } else {
          this.debug.warn(`Store "${request.storeId}" not found in Main process`);
        }

        return {
          storeId: request.storeId,
          state: store ? toRawState(store.$state) : null,
        };
      }
    );
    this.debug.debug(`IPC handler registered: ${IPC_CHANNELS.STATE_PULL}`);

    // Handle state patches from renderers
    ipcMain.handle(
      IPC_CHANNELS.STATE_PATCH,
      async (event: IpcMainInvokeEvent, message: StatePatchMessage): Promise<void> => {
        this.debug.debug(`IPC handler called: STATE_PATCH for store: ${message.storeId}, transaction: ${message.transactionId}`);
        this.debug.verbose(`Patch data:`, formatPatchForDebug(message.patch));

        const state = this.applyRendererPatch(message);
        this.confirmPatch(event.sender, {
          storeId: message.storeId,
          state,
          transactionId: message.transactionId,
        });
      }
    );
    this.debug.debug(`IPC handler registered: ${IPC_CHANNELS.STATE_PATCH}`);

    this.debug.debug('IPC handlers setup complete');
  }

  /**
   * Apply a patch from a renderer.
   *
   * @returns the values the renderer has not received as a broadcast
   */
  private applyRendererPatch({storeId, patch, paths}: StatePatchMessage): Partial<StateTree> {
    const store = (this.pinia as PiniaWithStores)._s.get(storeId);
    if (!store) {
      // The store lives in the renderer only, so the renderer is right about its state
      this.debug.warn(`Store "${storeId}" not found in Main process`);
      return patch;
    }

    try {
      if (paths) {
        store.$patch((state: StateTree) => applyStateChange(state, {patch, paths}));
      } else {
        applyPatch(store, patch);
      }
      this.debug.debug(`Successfully applied patch to store: ${storeId}`);
    } catch (error) {
      this.debug.error(`Failed to patch store "${storeId}":`, error);
    }

    if (this.storeMetadata.has(storeId)) return {};

    // Changes of unregistered stores are not broadcast
    const state = toRawState(store.$state);
    return Object.fromEntries(Object.keys(patch).map((key) => [key, state[key]]));
  }

  /**
   * Tell a renderer that its patch is applied.
   *
   * Uses the same channel as the broadcasts: only there is it certain to arrive after
   * everything Main sent before it applied the patch.
   */
  private confirmPatch(sender: WebContents, message: StateUpdateMessage): void {
    if (sender.isDestroyed()) return;
    sender.send(IPC_CHANNELS.STATE_UPDATED, message);
  }

  /**
   * Broadcast state update to all renderer processes
   */
  private broadcastStateUpdate(storeId: string, state: StateTree): void {
    this.debug.verbose(`Broadcasting state update for store: ${storeId}`);

    const message: StateUpdateMessage = {storeId, state};

    // Send to all browser windows
    const windows = BrowserWindow.getAllWindows();
    this.debug.verbose(`Broadcasting to ${windows.length} window(s)`);

    windows.forEach((window, index) => {
      if (!window.isDestroyed()) {
        this.debug.verbose(`Sending ${IPC_CHANNELS.STATE_UPDATED} to window ${index + 1}`);
        window.webContents.send(IPC_CHANNELS.STATE_UPDATED, message);
      } else {
        this.debug.verbose(`Skipping destroyed window ${index + 1}`);
      }
    });

    this.debug.debug(`Broadcast complete for store: ${storeId}`);
  }

  /**
   * Cleanup IPC handlers
   */
  public destroy(): void {
    this.debug.debug('Destroying MainSync, cleaning up IPC handlers');
    ipcMain.removeHandler(IPC_CHANNELS.STATE_PULL);
    ipcMain.removeHandler(IPC_CHANNELS.STATE_PATCH);
    this.debug.debug('MainSync destroyed');
  }
}

/**
 * Create and initialize the Main process sync manager
 */
export function createMainSync(options?: MainSyncOptions): MainSync {
  return new MainSync(options);
}

// Export debug utilities for advanced users
export {createDebugLogger, formatStateForDebug, formatPatchForDebug} from '../debug.js';
export type {DebugLevel, DebugLogger} from '../debug.js';
