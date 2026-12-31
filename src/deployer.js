import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { DeployError } from './run-command.js';

/**
 * @import { Activity } from './activity-reader.js'
 * @import { AppProcess, RunningApp } from './app-process.js'
 * @import { Repository } from './repository.js'
 */

/**
 * @typedef {Object} Version
 * @property {string} branch
 * @property {string} sha
 */

/**
 * @typedef {Object} Status
 * @property {RunningApp | null} app
 * @property {Version} version
 * @property {{sha: string, count: number} | null} update новые коммиты текущей ветки
 * @property {boolean} isOffline GitHub недоступен, `update` может быть устаревшим
 * @property {Activity | null} activity null — приложение не сообщает, занято ли оно
 */

/**
 * @typedef {Object} Target
 * @property {string} branch
 * @property {string} sha
 * @property {string[]} commits последние из новых коммитов
 * @property {number} addedCount
 * @property {number} removedCount
 */

/** @typedef {'idle' | 'now'} StopMode */
/** @typedef {(step: string) => void} OnStep */

const COMMITS_SHOWN = 10;
const WAIT_POLL_MS = 250;
/** Работа, начатая перед самой меткой idle, успеет сообщить о себе */
const IDLE_HOLD_MS = 3000;

/** Меняет версию проекта в его папке и управляет его процессом. */
export class Deployer {
  #repository;
  #appProcess;
  #mainBranch;
  #statePath;
  #idleHoldMs;
  /** Решение оператора во время ожидания @type {'stop' | 'cancel' | null} */
  #waitDecision = null;

  /**
   * @param {Object} param
   * @param {Pick<Repository, keyof Repository>} param.repository
   * @param {Pick<AppProcess, 'app' | 'start' | 'terminate' | 'readActivity' | 'findBlocker' | 'findDuplicate'>} param.appProcess
   * @param {string} param.mainBranch
   * @param {string} param.statePath
   * @param {number} [param.idleHoldMs]
   */
  constructor({ repository, appProcess, mainBranch, statePath, idleHoldMs = IDLE_HOLD_MS }) {
    this.#repository = repository;
    this.#appProcess = appProcess;
    this.#mainBranch = mainBranch;
    this.#statePath = statePath;
    this.#idleHoldMs = idleHoldMs;
  }

  /** Работающее приложение; null — остановлено. */
  get app() {
    return this.#appProcess.app;
  }

  /** @returns {Promise<Activity | null>} null — приложение не сообщает, занято ли оно */
  readActivity() {
    return this.#appProcess.readActivity();
  }

  /**
   * Загружает ветки и собирает состояние. Сбой загрузки не бросает: процессом управляют и без GitHub.
   * @returns {Promise<Status>}
   */
  async readStatus() {
    let isOffline = false;
    try {
      await this.#repository.fetch();
    } catch (err) {
      if (!(err instanceof DeployError)) throw err;
      isOffline = true;
    }
    const version = await this.#readVersion();
    const remote = await this.#repository.findRemoteHead(version.branch);
    const count = remote ? await this.#repository.countCommits(version.sha, remote) : 0;
    const update = remote && count > 0 ? { sha: remote, count } : null;
    return { app: this.app, version, update, isOffline, activity: await this.readActivity() };
  }

