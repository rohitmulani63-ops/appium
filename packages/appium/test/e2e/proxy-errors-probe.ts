import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer, request} from 'node:http';
import type {Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {errors, routeConfiguringFunction, WebDriverProxy} from '@appium/base-driver';
import {FakeDriver} from '@appium/fake-driver';
import {server} from '@appium/http-server';
import type {AppiumServer} from '@appium/types';

import {AppiumDriver} from '../../lib/appium.js';

const HOST = '127.0.0.1';
const SESSION_ID = 'sid';
const NO_ANSWER = 'no answer';

interface Answer {
  status: number;
  body: any;
  /** When the client had the whole answer. */
  at: number;
}

/** Real server, real AppiumDriver, real proxy; only the program behind the proxy is a small stand-in. */
describe('proxied commands that fail inside Appium', function () {
  let downstream: Server;
  let release: () => void;
  let started: Promise<void>;
  let appiumServer: AppiumServer;
  let appium: AppiumDriver;
  let driver: FakeDriver;
  let proxy: WebDriverProxy;

  beforeEach(async function () {
    const gate = Promise.withResolvers<void>();
    const begin = Promise.withResolvers<void>();
    release = gate.resolve;
    started = begin.promise;
    // `/source` answers only after release(), everything else at once
    downstream = createServer((req, res) => {
      const answer = () => {
        res.writeHead(200, {'content-type': 'application/json; charset=utf-8'});
        res.end(JSON.stringify({value: `downstream ${req.url}`}));
      };
      if (req.url?.endsWith('/source')) {
        begin.resolve();
        void gate.promise.then(answer);
      } else {
        answer();
      }
    });
    downstream.listen(0, HOST);
    await once(downstream, 'listening');
    proxy = new WebDriverProxy({
      server: HOST,
      port: (downstream.address() as AddressInfo).port,
      sessionId: 'inner',
      timeout: 20000,
      keepAlive: false,
    });
    driver = new FakeDriver();
    driver.sessionId = SESSION_ID;
    driver.protocol = 'W3C';
    driver.newCommandTimeoutMs = 0;
    driver._proxyActive = true;
    driver.getProxyAvoidList = () => [];
    driver.proxyReqRes = proxy.proxyReqRes.bind(proxy) as any;
    appium = new AppiumDriver({} as ConstructorParameters<typeof AppiumDriver>[0]);
    appium.sessions[SESSION_ID] = driver;
    appium.sessionPlugins[SESSION_ID] = [];
    appiumServer = await server({routeConfiguringFunction: routeConfiguringFunction(appium), port: 0, hostname: HOST});
  });

  afterEach(async function () {
    release();
    await driver.clearNewCommandTimeout();
    proxy.httpAgent.destroy();
    proxy.httpsAgent.destroy();
    appiumServer.closeAllConnections();
    await appiumServer.close();
    downstream.closeAllConnections();
    await new Promise<void>((resolve) => downstream.close(() => resolve()));
  });

  async function send(method: string, path: string, waitMs = 3000): Promise<Answer | typeof NO_ANSWER> {
    return await new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: HOST,
          port: (appiumServer.address() as AddressInfo).port,
          path,
          method,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () =>
            resolve({status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()), at: Date.now()}),
          );
        },
      );
      req.on('error', reject);
      req.setTimeout(waitMs, () => {
        resolve(NO_ANSWER);
        req.on('error', () => {});
        req.destroy();
      });
      req.end();
    });
  }

  function show(name: string, answer: Answer | typeof NO_ANSWER): Answer {
    const text =
      answer === NO_ANSWER
        ? NO_ANSWER
        : `${answer.status} ${JSON.stringify({...answer.body.value, stacktrace: undefined, plain: answer.body.value})}`;
    console.log(`PROBE ${name}: ${text.slice(0, 300)}`);
    assert.notEqual(answer, NO_ANSWER, 'the client got no answer');
    return answer as Answer;
  }

  function showAfterShutdown(name: string, answer: Answer | typeof NO_ANSWER, shutdownAt: number): Answer {
    const shown = show(name, answer);
    console.log(`PROBE ${name}: answered ${shown.at - shutdownAt} ms after the shutdown`);
    return shown;
  }

  const wait = async (ms: number) => await new Promise<void>((resolve) => setTimeout(resolve, ms));

  async function assertServerAlive() {
    const status = show('status afterwards', await send('GET', '/status'));
    assert.equal(status.status, 200);
  }

  it('control: a proxied command is answered by the program behind the proxy', async function () {
    const answer = show('control', await send('GET', `/session/${SESSION_ID}/title`));
    assert.equal(answer.status, 200);
    assert.equal(answer.body.value, 'downstream /session/inner/title');
  });

  it('queued command, session deleted meanwhile', async function () {
    const running = send('GET', `/session/${SESSION_ID}/source`, 15000);
    await started;
    const queued = send('GET', `/session/${SESSION_ID}/title`);
    await wait(300);
    const deleted = show('delete session', await send('DELETE', `/session/${SESSION_ID}`));
    assert.equal(deleted.status, 200);
    const queuedAnswer = await queued;
    release();
    const runningAnswer = show('running command', await running);
    assert.equal(runningAnswer.status, 200);
    assert.equal(runningAnswer.body.value, 'downstream /session/inner/source');
    await assertServerAlive();
    const answer = show('queued command', queuedAnswer);
    assert.equal(answer.status, 404);
    assert.equal(answer.body.value.error, 'invalid session id');
    assert.equal(answer.body.value.message, 'The session was deleted before this command could run');
  });

  it('unexpected shutdown while the command runs, then a late answer from behind the proxy', async function () {
    const running = send('GET', `/session/${SESSION_ID}/source`);
    await started;
    const shutdownAt = Date.now();
    await driver.startUnexpectedShutdown(new Error('the helper process stopped'));
    const answer = await running;
    release();
    await wait(500);
    await assertServerAlive();
    const shown = showAfterShutdown('command during the shutdown', answer, shutdownAt);
    assert.equal(shown.status, 500);
    assert.equal(shown.body.value.message, 'the helper process stopped');
  });

  // The next two only print what the client gets and when; every answer is accepted
  it('unexpected shutdown, the program behind the proxy answers soon after', async function () {
    const running = send('GET', `/session/${SESSION_ID}/source`);
    await started;
    const shutdownAt = Date.now();
    await driver.startUnexpectedShutdown(new Error('the helper process stopped'));
    await wait(200);
    release();
    showAfterShutdown('downstream answers 200 ms later', await running, shutdownAt);
    await wait(300);
    await assertServerAlive();
  });

  it('unexpected shutdown, the program behind the proxy goes away soon after', async function () {
    const running = send('GET', `/session/${SESSION_ID}/source`);
    await started;
    const shutdownAt = Date.now();
    await driver.startUnexpectedShutdown(new Error('the helper process stopped'));
    await wait(200);
    downstream.closeAllConnections();
    showAfterShutdown('downstream goes away 200 ms later', await running, shutdownAt);
    await wait(300);
    await assertServerAlive();
  });

  it('proxyReqRes throws before it has answered', async function () {
    driver.proxyReqRes = (async () => {
      throw new Error('cannot reach the device');
    }) as any;
    const answer = show('throws before', await send('GET', `/session/${SESSION_ID}/title`));
    assert.equal(answer.status, 500);
    assert.equal(answer.body.value.error, 'unknown error');
    assert.equal(answer.body.value.message, 'cannot reach the device');
  });

  it('proxyReqRes throws a ProxyRequestError before it has answered', async function () {
    driver.proxyReqRes = (async () => {
      throw new errors.ProxyRequestError(
        'Could not proxy',
        {value: {error: 'no such element', message: 'not on the page'}} as any,
        404,
      );
    }) as any;
    const answer = show('throws ProxyRequestError', await send('GET', `/session/${SESSION_ID}/title`));
    assert.equal(answer.status, 404);
    assert.equal(answer.body.value.error, 'no such element');
    assert.equal(answer.body.value.message, 'not on the page');
  });

  it('control: proxyReqRes throws after it has answered', async function () {
    driver.proxyReqRes = (async (_req: any, res: any) => {
      res.status(200).json({value: 'already sent'});
      throw new Error('too late');
    }) as any;
    const answer = show('throws after', await send('GET', `/session/${SESSION_ID}/title`));
    assert.equal(answer.status, 200);
    assert.equal(answer.body.value, 'already sent');
    await assertServerAlive();
  });

  it('control: proxyReqRes answers later than it returns', async function () {
    driver.proxyReqRes = ((_req: any, res: any) => {
      setTimeout(() => res.status(200).json({value: 'sent later'}), 300);
    }) as any;
    const answer = show('answers later', await send('GET', `/session/${SESSION_ID}/title`));
    assert.equal(answer.status, 200);
    assert.equal(answer.body.value, 'sent later');
  });
});
