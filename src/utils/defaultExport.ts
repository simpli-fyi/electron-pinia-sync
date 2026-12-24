type Constructor = abstract new (...args: never[]) => unknown;

/**
 * Get the class behind the default import of an ESM-only package.
 *
 * In the CommonJS build the import becomes a `require()`, and the bundler's Node interop then
 * hands over the whole module namespace instead of its default export.
 */
export function resolveDefaultExport<T extends Constructor>(imported: T | {default: T}): T {
  return typeof imported === 'function' ? imported : imported.default;
}
