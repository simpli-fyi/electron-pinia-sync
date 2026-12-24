/**
 * E2E test for the CommonJS builds
 *
 * Runs a real Electron app that loads the library with require() only. Its dependencies are
 * ESM-only, so this also proves that they load from CommonJS, and that state is really persisted.
 */

import { test, expect, _electron as electron } from '@playwright/test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_APPS_DIR = join(ROOT_DIR, '.test-commonjs-apps');

const PRELOAD_CODE = `
const { exposeElectronPiniaSync } = require('../../dist/preload/index.cjs');
exposeElectronPiniaSync();
`;

const MAIN_CODE = `
const { app, BrowserWindow } = require('electron');
const { join } = require('node:path');
const { defineStore } = require('pinia');
const { createMainSync } = require('../../dist/main/index.cjs');

const mainSync = createMainSync({ storeOptions: { cwd: __dirname } });
const store = defineStore('test', { state: () => ({ counter: 0 }) })(mainSync.getPinia());
mainSync.registerStore('test', store, { persist: true });

app.whenReady().then(() => {
  const window = new BrowserWindow({
    webPreferences: { preload: join(__dirname, 'preload.cjs'), sandbox: false },
  });
  window.loadURL('data:text/html,<h1>CommonJS</h1>');
});
app.on('window-all-closed', () => app.quit());
`;

function createCommonJsApp(): string {
  mkdirSync(TEST_APPS_DIR, { recursive: true });
  const appDir = mkdtempSync(join(TEST_APPS_DIR, 'app-'));
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'commonjs-app', main: 'main.cjs' }));
  writeFileSync(join(appDir, 'preload.cjs'), PRELOAD_CODE);
  writeFileSync(join(appDir, 'main.cjs'), MAIN_CODE);
  return appDir;
}

async function launchApp(appDir: string) {
  const isSandboxDisabled = Boolean(process.env.CI || process.env.ELECTRON_DISABLE_SANDBOX);
  const app = await electron.launch({
    args: [join(appDir, 'main.cjs'), ...(isSandboxDisabled ? ['--no-sandbox'] : [])],
    timeout: 10_000,
  });
  const page = await app.firstWindow();
  await page.waitForFunction(() => window.piniaSync !== undefined);
  return { app, page };
}

test.describe('E2E: CommonJS builds', () => {
  test.afterAll(() => {
    rmSync(TEST_APPS_DIR, { recursive: true, force: true });
  });

  test('should sync with Main and keep persisted state after a restart', async () => {
    const appDir = createCommonJsApp();

    const firstRun = await launchApp(appDir);
    try {
      const state = await firstRun.page.evaluate(async () => {
        await window.piniaSync.patchState('test', { counter: 5 }, 'commonjs-tx');
        return window.piniaSync.pullState('test');
      });
      expect(state).toEqual({ counter: 5 });
    } finally {
      await firstRun.app.close();
    }

    const secondRun = await launchApp(appDir);
    try {
      const state = await secondRun.page.evaluate(() => window.piniaSync.pullState('test'));
      expect(state).toEqual({ counter: 5 });
    } finally {
      await secondRun.app.close();
    }
  });
});
