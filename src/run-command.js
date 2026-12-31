import { execFile } from 'node:child_process';

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

/** Ошибка, текст которой показывают оператору. */
export class DeployError extends Error {}

/**
 * Собирает окружение для команд проекта: без переменных, которые добавил pnpm деплоера.
 * @returns {NodeJS.ProcessEnv}
 */
export const buildProjectEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(npm_|INIT_CWD$)/i.test(name)),
  );

/**
 * @callback RunCommand
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd: string, env?: Record<string, string>, timeoutMs?: number, title?: string}} options `title` — имя команды в ошибке
 * @returns {Promise<string>} stdout без крайних пробелов
 */

/**
 * Выполняет команду. При ошибке бросает DeployError без вывода команды.
 * @type {RunCommand}
 */
export const runCommand = (
  command,
  args,
  { cwd, env, timeoutMs = DEFAULT_TIMEOUT_MS, title = `${command} ${args[0]}` },
) =>
  new Promise((resolve, reject) => {
    const options = {
      cwd,
      env: { ...buildProjectEnv(), ...env },
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER,
    };
    execFile(command, args, options, (err, stdout) => {
      if (!err) {
        resolve(stdout.trim());
        return;
      }
      reject(new DeployError(`${title} ${err.killed ? 'timed out' : 'failed'}`));
    });
  });
