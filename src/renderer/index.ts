/**
 * Renderer process Pinia plugin
 * Synchronizes local store changes with Main process and receives updates
 */

import {MutationType, type PiniaPluginContext, type StateTree} from 'pinia';
import {nextTick} from 'vue';
import type {PiniaSyncAPI, StateUpdateMessage, SyncStoreOptions} from '../types';
import {createDebugLogger, formatPatchForDebug, formatStateForDebug} from '../debug';
import {toRawState} from "../utils/toRawState";
import {applyPatch} from "../utils/applyPatch";
import {createStateChange} from "../utils/stateChange";
import {createOptimisticState} from "./optimisticState";
import type {RendererSyncOptions} from "./models";

/**
 * Generate a unique transaction ID
 */
function generateTransactionId(): string {
  return `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
}

/**
 * Create the Pinia plugin for renderer process synchronization
 */
export function createRendererSync(options: RendererSyncOptions = {}) {
  const debug = createDebugLogger('electron-pinia-sync:renderer', options.debug ?? false, options.logger);
  debug.debug('Initializing RendererSync');

  let api: PiniaSyncAPI | undefined = options.customApi;

  if (!api) {
    if (typeof window !== 'undefined' && window.piniaSync) {
      api = window.piniaSync;
    } else if (typeof globalThis !== 'undefined' && (globalThis as unknown as {
      window?: { piniaSync?: PiniaSyncAPI }
    }).window?.piniaSync) {
      api = (globalThis as unknown as { window: { piniaSync: PiniaSyncAPI } }).window.piniaSync;
    }
  }

  // Check if API is available
  if (!api) {
    debug.error('window.piniaSync is not available. Make sure the preload script is loaded correctly.');
    throw new Error('Pinia sync API not available');
  }

  debug.debug('Pinia sync API found');

  return function rendererSyncPlugin(context: PiniaPluginContext) {
    const {store} = context;
    debug.debug(`Initializing sync for store: ${store.$id}`);

    // Track if we're currently applying a remote update
    let isApplyingRemoteUpdate = false;

    // State at the last comparison. Everything that differs from it is a local change.
    let previousState: StateTree = toRawState(store.$state);

    const optimisticState = createOptimisticState(previousState);

    /**
     * Send everything that changed locally since the last comparison to Main
     */
    const sendLocalChanges = () => {
      const serializedState = toRawState(store.$state);
      const change = createStateChange(previousState, serializedState);
      previousState = serializedState;

      if (!change) {
        debug.verbose(`No changes detected for ${store.$id}, skipping sync`);
        return;
      }

      debug.verbose(`Calculated patch for ${store.$id}:`, formatPatchForDebug(change.patch));

      const transactionId = generateTransactionId();
      debug.debug(`Syncing patch to Main (transaction: ${transactionId})`);
      optimisticState.addPending(transactionId, change);

      api.patchState(store.$id, change.patch, transactionId, change.paths).catch((error: unknown) => {
        debug.error(`Failed to sync state for store "${store.$id}":`, error);
        optimisticState.keepUnconfirmed(transactionId);
      });
    };

    /**
     * Bring the store in line with Main, keeping local changes Main does not know yet
     */
    const showCurrentState = () => {
      // Pick up changes made since the last comparison, they would be overwritten otherwise
      sendLocalChanges();

      const nextState = optimisticState.current();
      const change = createStateChange(previousState, nextState);
      if (!change) return;

      isApplyingRemoteUpdate = true;
      // The store changes its values in place, so it gets its own copy
      applyPatch(store, structuredClone(change.patch));
      isApplyingRemoteUpdate = false;
      previousState = nextState;
    };

    /**
     * Pull initial state from Main process
     */
    const initializeState = async () => {
      debug.debug(`Pulling initial state for store: ${store.$id}`);
      try {
        const state = await api.pullState(store.$id);

        if (state !== null) {
          debug.verbose(`Received initial state for ${store.$id}:`, formatStateForDebug(state));
          optimisticState.confirmInitial(state);
          showCurrentState();
          debug.debug(`Successfully initialized state for store: ${store.$id}`);
        } else {
          debug.debug(`No initial state available for store: ${store.$id}`);
        }
      } catch (error) {
        debug.error(`Failed to pull initial state for store "${store.$id}":`, error);
      }
    };

    /**
     * Subscribe to local state changes and sync to Main
     */
    const subscribeToLocalChanges = () => {
      debug.debug(`Subscribing to local changes for store: ${store.$id}`);
      store.$subscribe((mutation) => {
        // Pinia does not report direct changes made in the same tick as a $patch, so look again
        if (mutation.type !== MutationType.direct) {
          void nextTick(sendLocalChanges);
        }

        if (isApplyingRemoteUpdate) {
          debug.verbose(`Skipping sync for ${store.$id} (applying remote update)`);
          return;
        }

        debug.verbose(`Local state changed for ${store.$id}`);
        sendLocalChanges();
      }, {detached: true});
    };

    /**
     * Subscribe to state updates from Main process
     */
    const subscribeToRemoteUpdates = () => {
      debug.debug(`Subscribing to remote updates for store: ${store.$id}`);
      // Store unsubscribe function for cleanup
      (store as unknown as { _piniaSync_unsubscribe: () => void })._piniaSync_unsubscribe = api.onStateUpdate((message: StateUpdateMessage) => {
        // Only process updates for this store
        if (message.storeId !== store.$id) {
          return;
        }

        debug.verbose(
          `Received remote update for ${store.$id}${message.transactionId ? ` (transaction: ${message.transactionId})` : ''}:`,
          formatStateForDebug(message.state)
        );
        optimisticState.confirm(message.state, message.transactionId);
        showCurrentState();
        debug.debug(`Successfully applied remote update to store: ${store.$id}`);
      });
    };

    // Initialize the store
    debug.debug(`Initializing store synchronization for: ${store.$id}`);
    initializeState();
    subscribeToLocalChanges();
    subscribeToRemoteUpdates();
    debug.debug(`Store ${store.$id} sync setup complete`);

    // Cleanup on store disposal
    const originalDispose = store.$dispose.bind(store);
    store.$dispose = () => {
      debug.debug(`Disposing store: ${store.$id}`);
      const unsubscribe = (store as unknown as { _piniaSync_unsubscribe?: () => void })._piniaSync_unsubscribe;
      if (unsubscribe) {
        unsubscribe();
      }
      originalDispose();
    };
  };
}

// Export types
export type {SyncStoreOptions};

// Export debug utilities for advanced users
export {createDebugLogger, formatStateForDebug, formatPatchForDebug} from '../debug.js';
export type {DebugLevel, DebugLogger} from '../debug.js';
