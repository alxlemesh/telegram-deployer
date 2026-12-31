import { Messenger } from './messenger.js';
import { DeployError } from './run-command.js';

/**
 * @import TelegramBot from 'node-telegram-bot-api'
 * @import { CallbackQuery, InlineKeyboardButton, Message } from 'node-telegram-bot-api'
 * @import { AppLog } from './app-log.js'
 * @import { AppExit } from './app-process.js'
 * @import { Deployer, StopMode } from './deployer.js'
 * @import { MessageRef, View } from './messenger.js'
 */

/** @typedef {'restart' | 'stop'} Plan */
/** @typedef {(step: string) => void} OnStep */

const BRANCHES_SHOWN = 12;
const POLL_MS = 60_000;
const LOG_TAIL = 3000;
const LOG_FILE_TAIL = 10 * 1024 * 1024;

/**
 * @param {number} ms
 * @returns {string}
 */
const formatDuration = (ms) => {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return minutes > 0 ? `${minutes}m` : `${seconds}s`;
};

/** Панель проекта в Telegram: одно сообщение с inline-кнопками, одна операция за раз. */
export class ControlPanel {
  #bot;
  #messenger;
  #name;
  #deployer;
  #log;
  #chatIds;
  #commands;
  /** Кнопки прошлого запуска деплоера не действуют: их нажатие могло ждать в очереди Telegram */
  #session = Date.now().toString(36);
  #startTime = Math.floor(Date.now() / 1000);
  /** @type {string | null} */
  #job = null;
  /** @type {string[]} */
  #branches = [];
  /** @type {{id: number, plan: Plan} | null} */
  #pending = null;
  #nextId = 1;
  /** @type {string | null} */
  #announcedSha = null;

  /**
   * @param {Object} param
   * @param {Pick<TelegramBot, 'on' | 'sendMessage' | 'editMessageText' | 'answerCallbackQuery' | 'sendDocument'>} param.bot
   * @param {string} param.name
   * @param {Pick<Deployer, keyof Deployer>} param.deployer
   * @param {Pick<AppLog, 'readTail'>} param.log
   * @param {readonly number[]} param.chatIds чаты, все участники которых управляют проектом
   * @param {readonly string[]} param.commands команды, которые открывают панель
   */
  constructor({ bot, name, deployer, log, chatIds, commands }) {
    this.#bot = bot;
    this.#messenger = new Messenger({ bot });
    this.#name = name;
    this.#deployer = deployer;
    this.#log = log;
    this.#chatIds = chatIds;
    this.#commands = commands;
  }

  start() {
    this.#bot.on('message', this.handleMessage);
    this.#bot.on('callback_query', this.handleCallbackQuery);
    setInterval(() => void this.announceUpdate(), POLL_MS);
    void this.announceUpdate();
  }

