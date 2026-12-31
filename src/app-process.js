import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { ActivityReader } from './activity-reader.js';
import { readProcesses } from './process-table.js';
import { buildProjectEnv, DeployError } from './run-command.js';

/**
 * @import { Activity } from './activity-reader.js'
 * @import { AppLog } from './app-log.js'
 * @import { Project } from './config.js'
 * @import { ProcessInfo } from './process-table.js'
 */

/**
 * @typedef {Object} RunningApp
 * @property {number} pid он же id сессии процессов
 * @property {number} startedAt unix-время, мс
 * @property {number} logStart позиция в логе, с которой начинается вывод
 * @property {string} birth см. ProcessInfo
 */

/**
 * @typedef {Object} AppExit
 * @property {string} reason
 * @property {number} uptimeMs
 */

const POLL_MS = 250;
/** Опрос /proc дороже: он обходит все процессы сервера */
const SCAN_MS = 1000;
/** Приложение считается запущенным, если прожило столько */
const STABLE_MS = 10_000;

/**
 * Дочерний процесс проекта в своей сессии. Группы процессов мало: pnpm выносит приложение в
 * отдельную. Если деплоер упал, следующий его запуск находит приложение снова.
 */
export class AppProcess {
  #project;
  #log;
  #statePath;
  #stableMs;
  /** @type {RunningApp | null} */
  #app = null;
  /** @type {ActivityReader | null} */
  #activityReader = null;
  /** @type {string | null} */
  #exitReason = null;
  /** Выход вызвал сам деплоер: о нём не сообщают */
  #isExitExpected = false;
  #isClosed = false;
  /** @type {((exit: AppExit) => void) | null} */
  #onExit = null;

  /**
   * @param {Object} param
   * @param {Project} param.project
   * @param {AppLog} param.log
   * @param {string} param.statePath
   * @param {number} [param.stableMs]
   */
  constructor({ project, log, statePath, stableMs = STABLE_MS }) {
    this.#project = project;
    this.#log = log;
    this.#statePath = statePath;
    this.#stableMs = stableMs;
  }

  /** Работающее приложение; null — остановлено. */
  get app() {
    return this.#app;
  }

  /**
   * Задаёт обработчик выхода, которого деплоер не вызывал.
   * @param {(exit: AppExit) => void} handler
   */
  onUnexpectedExit(handler) {
    this.#onExit = handler;
  }

