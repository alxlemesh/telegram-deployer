import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ActivityReader } from '../src/activity-reader.js';
import { AppLog } from '../src/app-log.js';

/** @type {string} */
let dir;
/** @type {string} */
let path;

const createReader = (position = 0) =>
  new ActivityReader({
    log: new AppLog(path),
    position,
    busyText: '[deployer] busy',
    idleText: '[deployer] idle',
  });

describe('ActivityReader', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'activity-'));
    path = join(dir, 'app.log');
  });
  afterEach(() => rm(dir, { recursive: true }));

  it('takes the last mark', async () => {
    const reader = createReader();
    assert.equal(await reader.read(), null);
    await writeFile(path, 'start\n[deployer] idle\n');
    assert.equal((await reader.read())?.isBusy, false);
    await appendFile(path, 'INFO [deployer] busy: trade\nwork\n');
    assert.equal((await reader.read())?.isBusy, true);
    assert.equal((await reader.read())?.isBusy, true);
  });

  it('joins a line that is written in parts', async () => {
    const reader = createReader();
    await writeFile(path, '[depl');
    assert.equal(await reader.read(), null);
    await appendFile(path, 'oyer] busy\n');
    assert.equal((await reader.read())?.isBusy, true);
  });

  it('ignores the previous run and survives the rotation', async () => {
    await writeFile(path, '[deployer] busy\n');
    const reader = createReader(16);
    assert.equal(await reader.read(), null);
    await writeFile(path, '');
    await reader.read();
    await appendFile(path, '[deployer] idle\n');
    assert.equal((await reader.read())?.isBusy, false);
  });
});