  /**
   * Открывает панель по команде из конфига.
   * @param {Message} message
   */
  handleMessage = async (message) => {
    if (!this.#chatIds.includes(message.chat.id)) return;
    if (message.date < this.#startTime) return;
    // В группе Telegram дописывает имя бота: /deploy@name_bot
    const [command] = (message.text ?? '').split('@');
    if (!this.#commands.includes(command)) return;
    const view = this.#job
      ? this.#buildProgress(this.#job)
      : await this.#perform('home', '', () => {});
    await this.#messenger.send(message.chat.id, view);
  };

  /**
   * Выполняет действие кнопки.
   * @param {CallbackQuery} query
   */
  handleCallbackQuery = async (query) => {
    if (!query.message || !this.#chatIds.includes(query.message.chat.id)) {
      await this.#messenger.answer(query, 'Unauthorized');
      return;
    }
    const [session, action, arg = ''] = (query.data ?? '').split(':');
    if (session !== this.#session) {
      await this.#messenger.answer(query, `This panel is old. Send ${this.#commands[0]}`);
      return;
    }
    /** @type {MessageRef} */
    const message = { chatId: query.message.chat.id, messageId: query.message.message_id };
    if (action === 'force') {
      this.#deployer.forceStop();
      await this.#messenger.answer(query, 'Stopping now');
      return;
    }
    if (action === 'cancel') {
      this.#deployer.cancelWait();
      await this.#messenger.answer(query, 'Cancelled');
      return;
    }
    if (action === 'file') {
      await this.#messenger.answer(query);
      const text = (await this.#log.readTail(LOG_FILE_TAIL)) || 'The log is empty';
      await this.#messenger.sendFile(message.chatId, `${this.#name}.log`, text);
      return;
    }
    if (this.#job) {
      await this.#messenger.answer(query, `Busy: ${this.#job}`);
      return;
    }
    // Занять до первого await: второе нажатие не должно начать вторую операцию
    this.#job = 'Working';
    try {
      await this.#messenger.answer(query);
      const view = await this.#perform(action, arg, (step) => {
        this.#job = step;
        void this.#messenger.edit(message, this.#buildProgress(step));
      });
      await this.#messenger.edit(message, view);
    } finally {
      this.#job = null;
    }
  };

  /** Сообщает о новых коммитах текущей ветки, один раз на коммит. */
  announceUpdate = async () => {
    if (this.#job) return;
    try {
      const { update, version } = await this.#deployer.readStatus();
      if (!update || update.sha === this.#announcedSha || this.#job) return;
      this.#announcedSha = update.sha;
      await this.notify(`🆕 ${this.#name}: ${update.count} new commit(s) on ${version.branch}`, [
        [this.#button(`⬆️ Update ${version.branch}`, 'update')],
        [this.#button('🎛 Panel', 'home')],
      ]);
    } catch {
      // Следующая минута повторит попытку
    }
  };

  /**
   * Сообщает о выходе приложения, которого деплоер не вызывал.
   * @param {AppExit} exit
   */
  announceExit = ({ reason, uptimeMs }) =>
    this.notify(
      `💥 ${this.#name} stopped by itself\nReason: ${reason}\nUptime: ${formatDuration(uptimeMs)}`,
      [[this.#button('▶️ Start', 'start'), this.#button('📄 Logs', 'logs')]],
    );

  /**
   * Отправляет сообщение во все чаты.
   * @param {string} text
   * @param {InlineKeyboardButton[][]} [buttons]
   */
  async notify(text, buttons = [[this.#button('🎛 Panel', 'home')]]) {
    await Promise.all(this.#chatIds.map((id) => this.#messenger.send(id, { text, buttons })));
  }

  /**
   * Выполняет действие. Не бросает: деплоер — единственный пульт, сбой надо показать, а не упасть
   * посреди замены версии.
   * @param {string} action
   * @param {string} arg
   * @param {OnStep} onStep
   * @returns {Promise<View>}
   */
  async #perform(action, arg, onStep) {
    try {
      return await this.#route(action, arg, onStep);
    } catch (err) {
      const reason = err instanceof DeployError ? err.message : 'The action failed';
      const buttons = [[this.#button('⬅️ Back', 'home'), this.#button('📄 Logs', 'logs')]];
      return { text: `${this.#name}\n❌ ${reason}`, buttons };
    }
  }

  /**
   * @param {string} action
   * @param {string} arg
   * @param {OnStep} onStep
   * @returns {Promise<View>}
   */
  async #route(action, arg, onStep) {
    if (action === 'update') {
      const { version } = await this.#deployer.readStatus();
      return this.#updateTo(version.branch, onStep);
    }
    if (action === 'select') return this.#buildBranches();
    if (action === 'branch') return this.#updateTo(this.#branches[Number(arg)], onStep);
    if (action === 'restart') return this.#buildStopChoice('restart');
    if (action === 'stop') return this.#buildStopChoice('stop');
    if (action === 'logs') return this.#buildLogs();
    if (action === 'start') {
      await this.#deployer.start(onStep);
      return this.#buildHome('✅ Started');
    }
    if (action === 'idle' || action === 'now') {
      const pending = this.#pending;
      this.#pending = null;
      if (pending?.id !== Number(arg)) return this.#buildHome('This choice is old.');
      return this.#buildHome(await this.#execute(pending.plan, action, onStep));
    }
    return this.#buildHome();
  }

  /**
   * @param {Plan} plan
   * @param {StopMode} mode
   * @param {OnStep} onStep
   * @returns {Promise<string>} результат для панели
   */
  async #execute(plan, mode, onStep) {
    await this.#deployer.stop(mode, onStep);
    if (plan === 'stop') return '⏹ Stopped';
    await this.#deployer.start(onStep);
    return '✅ Started';
  }

  /**
   * Проверяет последний коммит ветки и сразу ставит его. Если приложение сообщает о своей
   * занятости, сначала ждёт, пока оно освободится.
   * @param {string} branch
   * @param {OnStep} onStep
   * @returns {Promise<View>}
   */
  async #updateTo(branch, onStep) {
    const target = await this.#deployer.check(branch, (step) =>
      onStep(`Checking ${branch}: ${step}`),
    );
    const mode = (await this.#deployer.readActivity()) ? 'idle' : 'now';
    await this.#deployer.replace(target, mode, onStep);
    const { addedCount, removedCount, commits } = target;
    const summary = [`✅ Updated and started: +${addedCount} −${removedCount} commits`, ...commits];
    return this.#buildHome(summary.join('\n'));
  }

  /**
   * @param {string} step
   * @returns {View}
   */
  #buildProgress(step) {
    const wait = [this.#button('⚡ Stop now', 'force'), this.#button('✖️ Cancel', 'cancel')];
    return {
      text: `${this.#name}\n⚙️ ${step}…`,
      buttons: step.startsWith('Waiting') ? [wait] : [],
    };
  }

  /**
   * @param {string} [notice]
   * @returns {Promise<View>}
   */
  async #buildHome(notice) {
    const { app, version, update, isOffline, activity } = await this.#deployer.readStatus();
    const lines = notice ? [notice, ''] : [];
    const state = app
      ? `🟢 Running · up ${formatDuration(Date.now() - app.startedAt)}`
      : '🔴 Stopped';
    lines.push(this.#name, state, `${version.branch} @ ${version.sha.slice(0, 8)}`);

    if (activity) lines.splice(-1, 0, activity.isBusy ? '⏳ In progress' : '💤 Idle');

    const buttons = [];
    if (update) {
      lines.push(`🆕 ${update.count} new commit(s)`);
      buttons.push([this.#button(`⬆️ Update ${version.branch}`, 'update')]);
    }
    if (isOffline) lines.push('⚠️ No access to GitHub');
    buttons.push(
      app
        ? [this.#button('🔄 Restart', 'restart'), this.#button('⏹ Stop', 'stop')]
        : [this.#button('▶️ Start', 'start')],
      [this.#button('🌿 Select branch', 'select'), this.#button('📄 Logs', 'logs')],
      [this.#button('🔃 Refresh', 'home')],
    );
    return { text: lines.join('\n'), buttons };
  }

  /** @returns {Promise<View>} */
  async #buildLogs() {
    const output = await this.#log.readTail(LOG_TAIL);
    return {
      text: `📄 ${this.#name}\n\n${output || 'The log is empty'}`,
      buttons: [
        [this.#button('🔃 Refresh', 'logs'), this.#button('💾 File', 'file')],
        [this.#button('⬅️ Back', 'home')],
      ],
    };
  }

  /** @returns {Promise<View>} */
  async #buildBranches() {
    const { version } = await this.#deployer.readStatus();
    const branches = await this.#deployer.listBranches(BRANCHES_SHOWN);
    this.#branches = branches.map(({ name }) => name);
    const buttons = branches.map(({ name, age }, index) => [
      this.#button(`${name === version.branch ? '● ' : ''}${name} · ${age}`, `branch:${index}`),
    ]);
    buttons.push([this.#button('✖️ Cancel', 'home')]);
    return { text: `${this.#name}\n🌿 Select a branch to start its latest commit`, buttons };
  }

  /**
   * Спрашивает, как остановить приложение. Этот выбор — подтверждение операции.
   * @param {Plan} plan
   * @returns {Promise<View>}
   */
  async #buildStopChoice(plan) {
    const id = this.#nextId++;
    this.#pending = { id, plan };
    const lines = [this.#name, plan === 'restart' ? '🔄 Restart the app?' : '⏹ Stop the app?'];
    const isStart = !this.#deployer.app && plan !== 'stop';
    const choice = [this.#button(isStart ? '▶️ Start' : '⚡ Stop now', `now:${id}`)];
    const activity = await this.#deployer.readActivity();
    if (activity) {
      choice.unshift(this.#button('⏳ Wait until idle', `idle:${id}`));
      lines.push('', activity.isBusy ? '⏳ The app is in progress' : '💤 The app is idle');
    }
    return { text: lines.join('\n'), buttons: [choice, [this.#button('✖️ Cancel', 'home')]] };
  }

  /**
   * @param {string} text
   * @param {string} action
   * @returns {InlineKeyboardButton}
   */
  #button(text, action) {
    // eslint-disable-next-line camelcase
    return { text, callback_data: `${this.#session}:${action}` };
  }
}
