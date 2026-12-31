import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { AppLog } from '../src/app-log.js';

/** @type {string} */
let dir;

describe('AppLog', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'log-'));
  });
  afterEach(() => rm(dir, { recursive: true }));

  it('reads the tail without colors', async () => {
    const path = join(dir, 'app.log');
    const log = new AppLog(path);
    assert.equal(await log.readTail(100), '');
    await writeFile(path, 'old\n\u001B[31mred\u001B[0m\n');
    assert.equal(await log.readTail(100), 'old\nred');
    assert.equal((await log.read(4, 100)).length, 13);
  });

  it('moves a large file and keeps the open descriptor usable', async () => {
    const path = join(dir, 'app.log');
    const log = new AppLog(path, 5);
    const file = await log.open();
    await file.write('0123456789');
    await log.rotate();
    await file.write('new');
    await file.close();
    assert.equal(await readFile(path, 'utf8'), 'new');
    assert.equal(await readFile(`${path}.1`, 'utf8'), '0123456789');
  });
});
