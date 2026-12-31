import { readFileSync, realpathSync } from 'node:fs';
import { z } from 'zod';

const command = z.string().trim().min(1);

const configSchema = z.strictObject({
  telegram: z.strictObject({
    token: z.string().min(1),
    // У групп id отрицательный
    chatIds: z.array(z.int()).min(1),
    commands: z.array(z.string().startsWith('/')).min(1).default(['/deploy']),
  }),
  project: z.strictObject({
    name: z.string().min(1),
    dir: z.string().startsWith('/'),
    mainBranch: z.string().min(1).default('main'),
    startCommand: command,
    installCommand: command.nullable().default(null),
    checkCommands: z.array(command).default([]),
    stopTimeoutSec: z.number().positive().default(20),
    busyText: z.string().min(1).default('[deployer] busy'),
    idleText: z.string().min(1).default('[deployer] idle'),
    discardChanges: z.array(z.string().min(1)).default(['pnpm-lock.yaml']),
    blockedBy: z.array(z.string().min(1)).default([]),
  }),
});

/** @typedef {z.infer<typeof configSchema>} Config */
/** @typedef {Config['project']} Project поля описаны в README */

/**
 * @param {unknown} raw
 * @returns {Config}
 */
export const parseConfig = (raw) => configSchema.parse(raw);

/**
 * Читает конфиг. Бросает, если он неверен или папки проекта нет.
 * @param {string} path
 * @returns {Config}
 */
export const loadConfig = (path) => {
  const { telegram, project } = parseConfig(JSON.parse(readFileSync(path, 'utf8')));
  return { telegram, project: { ...project, dir: realpathSync(project.dir) } };
};
