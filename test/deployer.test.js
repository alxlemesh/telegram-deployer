import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Deployer } from '../src/deployer.js';
import { DeployError } from '../src/run-command.js';

const OLD = { branch: 'main', sha: 'a'.repeat(40) };
const NEW = { branch: 'feature', sha: 'b'.repeat(40) };
const onStep = () => {};

/** @type {string} */
let dir;

/** Рабочая папка и приложение в памяти; `calls` хранит порядок действий. */
const createWorld = () => {
  const world = {
    /** @type {string[]} */
    calls: [],
    head: OLD.sha,
    /** @type {string | null} */
    localBranch: OLD.branch,
    isRunning: true,
    /** @type {import('../src/activity-reader.js').Activity | null} */
    activity: { isBusy: true, since: 0 },
    /** @type {string | null} */
    blocker: null,
    /** @type {string | null} */
    duplicate: null,
    isGitHubDown: false,
    /** @type {string | null} */
    brokenSha: null,
  };
  const repository = {
    fetch: async () => {
      if (world.isGitHubDown) throw new DeployError('git fetch failed');
    },
    readHead: async () => world.head,
    readBranch: async () => world.localBranch,
    listBranches: async () =>
      ['fresh', 'older', 'main'].map((name) => ({ name, sha: NEW.sha, age: '' })),
    findRemoteHead: async (/** @type {string} */ branch) => (branch === 'gone' ? null : NEW.sha),
    countCommits: async (/** @type {string} */ from, /** @type {string} */ to) =>
      from === to ? 0 : 2,
    listCommits: async () => ['bbb new'],
    check: async (/** @type {string} */ sha) => void world.calls.push(`check ${sha[0]}`),
    install: async (/** @type {string} */ sha) => {
      world.calls.push(`install ${sha[0]}`);
      world.head = sha;
      world.localBranch = null;
    },
  };
  const appProcess = {
    get app() {
      return world.isRunning ? { pid: 1, startedAt: 0, logStart: 0, birth: '' } : null;
    },
    readActivity: async () => (world.isRunning ? world.activity : null),
    findDuplicate: async () => world.duplicate,
    findBlocker: async () => world.blocker,
    terminate: async () => {
      world.calls.push('terminate');
      world.isRunning = false;
      return true;
    },
    start: async () => {
      world.calls.push(`start ${world.head[0]}`);
      if (world.head === world.brokenSha) throw new DeployError('The app exited at startup');
      world.isRunning = true;
    },
  };
  const deployer = new Deployer({
    repository,
    appProcess,
    mainBranch: 'main',
    statePath: join(dir, 'state.json'),
    idleHoldMs: 100,
  });
  return { world, deployer };
};

describe('Deployer', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'deployer-'));
  });
  afterEach(() => rm(dir, { recursive: true }));

  it('replaces the version and remembers the branch of the detached HEAD', async () => {
    const { world, deployer } = createWorld();
    await deployer.replace(NEW, 'now', onStep);
    assert.deepEqual(world.calls, ['terminate', 'install b', 'start b']);
    const { version, update } = await deployer.readStatus();
    assert.deepEqual(version, NEW);
    assert.equal(update, null);
  });

  it('returns to the previous version when the new one exits at startup', async () => {
    const { world, deployer } = createWorld();
    world.brokenSha = NEW.sha;
    await assert.rejects(deployer.replace(NEW, 'now', onStep), /main @ aaaaaaaa runs again/);
    assert.equal(world.isRunning, true);
    assert.deepEqual((await deployer.readStatus()).version, OLD);
  });

  it('does not start the previous version if the app was stopped before', async () => {
    const { world, deployer } = createWorld();
    world.isRunning = false;
    world.brokenSha = NEW.sha;
    await assert.rejects(deployer.replace(NEW, 'now', onStep), /the app is stopped/);
    assert.deepEqual(world.calls, ['install b', 'start b', 'install a']);
  });

  it('says that the app is down when the return fails too', async () => {
    const { world, deployer } = createWorld();
    world.brokenSha = NEW.sha;
    const replacing = deployer.replace(NEW, 'now', (step) => {
      if (step.startsWith('Returning')) world.brokenSha = OLD.sha;
    });
    await assert.rejects(replacing, /THE APP IS NOT RUNNING/);
  });

  it('does not touch the app while a blocking process runs', async () => {
    const { world, deployer } = createWorld();
    world.blocker = 'node launch.js';
    await assert.rejects(deployer.check('feature', onStep), /node launch\.js/);
    await assert.rejects(deployer.replace(NEW, 'now', onStep), /node launch\.js/);
    assert.deepEqual(world.calls, []);
  });

  it('starts the old version again if a blocking process begins during the wait', async () => {
    const { world, deployer } = createWorld();
    const replacing = deployer.replace(NEW, 'idle', onStep);
    replacing.catch(() => {});
    await sleep(20);
    world.blocker = 'node launch.js';
    world.isRunning = false;
    await assert.rejects(replacing, /runs again/);
    assert.deepEqual(world.calls, ['start a']);
  });

  it('stops a busy app only after it stays idle', async () => {
    const { world, deployer } = createWorld();
    const stopping = deployer.stop('idle', onStep);
    await sleep(400);
    assert.deepEqual(world.calls, []);
    world.activity = { isBusy: false, since: Date.now() };
    await stopping;
    assert.deepEqual(world.calls, ['terminate']);
  });

  it('stops a busy app after forceStop', async () => {
    const { world, deployer } = createWorld();
    const stopping = deployer.stop('idle', onStep);
    await sleep(50);
    deployer.forceStop();
    await stopping;
    assert.deepEqual(world.calls, ['terminate']);
  });

  it('changes nothing if the wait is cancelled', async () => {
    const { world, deployer } = createWorld();
    const replacing = deployer.replace(NEW, 'idle', onStep);
    await sleep(50);
    deployer.cancelWait();
    await assert.rejects(replacing, /Cancelled/);
    assert.deepEqual(world.calls, []);
    assert.equal(world.isRunning, true);
  });

  it('does not wait for an app that reports nothing', async () => {
    const { world, deployer } = createWorld();
    world.activity = null;
    await assert.rejects(deployer.stop('idle', onStep), /does not report idle/);
    assert.deepEqual(world.calls, []);
  });

  it('rejects a branch that is not on GitHub', async () => {
    const { deployer } = createWorld();
    await assert.rejects(deployer.check('gone', onStep), /not on GitHub/);
  });

  it('reads the status and restarts without GitHub', async () => {
    const { world, deployer } = createWorld();
    world.isGitHubDown = true;
    const { app, version, isOffline } = await deployer.readStatus();
    assert.ok(app);
    assert.deepEqual(version, OLD);
    assert.equal(isOffline, true);
    await deployer.stop('now', onStep);
    await deployer.start(onStep);
  });

  it('does not replace a project that runs outside the deployer', async () => {
    const { world, deployer } = createWorld();
    world.isRunning = false;
    world.duplicate = 'already runs outside';
    await assert.rejects(deployer.replace(NEW, 'now', onStep), /outside/);
    assert.deepEqual(world.calls, []);
  });

  it('puts the main branch first', async () => {
    const { deployer } = createWorld();
    const branches = await deployer.listBranches(2);
    assert.deepEqual(
      branches.map(({ name }) => name),
      ['main', 'fresh'],
    );
  });
});
