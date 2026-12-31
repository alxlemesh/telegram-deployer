import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppLog } from '../src/app-log.js';
import { AppProcess } from '../src/app-process.js';
import { parseConfig } from '../src/config.js';
import { isWrapper } from '../src/process-table.js';

/** @type {string} */
let dir;
/** @type {AppProcess[]} */
let created = [];

/**
 * @param {string} startCommand
 * @param {object} [overrides]
 */
const createApp = (startCommand, overrides = {}) => {
  const { project } = parseConfig({
    telegram: { token: 't', userIds: [1] },
    project: { name: 'app', dir, startCommand, stopTimeoutSec: 1, ...overrides },
  });
  /** @type {import('../src/app-process.js').AppExit[]} */
  const exits = [];
  const app = new AppProcess({
    project,
    log: new AppLog(join(dir, 'app.log')),
    statePath: join(dir, 'process.json'),
    stableMs: 500,
  });
  app.onUnexpectedExit((exit) => exits.push(exit));
  created.push(app);
  return { app, exits };
};

const readLog = () => new AppLog(join(dir, 'app.log')).readTail(100);

const RUN_FOREVER = `node -e "console.log('hello'); setInterval(() => {}, 1000)"`;

describe('AppProcess', { skip: process.platform !== 'linux' && 'needs /proc' }, () => {
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'app-')));
    created = [];
  });
  afterEach(async () => {
    await Promise.all(created.map((app) => app.close()));
    await rm(dir, { recursive: true });
  });

  it('runs any command as a child, writes its output and stops it without a notice', async () => {
    const { app, exits } = createApp(RUN_FOREVER);
    await app.start();
    assert.equal(await readLog(), 'hello');
    await assert.rejects(app.start(), /already runs/);
    assert.equal(await app.terminate(), true);
    assert.equal(app.app, null);
    assert.deepEqual(exits, []);
  });

  it('reports an exit that the deployer did not cause', async () => {
    const { app, exits } = createApp(RUN_FOREVER);
    await app.start();
    process.kill(-(/** @type {any} */ (app.app).pid), 'SIGTERM');
    await sleep(2500);
    assert.equal(app.app, null);
    assert.equal(exits.length, 1);
    assert.match(exits[0].reason, /SIGTERM/);
  });

  it('fails if the command exits at startup', async () => {
    const { app, exits } = createApp('echo boom; exit 3');
    await assert.rejects(app.start(), /exit code 3$/);
    assert.deepEqual(exits, []);
  });

  it('waits for the app when the shell exits first', async () => {
    const slow = `node -e "process.on('SIGTERM', () => setTimeout(() => { console.log('closed'); process.exit() }, 500)); setInterval(() => {}, 1000)"; true`;
    const { app } = createApp(slow, { stopTimeoutSec: 5 });
    await app.start();
    await app.terminate();
    assert.equal(await readLog(), 'closed');
  });

  it('kills an app that ignores SIGTERM', async () => {
    const stubborn = `node -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"`;
    const { app } = createApp(stubborn);
    await app.start();
    assert.equal(await app.terminate(), false);
    assert.equal(app.app, null);
  });

  it('finds the running app after a deployer crash', async () => {
    const first = createApp(RUN_FOREVER);
    await first.app.start();
    const second = createApp(RUN_FOREVER);
    assert.equal(await second.app.adopt(), true);
    assert.equal(second.app.app?.pid, first.app.app?.pid);
    await second.app.terminate();
    await assert.rejects(readFile(join(dir, 'process.json')));
    assert.equal(await createApp(RUN_FOREVER).app.adopt(), false);
  });

  it('does not start after close', async () => {
    const { app } = createApp(RUN_FOREVER);
    await app.close();
    await assert.rejects(app.start(), /stopping/);
  });

  it('stops the app before its launcher, so that the app can finish', async () => {
    // Как pnpm: если выходит сам, убивает приложение
    await writeFile(
      join(dir, 'pnpm.cjs'),
      `const app = require('node:child_process').spawn(process.execPath, ['-e',
        "process.on('SIGTERM', () => setTimeout(() => { console.log('closed'); process.exit() }, 300)); setInterval(() => {}, 1000)"],
        { stdio: 'inherit' });
      process.on('SIGTERM', () => { app.kill('SIGKILL'); process.exit(); });
      app.on('exit', () => process.exit());`,
    );
    const { app } = createApp('node ./pnpm.cjs start', { stopTimeoutSec: 5 });
    await app.start();
    assert.equal(await app.terminate(), true);
    assert.equal(await readLog(), 'closed');
  });

  it('describes signals that the shell turns into codes', () => {
    assert.equal(AppProcess.describeExit(143, null), 'SIGTERM (exit code 143)');
    assert.equal(AppProcess.describeExit(null, 'SIGKILL'), 'SIGKILL');
    assert.equal(AppProcess.describeExit(1, null), 'exit code 1');
  });
});

describe('isWrapper', () => {
  it('separates launchers from apps', () => {
    assert.ok(isWrapper(['/bin/sh', '-c', 'node x']));
    assert.ok(isWrapper(['pnpm', 'start']));
    assert.ok(isWrapper(['node', '/usr/lib/node_modules/npm/bin/npm-cli.js', 'start']));
    assert.ok(isWrapper(['npm start']));
    assert.ok(!isWrapper(['bash', './run.sh']));
    assert.ok(!isWrapper(['node', 'src/main.js']));
    assert.ok(!isWrapper(['python3', 'app.py']));
  });
});