  /**
   * Находит приложение, которое пережило прошлый запуск деплоера.
   * @returns {Promise<boolean>}
   */
  async adopt() {
    /** @type {RunningApp} */
    let saved;
    try {
      saved = JSON.parse(await readFile(this.#statePath, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
    if ((await AppProcess.#readBirth(saved.pid)) !== saved.birth) return false;
    this.#app = saved;
    this.#activityReader = this.#createActivityReader(saved.logStart);
    void this.#watch(saved);
    return true;
  }

  /**
   * Запускает команду проекта и ждёт конца запуска. Бросает DeployError, если она вышла.
   */
  async start() {
    if (this.#isClosed) throw new DeployError('The deployer is stopping');
    if (this.#app) throw new DeployError('The app already runs');
    const duplicate = await this.findDuplicate();
    if (duplicate) throw new DeployError(duplicate);

    this.#isExitExpected = true;
    this.#exitReason = null;
    const logStart = await this.#log.readSize();
    const file = await this.#log.open();
    const child = spawn(this.#project.startCommand, {
      cwd: this.#project.dir,
      env: buildProjectEnv(),
      shell: true,
      detached: true,
      stdio: ['ignore', file.fd, file.fd],
    });
    child.once('exit', (code, signal) => {
      this.#exitReason = AppProcess.describeExit(code, signal);
    });
    try {
      await once(child, 'spawn');
    } catch (err) {
      throw new DeployError(`Cannot start: ${err.message}`);
    } finally {
      await file.close();
    }

    const pid = /** @type {number} */ (child.pid);
    const app = { pid, startedAt: Date.now(), logStart, birth: await AppProcess.#readBirth(pid) };
    this.#app = app;
    this.#activityReader = this.#createActivityReader(logStart);
    await writeFile(this.#statePath, JSON.stringify(app));
    void this.#watch(app);

    while (this.#app === app && Date.now() - app.startedAt < this.#stableMs) await sleep(POLL_MS);
    if (this.#app !== app) {
      throw new DeployError(`The app exited at startup: ${this.#exitReason}`);
    }
    this.#isExitExpected = false;
  }

  /**
   * Останавливает приложение сигналом SIGTERM. Обёртки его не получают: pnpm, выходя, убивает
   * приложение через SIGKILL и не даёт ему завершиться. Через `stopTimeoutSec` убивает его.
   * @returns {Promise<boolean>} false — процесс пришлось убить
   */
  async terminate() {
    const app = this.#app;
    if (!app) return true;
    this.#isExitExpected = true;
    const members = await AppProcess.#readSession(app.pid);
    const targets = members.filter((it) => !it.isWrapper);
    AppProcess.#signal(targets.length > 0 ? targets : members, 'SIGTERM');
    const deadline = Date.now() + this.#project.stopTimeoutSec * 1000;
    while (this.#app === app && Date.now() < deadline) await sleep(POLL_MS);
    if (this.#app !== app) return true;
    while (this.#app === app) {
      AppProcess.#signal(await AppProcess.#readSession(app.pid), 'SIGKILL');
      await sleep(POLL_MS);
    }
    return false;
  }

  /** Останавливает приложение и запрещает новые запуски. */
  async close() {
    this.#isClosed = true;
    await this.terminate();
  }

  /**
   * Узнаёт по выводу приложения, занято ли оно.
   * @returns {Promise<Activity | null>} null — остановлено или ещё не сообщало
   */
  async readActivity() {
    return this.#activityReader ? this.#activityReader.read() : null;
  }

  /**
   * Находит запуск той же команды мимо деплоера: два экземпляра работать не должны.
   * @returns {Promise<string | null>} описание для оператора
   */
  findDuplicate() {
    return this.#findForeign(
      [this.#project.startCommand],
      'The project already runs outside the deployer. Stop it first',
    );
  }

  /**
   * Находит процесс из `blockedBy`.
   * @returns {Promise<string | null>} описание для оператора
   */
  findBlocker() {
    return this.#findForeign(this.#project.blockedBy, 'Wait until this process ends');
  }

  /** @param {number} logStart */
  #createActivityReader(logStart) {
    const { busyText, idleText } = this.#project;
    return new ActivityReader({ log: this.#log, position: logStart, busyText, idleText });
  }

  /**
   * Ждёт выхода всей сессии: shell может выйти раньше приложения.
   * @param {RunningApp} app
   */
  async #watch(app) {
    while (AppProcess.#exists(app.pid)) await sleep(POLL_MS);
    while ((await AppProcess.#readSession(app.pid)).length > 0) await sleep(SCAN_MS);
    await rm(this.#statePath, { force: true });
    this.#app = null;
    this.#activityReader = null;
    if (this.#isExitExpected) return;
    this.#onExit?.({
      reason: this.#exitReason ?? 'unknown reason',
      uptimeMs: Date.now() - app.startedAt,
    });
  }

  /**
   * @param {string[]} parts
   * @param {string} message
   */
  async #findForeign(parts, message) {
    const found = (await readProcesses()).find(
      ({ cwd, sessionId, command }) =>
        cwd === this.#project.dir &&
        sessionId !== this.#app?.pid &&
        parts.some((part) => command.includes(part)),
    );
    return found ? `${message}:\n${found.command} (pid ${found.pid})` : null;
  }

  /**
   * Описывает причину выхода. Shell сообщает о сигнале кодом 128 + номер.
   * @param {number | null} code
   * @param {NodeJS.Signals | null} signal
   * @returns {string}
   */
  static describeExit(code, signal) {
    if (signal) return signal;
    const name = Object.entries(constants.signals).find(([, value]) => value + 128 === code)?.[0];
    return name ? `${name} (exit code ${code})` : `exit code ${code}`;
  }

  /** @param {number} pid */
  static async #readBirth(pid) {
    return (await readProcesses()).find((it) => it.pid === pid)?.birth ?? '';
  }

  /** @param {number} sessionId */
  static async #readSession(sessionId) {
    return (await readProcesses()).filter((it) => it.sessionId === sessionId);
  }

  /** @param {number} pid */
  static #exists(pid) {
    try {
      return process.kill(pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') return false;
      throw err;
    }
  }

  /**
   * @param {ProcessInfo[]} processes
   * @param {NodeJS.Signals} signal
   */
  static #signal(processes, signal) {
    for (const { pid } of processes) {
      try {
        process.kill(pid, signal);
      } catch (err) {
        // Процесс уже вышел — цель достигнута
        if (err.code !== 'ESRCH') throw err;
      }
    }
  }
}
