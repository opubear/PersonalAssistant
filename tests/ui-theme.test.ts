import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import {
  ThemeViewModel,
  type ThemeEnvironment,
  type ThemeMode,
} from '../apps/web/src/models/theme.js';

function themeEnvironment(initial: unknown = null, dark = false) {
  let saved = initial;
  let systemListener: (() => void) | undefined;
  let storageListener: (() => void) | undefined;
  const environment: ThemeEnvironment = {
    read: () => saved,
    write: (mode) => {
      saved = mode;
    },
    systemDark: () => dark,
    observeSystem: (listener) => {
      systemListener = listener;
      return () => {
        systemListener = undefined;
      };
    },
    observeStorage: (listener) => {
      storageListener = listener;
      return () => {
        storageListener = undefined;
      };
    },
  };
  return {
    environment,
    system: (value: boolean) => {
      dark = value;
      systemListener?.();
    },
    storage: (value: unknown) => {
      saved = value;
      storageListener?.();
    },
    listening: () => !!systemListener || !!storageListener,
  };
}

test('appearance defaults to system and follows OS changes until explicitly overridden', () => {
  const host = themeEnvironment();
  const vm = new ThemeViewModel(host.environment);
  let notifications = 0;
  const unsubscribe = vm.subscribe(() => notifications++);
  assert.deepEqual(vm.getSnapshot(), { mode: 'system', resolved: 'light' });
  host.system(true);
  assert.equal(vm.getSnapshot().resolved, 'dark');
  vm.setMode('light');
  host.system(false);
  host.system(true);
  assert.equal(vm.getSnapshot().resolved, 'light');
  vm.setMode('system');
  assert.equal(vm.getSnapshot().resolved, 'dark');
  assert.equal(notifications, 3);
  unsubscribe();
  assert.equal(host.listening(), false);
});

test('saved preferences survive recreation and synchronize across tabs, including reset', () => {
  const host = themeEnvironment('dark');
  const vm = new ThemeViewModel(host.environment);
  const stop = vm.subscribe(() => {});
  assert.equal(vm.getSnapshot().resolved, 'dark');
  vm.setMode('light');
  assert.equal(new ThemeViewModel(host.environment).getSnapshot().mode, 'light');
  host.storage('dark');
  assert.equal(vm.getSnapshot().resolved, 'dark');
  host.storage(null);
  assert.deepEqual(vm.getSnapshot(), { mode: 'system', resolved: 'light' });
  host.storage('invalid');
  assert.equal(vm.getSnapshot().mode, 'system');
  stop();
});

test('disabled storage still allows manual appearance and does not change system behavior', () => {
  const host = themeEnvironment(null, true);
  host.environment.write = (_mode: ThemeMode) => {
    throw new Error('disabled');
  };
  const vm = new ThemeViewModel(host.environment);
  const stop = vm.subscribe(() => {});
  vm.setMode('light');
  assert.deepEqual(vm.getSnapshot(), { mode: 'light', resolved: 'light' });
  host.system(false);
  host.system(true);
  assert.equal(vm.getSnapshot().resolved, 'light');
  vm.setMode('system');
  assert.equal(vm.getSnapshot().resolved, 'dark');
  stop();
});

test('presentation boundaries keep transport and business side effects out of views', async () => {
  const web = new URL('../apps/web/src/', import.meta.url);
  const views = [
    'App.tsx',
    'components.tsx',
    'ThemePicker.tsx',
    ...(await readdir(new URL('pages/', web))).map((file) => `pages/${file}`),
  ];
  for (const file of views) {
    const source = await readFile(new URL(file, web), 'utf8');
    assert.doesNotMatch(
      source,
      /from ['"][^'"]*(?:api\.js|@qiyi\/adapters|@qiyi\/client)['"]/,
      file,
    );
    assert.doesNotMatch(
      source,
      /\b(?:fetch|uploadObservations)\s*\(|\bclient\s*\.\s*call\s*\(/,
      file,
    );
  }
  const qt = new URL('../apps/desktop/qt/src/', import.meta.url);
  for (const file of ['main_window.cpp', 'memory_panel.cpp']) {
    const source = await readFile(new URL(file, qt), 'utf8');
    assert.doesNotMatch(
      source,
      /(?:client_|backend_)\s*(?:\.|->)\s*(?:request|start|shutdown)\s*\(/,
      file,
    );
  }
  for (const file of await readdir(new URL('viewmodels/', qt))) {
    const source = await readFile(new URL(`viewmodels/${file}`, qt), 'utf8');
    assert.doesNotMatch(
      source,
      /#include\s*[<"](?:QWidget|QApplication|QMainWindow|QDialog|QPushButton|backend_client)/,
      file,
    );
  }
});
