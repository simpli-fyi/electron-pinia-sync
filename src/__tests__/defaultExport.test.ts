import {describe, expect, it} from 'vitest';
import {resolveDefaultExport} from '../utils/defaultExport';

class Example {
}

describe('resolveDefaultExport', () => {
  it('returns the class itself in the ESM build', () => {
    expect(resolveDefaultExport(Example)).toBe(Example);
  });

  it('returns the class from the module namespace in the CommonJS build', () => {
    expect(resolveDefaultExport({default: Example})).toBe(Example);
  });
});
