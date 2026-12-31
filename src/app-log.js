import { copyFile, open, stat, truncate } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';

const MAX_SIZE = 50 * 1024 * 1024;

/** Файл с выводом приложения. */
export class AppLog {
  #path;
  #maxSize;

  /**
   * @param {string} path
   * @param {number} [maxSize]
   */
  constructor(path, maxSize = MAX_SIZE) {
    this.#path = path;
    this.#maxSize = maxSize;
  }

  /** Открывает файл на дозапись: приложение пишет в него само и переживает падение деплоера. */
  open() {
    return open(this.#path, 'a');
  }

  /** @returns {Promise<number>} размер в байтах; 0 — файла нет */
  async readSize() {
    try {
      return (await stat(this.#path)).size;
    } catch (err) {
      if (err.code === 'ENOENT') return 0;
      throw err;
    }
  }

  /**
   * Читает конец файла.
   * @param {number} maxBytes
   * @returns {Promise<string>} текст без управляющих последовательностей терминала
   */
  async readTail(maxBytes) {
    const size = await this.readSize();
    const bytes = await this.read(Math.max(0, size - maxBytes), maxBytes);
    return stripVTControlCharacters(bytes.toString('utf8')).trim();
  }

  /**
   * @param {number} position
   * @param {number} maxBytes
   * @returns {Promise<Buffer>} пусто — дальше позиции ничего нет
   */
  async read(position, maxBytes) {
    const length = Math.min(maxBytes, (await this.readSize()) - position);
    if (length <= 0) return Buffer.alloc(0);
    const file = await open(this.#path, 'r');
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
      return buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  }

  /** Переносит слишком большой файл в `.1`. Файл обрезает, а не заменяет: приложение держит его открытым. */
  async rotate() {
    if ((await this.readSize()) <= this.#maxSize) return;
    await copyFile(this.#path, `${this.#path}.1`);
    await truncate(this.#path);
  }
}
