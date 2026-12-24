/**
 * Runs the real MainSync against real renderer plugins over a slow IPC channel.
 *
 * Every message waits in a queue until the test delivers it, so the tests decide how far
 * a change travels before the next one happens. Messages between two processes keep their order.
 */

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createApp, nextTick, watch} from 'vue';
import {createPinia, defineStore} from 'pinia';
import {createMainSync, type MainSync} from '../main';
import {createRendererSync} from '../renderer';
import {IPC_CHANNELS, type PiniaSyncAPI, type StateUpdateMessage} from '../types';

type IpcHandler = (event: {sender: unknown}, message: unknown) => Promise<unknown>;

const electron = vi.hoisted(() => ({
  handlers: new Map<string, unknown>(),
  windows: [] as unknown[],
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: unknown) => electron.handlers.set(channel, handler),
    removeHandler: (channel: string) => electron.handlers.delete(channel),
  },
  BrowserWindow: {getAllWindows: () => electron.windows},
}));

vi.mock('electron-store', () => ({
  default: class {
    get() { return undefined; }
    set() { /* not needed here */ }
  },
}));

interface Cue {
  notes: string;
  assets: string[];
}

interface Project {
  name: string;
  cues: Record<string, Cue>;
  assets: Record<string, string>;
}

const useProjectStore = defineStore('project', {
  state: () => ({
    data: {
      name: 'Hamlet',
      cues: {one: {notes: '', assets: []}, two: {notes: '', assets: []}},
      assets: {},
    } as Project | null,
    isDirty: false,
    revision: 0,
  }),
});

function invokeMain(channel: string, sender: unknown, message: unknown): Promise<unknown> {
  return (electron.handlers.get(channel) as IpcHandler)({sender}, structuredClone(message));
}

/** One window with its own Pinia and a queue for each direction. */
function openWindow() {
  const toMain: Array<() => Promise<unknown>> = [];
  const toWindow: StateUpdateMessage[] = [];
  const listeners = new Set<(message: StateUpdateMessage) => void>();

  const webContents = {
    isDestroyed: () => false,
    send: (_channel: string, message: StateUpdateMessage) => toWindow.push(structuredClone(message)),
  };
  electron.windows.push({isDestroyed: () => false, webContents});

  const customApi: PiniaSyncAPI = {
    pullState: async (storeId) => {
      const response = await invokeMain(IPC_CHANNELS.STATE_PULL, webContents, {storeId});
      return structuredClone((response as {state: Record<string, unknown> | null}).state);
    },
    patchState: (storeId, patch, transactionId, paths) => new Promise((resolve, reject) => {
      const message = structuredClone({storeId, patch, transactionId, paths});
      toMain.push(() => invokeMain(IPC_CHANNELS.STATE_PATCH, webContents, message)
        .then(() => resolve(), reject));
    }),
    onStateUpdate: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };

  const pinia = createPinia();
  createApp({template: '<div/>'}).use(pinia);
  pinia.use(createRendererSync({customApi}));

  return {
    pinia,
    toMain,
    toWindow,
    async deliverToMain(count = toMain.length) {
      for (const deliver of toMain.splice(0, count)) await deliver();
    },
    async deliverToWindow(count = toWindow.length) {
      for (const message of toWindow.splice(0, count)) {
        listeners.forEach((listener) => listener(message));
        await nextTick();
      }
    },
  };
}

type TestWindow = ReturnType<typeof openWindow>;

async function settle(...windows: TestWindow[]): Promise<void> {
  await nextTick();
  while (windows.some((window) => window.toMain.length + window.toWindow.length > 0)) {
    for (const window of windows) {
      await window.deliverToMain();
      await window.deliverToWindow();
    }
    await nextTick();
  }
}

