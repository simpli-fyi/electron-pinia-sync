import {describe, expect, it} from 'vitest';
import {applyStateChange, createStateChange} from '../utils/stateChange';

describe('createStateChange', () => {
  it('should return null if nothing changed', () => {
    expect(createStateChange({a: {b: [1]}}, {a: {b: [1]}})).toBeNull();
  });

  it('should send whole top-level values and name the places that changed', () => {
    const change = createStateChange(
      {cue: {name: 'one', volume: 1}, open: true},
      {cue: {name: 'two', volume: 1}, open: true}
    );
    expect(change).toEqual({patch: {cue: {name: 'two', volume: 1}}, paths: [['cue', 'name']]});
  });

  it('should treat an array as one value', () => {
    const change = createStateChange({cue: {assets: [{id: 1}, {id: 2}]}}, {cue: {assets: [{id: 2}]}});
    expect(change?.paths).toEqual([['cue', 'assets']]);
  });

  it('should tell numeric keys of an object from array positions', () => {
    const change = createStateChange({cues: {1: {name: 'one'}}}, {cues: {1: {name: 'two'}}});
    expect(change?.paths).toEqual([['cues', '1', 'name']]);
  });

  it('should recognize an object that becomes an array', () => {
    const change = createStateChange({list: {a: 1}}, {list: [1]});
    const state = {list: {a: 1}};
    applyStateChange(state, change!);
    expect(state).toEqual({list: [1]});
  });
});

describe('applyStateChange', () => {
  it('should leave everything alone that is not named in the paths', () => {
    const state = {data: {name: 'old', volume: 5}};
    applyStateChange(state, {patch: {data: {name: 'new', volume: 1}}, paths: [['data', 'name']]});
    expect(state).toEqual({data: {name: 'new', volume: 5}});
  });

  it('should remove what is missing in the patch', () => {
    const state = {data: {one: 1, two: 2}, top: 1};
    applyStateChange(state, {patch: {data: {two: 2}, top: undefined}, paths: [['data', 'one'], ['top']]});
    expect(state).toEqual({data: {two: 2}, top: undefined});
  });

  it.each([
    ['is gone', {}],
    ['is null', {data: null}],
    ['became an array', {data: ['x']}],
  ])('should drop a change if its parent %s', (_case, state) => {
    const before = structuredClone(state);
    applyStateChange(state, {patch: {data: {name: 'new'}}, paths: [['data', 'name']]});
    expect(state).toEqual(before);
  });

  it('should not share objects between patch and state', () => {
    const patch = {data: {list: [1]}};
    const state: {data: {list: number[]}} = {data: {list: []}};
    applyStateChange(state, {patch, paths: [['data', 'list']]});
    state.data.list.push(2);
    expect(patch).toEqual({data: {list: [1]}});
  });

  it('should ignore paths that reach for a prototype', () => {
    const state: Record<string, unknown> = {data: {}};
    const patch = JSON.parse('{"__proto__": {"polluted": true}, "data": {"__proto__": {"polluted": true}}}');
    applyStateChange(state, {
      patch,
      paths: [['__proto__', 'polluted'], ['data', '__proto__'], ['data', 'constructor', 'prototype', 'polluted'], []],
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((state.data as Record<string, unknown>).polluted).toBeUndefined();
  });
});
