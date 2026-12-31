import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import TelegramBot from 'node-telegram-bot-api';
import { AppLog } from './app-log.js';
import { AppProcess } from './app-process.js';
import { loadConfig } from './config.js';
import { ControlPanel } from './control-panel.js';
import { Deployer } from './deployer.js';
import { Repository } from './repository.js';
import { runCommand as run } from './run-command.js';

const ROTATE_MS = 60_000;

if (process.platform !== 'linux') throw new Error('The deployer works only on Linux');
const { telegram, project } = loadConfig(resolve('config.json'));
const { name, dir, mainBranch, installCommand, checkCommands, discardChanges } = project;
if (!existsSync(join(dir, '.git'))) throw new Error(`${dir} is not a git repository`);
const stateDir = resolve('data');
mkdirSync(stateDir, { recursive: true });

const log = new AppLog(join(stateDir, 'app.log'));
const appProcess = new AppProcess({
  project,
  log,
  statePath: join(stateDir, 'process.json'),
});
const deployer = new Deployer({
  repository: new Repository({
    liveDir: dir,
    checkDir: `${dir}-check`,
    installCommand,
    checkCommands,
    discardChanges,
    run,
  }),
  appProcess,
  mainBranch,
  statePath: join(stateDir, 'branch.json'),
});
const bot = new TelegramBot(telegram.token, { polling: true });
// Без обработчика библиотека сама печатает ошибку; опрос она повторит
bot.on('polling_error', () => {});
const panel = new ControlPanel({
  bot,
  name,
  deployer,
  log,
  userIds: telegram.userIds,
  commands: telegram.commands,
});

appProcess.onUnexpectedExit(panel.announceExit);
const isAdopted = await appProcess.adopt();
setInterval(async () => {
  try {
    // Метки до обрезки файла надо успеть прочитать
    await appProcess.readActivity();
    await log.rotate();
  } catch {
    // Следующая минута повторит попытку
  }
}, ROTATE_MS);

let isStopping = false;
/** @param {NodeJS.Signals} signal */
const shutdown = async (signal) => {
  if (isStopping) return;
  isStopping = true;
  const wasRunning = appProcess.app !== null;
  await appProcess.close();
  await panel.notify(
    `🛑 Deployer of ${name} got ${signal} and exits.${wasRunning ? ' The app is stopped.' : ''}`,
    [],
  );
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);

panel.start();
console.log(`Deployer of ${name} started`);
await panel.notify(
  `🎛 Deployer of ${name} started. The app ${isAdopted ? 'still runs' : 'is stopped'}.`,
);
