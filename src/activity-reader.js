/** @import { AppLog } from './app-log.js' */

/**
 * @typedef {Object} Activity
 * @property {boolean} isBusy
 * @property {number} since когда деплоер увидел это состояние, unix-время, мс
 */

const CHUNK = 256 * 1024;
const NEW_LINE = 0x0a;

/** Следит по выводу приложения, занято ли оно: решает последняя строка с меткой. */
export class ActivityReader {
  #log;
  #position;
  #busyText;
  #idleText;
  /** Начало строки, конец которой ещё не записан */
  #rest = Buffer.alloc(0);
  /** @type {Activity | null} */
  #activity = null;
  /** @type {Promise<Activity | null>} */
  #reading = Promise.resolve(null);

  /**
   * @param {Object} param
   * @param {Pick<AppLog, 'read' | 'readSize'>} param.log
   * @param {number} param.position
   * @param {string} param.busyText
   * @param {string} param.idleText
   */
  constructor({ log, position, busyText, idleText }) {
    this.#log = log;
    this.#position = position;
    this.#busyText = busyText;
    this.#idleText = idleText;
  }

  /**
   * Дочитывает новый вывод. Вызовы идут по очереди: позиция у них общая.
   * @returns {Promise<Activity | null>} null — меток ещё не было
   */
  read() {
    this.#reading = this.#reading.then(() => this.#readNew());
    return this.#reading;
  }

  async #readNew() {
    // Ротация обрезала файл
    if ((await this.#log.readSize()) < this.#position) this.#position = 0;
    for (;;) {
      const bytes = await this.#log.read(this.#position, CHUNK);
      if (bytes.length === 0) return this.#activity;
      this.#position += bytes.length;
      const text = Buffer.concat([this.#rest, bytes]);
      const end = text.lastIndexOf(NEW_LINE) + 1;
      this.#rest = text.subarray(end).subarray(-CHUNK);
      for (const line of text.toString('utf8', 0, end).split('\n')) this.#applyLine(line);
    }
  }

  /** @param {string} line */
  #applyLine(line) {
    const isIdle = line.includes(this.#idleText);
    if (!isIdle && !line.includes(this.#busyText)) return;
    // Каждая метка начинает отсчёт заново: между двумя idle мог пройти busy
    this.#activity = { isBusy: !isIdle, since: Date.now() };
  }
}
