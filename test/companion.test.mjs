import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';

const source = fs
  .readFileSync(new URL('../src/companion.mjs', import.meta.url), 'utf8')
  .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?$/gm, '')
  .replaceAll('import.meta.dirname', JSON.stringify(path.resolve(import.meta.dirname, '../src')));

test('launch request executes even when an existing companion already holds the lock', async (t) => {
  const held = net.createServer();
  await new Promise((resolve, reject) => {
    held.once('error', reject);
    held.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => held.close(resolve)));

  const launches = [];
  let watcherStarts = 0;
  let unrefed = false;
  const exited = new Error('companion-exited');

  const context = {
    path,
    os,
    net,
    console,
    createHash: () => ({ update() { return this; }, digest() { return 'hash'; } }),
    resolvePythonExecutable: () => 'python',
    resolveMediaReference: () => null,
    toSrt: (x) => x,
    measure: async () => ({ ok: false }),
    installBridge: () => true,
    fs: {
      existsSync: () => false,
      mkdirSync() {},
      readFileSync() {
        throw new Error('no-cache');
      },
      writeFileSync() {},
      renameSync() {},
    },
    process: {
      platform: 'win32',
      env: {
        LOCALAPPDATA: 'C:/fake-local',
        SYNCSUBS_LOCK_PORT: String(held.address().port),
      },
      argv: ['node', 'companion.mjs', '--launch'],
      exit(code) {
        assert.equal(code, 0);
        throw exited;
      },
      on() {},
    },
    spawn(...args) {
      launches.push(args);
      const child = new EventEmitter();
      child.unref = () => {
        unrefed = true;
      };
      return child;
    },
    connectStremio() {
      watcherStarts++;
      throw new Error('must-not-start-another-watcher');
    },
    sleep() {
      throw new Error('must-not-poll');
    },
  };

  await assert.rejects(
    vm.runInNewContext(`(async () => {\n${source}\n})()`, context),
    (error) => error === exited,
  );

  assert.equal(launches.length, 1, '--launch must not be discarded on EADDRINUSE');
  assert.equal(
    launches[0][0],
    path.join('C:/fake-local', 'Programs', 'Stremio', 'stremio-shell-ng.exe'),
  );
  assert.match(
    launches[0][2].env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS,
    /--remote-debugging-port=11452/,
  );
  assert.equal(unrefed, true);
  assert.equal(watcherStarts, 0, 'the existing companion must remain the sole watcher');
});

test('parses UTF-8 BOM-prefixed companion.json without throwing', async (t) => {
  const held = net.createServer();
  await new Promise((resolve, reject) => {
    held.once('error', reject);
    held.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => held.close(resolve)));

  const launches = [];
  const exited = new Error('companion-exited');

  const context = {
    path,
    os,
    net,
    console,
    createHash: () => ({ update() { return this; }, digest() { return 'hash'; } }),
    resolvePythonExecutable: () => 'python',
    resolveMediaReference: () => null,
    toSrt: (x) => x,
    measure: async () => ({ ok: false }),
    installBridge: () => true,
    fs: {
      existsSync: (p) => String(p).endsWith('companion.json'),
      mkdirSync() {},
      readFileSync(p) {
        if (String(p).endsWith('companion.json')) {
          return '\uFEFF{"port": 11499, "stremio": "C:/custom/stremio.exe"}';
        }
        throw new Error('no-cache');
      },
      writeFileSync() {},
      renameSync() {},
    },
    process: {
      platform: 'win32',
      env: {
        LOCALAPPDATA: 'C:/fake-local',
        SYNCSUBS_LOCK_PORT: String(held.address().port),
      },
      argv: ['node', 'companion.mjs', '--launch'],
      exit(code) {
        assert.equal(code, 0);
        throw exited;
      },
      on() {},
    },
    spawn(...args) {
      launches.push(args);
      const child = new EventEmitter();
      child.unref = () => {};
      return child;
    },
    connectStremio() {
      throw new Error('must-not-start-another-watcher');
    },
    sleep() {
      throw new Error('must-not-poll');
    },
  };

  await assert.rejects(
    vm.runInNewContext(`(async () => {\n${source}\n})()`, context),
    (error) => error === exited,
  );

  assert.equal(launches.length, 1);
  assert.equal(launches[0][0], 'C:/custom/stremio.exe');
  assert.match(
    launches[0][2].env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS,
    /--remote-debugging-port=11499/,
  );
});
