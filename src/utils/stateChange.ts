import type {StateTree} from 'pinia';
import diff from 'microdiff';
import type {StateChange, StatePath} from '../types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Cut a path where it enters an array. Array positions shift when another process inserts or
 * removes items, so an array always travels as one value.
 */
function stopAtArray(path: ReadonlyArray<string | number>): StatePath {
  const keys: string[] = [];
  for (const key of path) {
    if (typeof key === 'number') break;
    keys.push(key);
  }
  return keys;
}

/**
 * Describe what changed between two plain states.
 *
 * `patch` holds the complete value of every changed top-level key. `paths` names the places
 * inside it that really changed, so the receiver can leave everything else alone.
 *
 * @returns null if nothing changed
 */
export function createStateChange(oldState: StateTree, newState: StateTree): StateChange | null {
  const patch: Partial<StateTree> = {};
  const paths = new Map<string, StatePath>();

  for (const difference of diff(oldState, newState)) {
    const path = stopAtArray(difference.path);
    const topLevelKey = path[0];
    if (topLevelKey === undefined) continue;
    patch[topLevelKey] = newState[topLevelKey];
    paths.set(JSON.stringify(path), path);
  }

  return paths.size > 0 ? {patch, paths: [...paths.values()]} : null;
}

function findParent(state: StateTree, path: StatePath): Record<string, unknown> | null {
  let parent: unknown = state;
  for (const key of path.slice(0, -1)) {
    if (!isRecord(parent) || !Object.hasOwn(parent, key)) return null;
    parent = parent[key];
  }
  return isRecord(parent) ? parent : null;
}

/**
 * Apply the changed places of a patch to a state, in place.
 *
 * A change below something that no longer exists is dropped: whoever removed it wins, and a
 * late edit does not bring it back.
 */
export function applyStateChange(state: StateTree, {patch, paths}: StateChange): void {
  for (const path of paths) {
    const key = path.at(-1);
    const target = findParent(state, path);
    const source = findParent(patch, path);
    if (key === undefined || key === '__proto__' || !target || !source) continue;

    if (Object.hasOwn(source, key)) {
      target[key] = structuredClone(source[key]);
    } else {
      delete target[key];
    }
  }
}
