import type {StateTree} from 'pinia';
import type {StateChange} from '../types';
import {toRawState} from '../utils/toRawState';
import {applyStateChange} from '../utils/stateChange';

/**
 * What this window should show: the state Main confirmed, plus the own changes Main has not
 * confirmed yet, in the order they were made.
 *
 * Main sends its updates in the order it applied them. An update that arrives while own changes
 * are still on their way therefore cannot know them, and they go on top of it again.
 */
export interface OptimisticState {
  addPending: (transactionId: string, change: StateChange) => void;
  /** Take over new values from Main, optionally confirming an own change. */
  confirm: (state: Partial<StateTree>, transactionId?: string) => void;
  /** Take over the state pulled at start. Updates that arrived before it win. */
  confirmInitial: (state: StateTree) => void;
  /** Stop waiting for a change that never reached Main, but keep showing it. */
  keepUnconfirmed: (transactionId: string) => void;
  /** Read only: shared with the confirmed state. */
  current: () => StateTree;
}

export function createOptimisticState(initialState: StateTree): OptimisticState {
  let confirmed = initialState;
  let updatesSinceStart: Partial<StateTree> = {};
  let isInitialized = false;
  const pending = new Map<string, StateChange>();

  function withChanges(changes: Iterable<StateChange>): StateTree {
    const state = toRawState(confirmed);
    for (const change of changes) applyStateChange(state, change);
    return state;
  }

  return {
    addPending: (transactionId, change) => {
      pending.set(transactionId, change);
    },
    confirm: (state, transactionId) => {
      confirmed = {...confirmed, ...state};
      if (!isInitialized) updatesSinceStart = {...updatesSinceStart, ...state};
      if (transactionId !== undefined) pending.delete(transactionId);
    },
    confirmInitial: (state) => {
      confirmed = {...confirmed, ...state, ...updatesSinceStart};
      isInitialized = true;
      updatesSinceStart = {};
    },
    keepUnconfirmed: (transactionId) => {
      const change = pending.get(transactionId);
      if (!change) return;
      confirmed = withChanges([change]);
      pending.delete(transactionId);
    },
    current: () => (pending.size > 0 ? withChanges(pending.values()) : confirmed),
  };
}
