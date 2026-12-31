import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parseConfig } from '../src/config.js';

const telegram = { token: 't', userIds: [1] };

describe('parseConfig', () => {
  it('accepts the example', () => {
    parseConfig(JSON.parse(readFileSync('config.example.json', 'utf8')));
  });

  it('fills the defaults', () => {
    const { project } = parseConfig({
      telegram,
      project: { name: 'a', dir: '/a', startCommand: './run.sh' },
    });
    assert.equal(project.mainBranch, 'main');
    assert.equal(project.installCommand, null);
    assert.deepEqual(project.checkCommands, []);
  });

  it('rejects a relative folder and a typo in a key', () => {
    const project = { name: 'a', dir: '/a', startCommand: 'x' };
    assert.throws(() => parseConfig({ telegram, project: { ...project, dir: 'a' } }));
    assert.throws(() => parseConfig({ telegram, project: { ...project, branch: 'main' } }));
  });
});
