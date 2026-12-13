// TEMPORARY fork-only check, never part of the upstream PR.
import assert from 'node:assert/strict';
import http from 'node:http';
import {describe, it, before, after} from 'node:test';

import {fs, tempDir} from '@appium/support';

import {getTestPort, TEST_HOST} from '../helpers.js';
import {SERVER_START_TEST_TIMEOUT_MS, startAppiumServer} from './e2e-helpers.js';

describe('startAppiumServer with a stale listener on the cached test port', function () {
  let appiumHome: string;
  let stalePort: number;
  let stale: http.Server;

  before(async function () {
    appiumHome = await tempDir.openDir();
    stalePort = await getTestPort();
    stale = http.createServer((req, res) => {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end('{"value":{"stale":true}}');
    });
    await new Promise<void>((resolve) => stale.listen(stalePort, TEST_HOST, resolve));
  });

  after(async function () {
    await new Promise<void>((resolve) => stale.close(() => resolve()));
    await fs.rimraf(appiumHome);
  });

  it('is answered by the new server, not the stale one', {timeout: SERVER_START_TEST_TIMEOUT_MS}, async function () {
    const server = await startAppiumServer(appiumHome, []);
    try {
      const res = await fetch(`${server.url}/status`);
      const body = (await res.json()) as {value?: {build?: unknown; stale?: boolean}};
      assert.equal(body.value?.stale, undefined, 'status was answered by the stale listener');
      assert.ok(body.value?.build, 'status should come from a real appium server');
      assert.notEqual(new URL(server.url).port, String(stalePort));
    } finally {
      await server.stop();
    }
  });
});
