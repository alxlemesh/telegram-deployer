import { readdir, readFile, readlink } from 'node:fs/promises';
import { basename } from 'node:path';

/**
 * @typedef {Object} ProcessInfo
 * @property {number} pid
 * @property {number} sessionId
 * @property {string} birth время запуска в тиках: отличает процесс от чужого с тем же pid
 * @property {string} cwd
 * @property {string} command
 * @property {boolean} isWrapper процесс только запускает приложение: `sh -c` или пакетный менеджер
 */

/** Процесс исчез между чтениями /proc или принадлежит другому пользователю */
const SKIPPED_ERRORS = ['ENOENT', 'ESRCH', 'EACCES'];

const SHELLS = ['sh', 'bash', 'dash', 'zsh'];
const PACKAGE_MANAGER_RE = /^(pnpm|npm|npx|yarn)(-cli)?(\.[cm]?js)?$/;

/**
 * Узнаёт обёртку запуска по аргументам.
 * @param {string[]} args
 * @returns {boolean}
 */
export const isWrapper = (args) => {
  // npm заменяет свои аргументы одной строкой
  const [first = '', second = ''] = args.join(' ').split(' ');
  if (SHELLS.includes(basename(first))) return second === '-c';
  return PACKAGE_MANAGER_RE.test(basename(basename(first) === 'node' ? second : first));
};

/**
 * Читает процессы из /proc, без зомби. Работает только в Linux.
 * @returns {Promise<ProcessInfo[]>}
 */
export const readProcesses = async () => {
  const entries = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const processes = await Promise.all(
    entries.map(async (entry) => {
      try {
        const [stat, cmdline, cwd] = await Promise.all([
          readFile(`/proc/${entry}/stat`, 'utf8'),
          readFile(`/proc/${entry}/cmdline`, 'utf8'),
          readlink(`/proc/${entry}/cwd`),
        ]);
        // Имя в скобках может содержать пробелы и скобки; за ним state, ppid, pgrp, session
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[0] === 'Z') return null;
        const args = cmdline.split('\0').filter(Boolean);
        return {
          pid: Number(entry),
          sessionId: Number(fields[3]),
          birth: fields[19],
          cwd,
          command: args.join(' '),
          isWrapper: isWrapper(args),
        };
      } catch (err) {
        if (SKIPPED_ERRORS.includes(err.code)) return null;
        throw err;
      }
    }),
  );
  return processes.filter((info) => info !== null);
};