  /**
   * @param {number} limit
   * @returns {Promise<import('./repository.js').Branch[]>} основная ветка первая, затем свежие
   */
  async listBranches(limit) {
    await this.#repository.fetch();
    const branches = await this.#repository.listBranches();
    const main = branches.filter(({ name }) => name === this.#mainBranch);
    const others = branches.filter(({ name }) => name !== this.#mainBranch);
    return [...main, ...others].slice(0, limit);
  }

  /**
   * Проверяет последний коммит ветки, не трогая приложение.
   * @param {string} branch
   * @param {OnStep} onStep
   * @returns {Promise<Target>}
   */
  async check(branch, onStep) {
    await this.#assertReplaceable();
    onStep('git fetch');
    await this.#repository.fetch();
    const sha = await this.#repository.findRemoteHead(branch);
    if (!sha) throw new DeployError(`Branch ${branch} is not on GitHub`);
    await this.#repository.check(sha, onStep);

    const head = await this.#repository.readHead();
    const [commits, addedCount, removedCount] = await Promise.all([
      this.#repository.listCommits(head, sha, COMMITS_SHOWN),
      this.#repository.countCommits(head, sha),
      this.#repository.countCommits(sha, head),
    ]);
    return { branch, sha, commits, addedCount, removedCount };
  }

  /**
   * Заменяет версию. Если новая не запустилась, возвращает прежнюю и бросает DeployError.
   * @param {Version} target
   * @param {StopMode} mode
   * @param {OnStep} onStep
   */
  async replace(target, mode, onStep) {
    await this.#assertReplaceable();
    const previous = await this.#readVersion();
    const wasRunning = this.app !== null;
    await this.stop(mode, onStep);
    let isFolderChanged = false;
    try {
      // Ожидание может длиться часами: за это время мог начаться блокирующий процесс
      await this.#assertReplaceable();
      onStep('Installing the new version');
      isFolderChanged = true;
      await this.#repository.install(target.sha);
      await this.#saveBranch(target.branch);
      onStep('Starting the new version');
      await this.#appProcess.start();
    } catch (err) {
      throw await this.#restore({ previous, cause: err, onStep, isFolderChanged, wasRunning });
    }
  }

  /**
   * Останавливает приложение. Если оно не запущено, ничего не делает.
   * @param {StopMode} mode
   * @param {OnStep} onStep
   */
  async stop(mode, onStep) {
    this.#waitDecision = null;
    if (!this.app) return;
    if (mode === 'idle') {
      if (!(await this.readActivity())) throw new DeployError('The app does not report idle');
      onStep('Waiting until the app is idle');
      while (this.app && !this.#waitDecision && !(await this.#isIdle())) await sleep(WAIT_POLL_MS);
      if (this.#readDecision() === 'cancel') throw new DeployError('Cancelled, nothing changed');
    }
    if (!this.app) return;
    onStep('Stopping the app');
    await this.#appProcess.terminate();
  }

  /** Прерывает ожидание: приложение остановится сразу. */
  forceStop() {
    this.#waitDecision = 'stop';
  }

  /** Отменяет ожидание: приложение продолжит работать. */
  cancelWait() {
    this.#waitDecision = 'cancel';
  }

  /** Метод, а не поле: TypeScript считает, что за время цикла поле не изменилось. */
  #readDecision() {
    return this.#waitDecision;
  }

  /**
   * Запускает версию из папки проекта. Бросает DeployError, если приложение уже работает.
   * @param {OnStep} onStep
   */
  start(onStep) {
    onStep('Starting the app');
    return this.#appProcess.start();
  }

  /**
   * Возвращает прежнюю версию после сбоя и описывает результат.
   * @param {{previous: Version, cause: Error, onStep: OnStep, isFolderChanged: boolean, wasRunning: boolean}} param
   * @returns {Promise<DeployError>}
   */
  async #restore({ previous, cause, onStep, isFolderChanged, wasRunning }) {
    const name = `${previous.branch} @ ${previous.sha.slice(0, 8)}`;
    try {
      onStep(`Returning to ${name}`);
      if (isFolderChanged) {
        await this.#repository.install(previous.sha);
        await this.#saveBranch(previous.branch);
      }
      if (wasRunning) await this.#appProcess.start();
    } catch (err) {
      return new DeployError(
        `🔴 THE APP IS NOT RUNNING. The return to ${name} also failed: ${err.message}`,
      );
    }
    const outcome = wasRunning ? 'runs again' : 'is in the folder again, the app is stopped';
    return new DeployError(`${name} ${outcome}. ${cause.message}`);
  }

  async #isIdle() {
    const activity = await this.readActivity();
    return !!activity && !activity.isBusy && Date.now() - activity.since >= this.#idleHoldMs;
  }

  async #assertReplaceable() {
    const obstacle =
      (await this.#appProcess.findDuplicate()) ?? (await this.#appProcess.findBlocker());
    if (obstacle) throw new DeployError(obstacle);
  }

  /** @returns {Promise<Version>} */
  async #readVersion() {
    const sha = await this.#repository.readHead();
    const branch = (await this.#repository.readBranch()) ?? (await this.#readSavedBranch());
    return { branch, sha };
  }

  async #readSavedBranch() {
    try {
      return /** @type {string} */ (JSON.parse(await readFile(this.#statePath, 'utf8')).branch);
    } catch (err) {
      if (err.code === 'ENOENT') return this.#mainBranch;
      throw err;
    }
  }

  /** @param {string} branch */
  async #saveBranch(branch) {
    await writeFile(this.#statePath, `${JSON.stringify({ branch })}\n`);
  }
}