describe('Synchronization under load', () => {
  let mainSync: MainSync;
  let mainStore: ReturnType<typeof useProjectStore>;

  async function openProject() {
    const window = openWindow();
    const store = useProjectStore(window.pinia);
    await vi.waitFor(() => expect(store.revision).toBe(mainStore.revision));
    return {window, store};
  }

  beforeEach(() => {
    electron.handlers.clear();
    electron.windows.length = 0;
    mainSync = createMainSync();
    mainStore = useProjectStore(mainSync.getPinia());
    mainStore.revision = 1;
    mainSync.registerStore('project', mainStore);
  });

  afterEach(() => {
    mainSync.destroy();
  });

  describe('own changes coming back', () => {
    it('should keep every letter when an echo arrives while typing', async () => {
      const {window, store} = await openProject();

      for (const letter of 'Licht') {
        store.data!.cues.one!.notes += letter;
        await nextTick();
        await window.deliverToMain(1);
        store.data!.cues.one!.notes += '.';
        await nextTick();
        await window.deliverToWindow(1);
      }
      await settle(window);

      expect(store.data!.cues.one!.notes).toBe('L.i.c.h.t.');
      expect(mainStore.data!.cues.one!.notes).toBe('L.i.c.h.t.');
    });

    it('should keep local objects in place when an echo brings nothing new', async () => {
      const {window, store} = await openProject();
      const cue = store.data!.cues.one!;

      cue.notes = 'Blackout';
      await settle(window);
      cue.assets.push('thunder.mp3');
      await settle(window);

      expect(mainStore.data!.cues.one).toEqual({notes: 'Blackout', assets: ['thunder.mp3']});
    });

    it('should keep a second assignment made before the first one came back', async () => {
      const {window, store} = await openProject();

      store.data!.cues.one!.assets.push('thunder.mp3');
      await nextTick();
      await window.deliverToMain();
      store.data!.cues.one!.assets.push('rain.mp3');
      await nextTick();
      await window.deliverToWindow();
      await settle(window);

      expect(store.data!.cues.one!.assets).toEqual(['thunder.mp3', 'rain.mp3']);
      expect(mainStore.data!.cues.one!.assets).toEqual(['thunder.mp3', 'rain.mp3']);
    });
  });

  describe('changes from several processes', () => {
    it('should keep an asset the main process adds while the user types', async () => {
      const {window, store} = await openProject();

      store.data!.cues.one!.notes = 'Vorhang';
      await nextTick();
      mainStore.data!.assets.rain = 'rain.mp3';
      await nextTick();
      await settle(window);

      expect(mainStore.data!.assets).toEqual({rain: 'rain.mp3'});
      expect(mainStore.data!.cues.one!.notes).toBe('Vorhang');
      expect(store.data).toEqual(mainStore.data);
    });

    it('should keep edits two windows make to different cues', async () => {
      const first = await openProject();
      const second = await openProject();

      first.store.data!.cues.one!.notes = 'links';
      second.store.data!.cues.two!.notes = 'rechts';
      await settle(first.window, second.window);

      expect(mainStore.data!.cues.one!.notes).toBe('links');
      expect(mainStore.data!.cues.two!.notes).toBe('rechts');
      expect(first.store.data).toEqual(mainStore.data);
      expect(second.store.data).toEqual(mainStore.data);
    });

    it('should end with the same value everywhere when two windows edit the same field', async () => {
      const first = await openProject();
      const second = await openProject();

      first.store.data!.name = 'Faust';
      second.store.data!.name = 'Woyzeck';
      await nextTick();
      await second.window.deliverToMain();
      await settle(first.window, second.window);

      expect(mainStore.data!.name).toBe('Faust');
      expect(first.store.data!.name).toBe('Faust');
      expect(second.store.data!.name).toBe('Faust');
    });

    it('should not bring back a cue the main process removed', async () => {
      const {window, store} = await openProject();

      store.data!.cues.one!.notes = 'too late';
      await nextTick();
      delete mainStore.data!.cues.one;
      await settle(window);

      expect(Object.keys(mainStore.data!.cues)).toEqual(['two']);
      expect(store.data).toEqual(mainStore.data);
    });

    it('should not reopen a project the main process closed', async () => {
      const {window, store} = await openProject();

      store.data!.cues.one!.notes = 'too late';
      await nextTick();
      mainStore.data = null;
      await settle(window);

      expect(mainStore.data).toBeNull();
      expect(store.data).toBeNull();
    });

    it('should show what the main process makes of a change', async () => {
      const {window, store} = await openProject();
      mainStore.$subscribe(() => {
        if (mainStore.data && mainStore.data.name !== mainStore.data.name.trim()) {
          mainStore.data.name = mainStore.data.name.trim();
        }
      }, {flush: 'sync'});

      store.data!.name = ' Faust ';
      await settle(window);

      expect(mainStore.data!.name).toBe('Faust');
      expect(store.data!.name).toBe('Faust');
    });

    it('should sync the removal of a nested entry', async () => {
      const {window, store} = await openProject();

      delete store.data!.cues.two;
      await settle(window);

      expect(Object.keys(mainStore.data!.cues)).toEqual(['one']);
      expect(store.data).toEqual(mainStore.data);
    });
  });

  describe('changes right after another change', () => {
    it('should send a direct change that follows a patch in the same tick', async () => {
      const {window, store} = await openProject();

      store.$patch({isDirty: true});
      store.data!.name = 'Faust';
      await settle(window);

      expect(mainStore.isDirty).toBe(true);
      expect(mainStore.data!.name).toBe('Faust');
    });

    it('should broadcast a direct change in main that follows a patch in the same tick', async () => {
      const {window, store} = await openProject();

      mainStore.$patch({isDirty: true});
      mainStore.data!.name = 'Faust';
      await settle(window);

      expect(store.isDirty).toBe(true);
      expect(store.data!.name).toBe('Faust');
    });

    it('should send a change that a watcher makes in response to a remote update', async () => {
      const {window, store} = await openProject();
      watch(() => store.isDirty, (isDirty) => {
        if (isDirty) store.data!.name = 'Faust';
      });

      mainStore.isDirty = true;
      await settle(window);

      expect(mainStore.data!.name).toBe('Faust');
    });
  });

  describe('changes while a window is loading', () => {
    it('should keep a change made before the initial state arrived', async () => {
      mainStore.data!.assets.rain = 'rain.mp3';
      const window = openWindow();
      const store = useProjectStore(window.pinia);
      store.data!.name = 'Faust';

      await vi.waitFor(() => expect(store.revision).toBe(1));
      await settle(window);

      expect(mainStore.data!.name).toBe('Faust');
      expect(mainStore.data!.assets).toEqual({rain: 'rain.mp3'});
      expect(store.data).toEqual(mainStore.data);
    });
  });

  describe('changes that do not reach the main process', () => {
    it('should keep showing them when the next update arrives', async () => {
      const {window, store} = await openProject();

      electron.handlers.set(IPC_CHANNELS.STATE_PATCH, () => Promise.reject(new Error('gone')));
      store.data!.name = 'Faust';
      await settle(window);
      mainStore.isDirty = true;
      await settle(window);

      expect(store.data!.name).toBe('Faust');
      expect(store.isDirty).toBe(true);
    });
  });

  describe('updates that overtake the initial state', () => {
    it('should keep the newer value', async () => {
      const window = openWindow();
      const pulled = Promise.withResolvers<unknown>();
      const pull = electron.handlers.get(IPC_CHANNELS.STATE_PULL) as IpcHandler;
      electron.handlers.set(IPC_CHANNELS.STATE_PULL, async (event: {sender: unknown}, message: unknown) => {
        const response = await pull(event, message);
        await pulled.promise;
        return response;
      });
      const store = useProjectStore(window.pinia);
      await nextTick();

      mainStore.data!.name = 'Faust';
      await nextTick();
      await window.deliverToWindow();
      pulled.resolve(undefined);
      await vi.waitFor(() => expect(store.revision).toBe(1));

      expect(store.data!.name).toBe('Faust');
    });
  });

  describe('stores the main process does not sync', () => {
    it('should leave a store alone that only exists in the window', async () => {
      const window = openWindow();
      const store = defineStore('local', {state: () => ({open: {menu: false}})})(window.pinia);
      await nextTick();

      store.open.menu = true;
      await settle(window);

      expect(store.open.menu).toBe(true);
    });

    it('should keep changes to a store that main knows but did not register', async () => {
      const useLooseStore = defineStore('loose', {state: () => ({open: {menu: false}})});
      const mainLooseStore = useLooseStore(mainSync.getPinia());
      const window = openWindow();
      const store = useLooseStore(window.pinia);
      await nextTick();

      store.open.menu = true;
      await settle(window);

      expect(store.open.menu).toBe(true);
      expect(mainLooseStore.open.menu).toBe(true);
    });
  });
});
