import { existsSync } from 'node:fs';

/**
 * @import { RunCommand } from './run-command.js'
 */

/**
 * @typedef {Object} Branch
 * @property {string} name
 * @property {string} sha
 * @property {string} age
 */

const SLOW_TIMEOUT_MS = 15 * 60_000;
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
/** Без CI установщики могут ждать ответа, а терминала у них нет */
const COMMAND_ENV = { CI: 'true' };

/** Рабочая папка проекта и её worktree для проверок. */
export class Repository {
  #liveDir;
  #checkDir;
  #installCommand;
  #checkCommands;
  #discardChanges;
  #run;
  /** @type {Promise<unknown> | null} */
  #fetching = null;

  /**
   * @param {Object} param
   * @param {string} param.liveDir
   * @param {string} param.checkDir
   * @param {string | null} param.installCommand
   * @param {string[]} param.checkCommands
   * @param {string[]} param.discardChanges файлы, правки которых можно терять
   * @param {RunCommand} param.run
   */
  constructor({ liveDir, checkDir, installCommand, checkCommands, discardChanges, run }) {
    this.#liveDir = liveDir;
    this.#checkDir = checkDir;
    this.#installCommand = installCommand;
    this.#checkCommands = checkCommands;
    this.#discardChanges = discardChanges;
    this.#run = run;
  }

  /** Обновляет ветки origin. Параллельные вызовы ждут один fetch: два сразу спорят за блокировку. */
  async fetch() {
    this.#fetching ??= this.#git('fetch', '--prune', 'origin').finally(() => {
      this.#fetching = null;
    });
    await this.#fetching;
  }

  /** @returns {Promise<string>} */
  readHead() {
    return this.#git('rev-parse', 'HEAD');
  }

  /**
   * Читает имя текущей ветки.
   * @returns {Promise<string | null>} null — detached HEAD
   */
  async readBranch() {
    return (await this.#git('branch', '--show-current')) || null;
  }

  /** @returns {Promise<Branch[]>} свежие ветки первыми */
  async listBranches() {
    const output = await this.#git(
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:lstrip=3)%09%(objectname)%09%(committerdate:relative)',
      'refs/remotes/origin',
    );
    return output
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name, sha, age] = line.split('\t');
        return { name, sha, age };
      })
      .filter(({ name }) => name !== 'HEAD');
  }

  /**
   * Находит последний загруженный коммит ветки origin.
   * @param {string} branch
   * @returns {Promise<string | null>} null — ветки нет
   */
  async findRemoteHead(branch) {
    const ref = `refs/remotes/origin/${branch}`;
    return (await this.#git('for-each-ref', '--format=%(objectname)', ref)) || null;
  }

  /**
   * Считает коммиты, которые есть в `to` и которых нет в `from`.
   * @param {string} from
   * @param {string} to
   */
  async countCommits(from, to) {
    return Number(await this.#git('rev-list', '--count', `${from}..${to}`));
  }

  /**
   * @param {string} from
   * @param {string} to
   * @param {number} limit
   * @returns {Promise<string[]>} короткий sha и заголовок
   */
  async listCommits(from, to, limit) {
    const output = await this.#git('log', '--format=%h %s', `-${limit}`, `${from}..${to}`);
    return output.split('\n').filter(Boolean);
  }

  /**
   * Ставит зависимости и выполняет проверки коммита в отдельной папке. Без проверок ничего не делает.
   * @param {string} sha
   * @param {(step: string) => void} onStep
   */
  async check(sha, onStep) {
    if (this.#checkCommands.length === 0) return;
    await this.#git('worktree', 'prune');
    if (existsSync(this.#checkDir)) {
      await this.#run('git', ['checkout', '--detach', '--force', sha], { cwd: this.#checkDir });
    } else {
      await this.#git('worktree', 'add', '--detach', this.#checkDir, sha);
    }
    const install = this.#installCommand ? [this.#installCommand] : [];
    for (const command of [...install, ...this.#checkCommands]) {
      onStep(command);
      // nice: проверка идёт рядом с работающим приложением
      await this.#run('nice', ['-n', '19', 'sh', '-c', command], {
        cwd: this.#checkDir,
        env: COMMAND_ENV,
        timeoutMs: SLOW_TIMEOUT_MS,
        title: command,
      });
    }
  }

  /**
   * Переводит папку проекта на коммит и теряет правки файлов из `discardChanges`. HEAD отсоединён, чтобы не двигать локальные ветки.
   * @param {string} sha
   */
  async install(sha) {
    const changed = await this.#readChangedFiles();
    const discarded = changed.filter((file) => this.#discardChanges.includes(file));
    if (discarded.length > 0) {
      await this.#git('restore', '--source=HEAD', '--staged', '--worktree', '--', ...discarded);
    }
    await this.#git('checkout', '--detach', sha);
    if (!this.#installCommand) return;
    await this.#run('sh', ['-c', this.#installCommand], {
      cwd: this.#liveDir,
      env: COMMAND_ENV,
      timeoutMs: SLOW_TIMEOUT_MS,
      title: this.#installCommand,
    });
  }

  /** @returns {Promise<string[]>} */
  async #readChangedFiles() {
    return (await this.#git('diff', '--name-only', 'HEAD')).split('\n').filter(Boolean);
  }

  /** @param {string[]} args */
  #git(...args) {
    return this.#run('git', args, { cwd: this.#liveDir, env: GIT_ENV });
  }
}
