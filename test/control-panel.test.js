/* eslint-disable camelcase */
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { ControlPanel } from '../src/control-panel.js';
import { DeployError } from '../src/run-command.js';

const CHAT = -100;
const SHA = 'a'.repeat(40);

const createPanel = () => {
  /** @type {{text: string, buttons: any[]}[]} */
  const views = [];
  const show = (/** @type {string} */ text, /** @type {any} */ options) => {
    views.push({ text, buttons: options.reply_markup.inline_keyboard.flat() });
    return Promise.resolve({ message_id: 1 });
  };
  const bot = {
    on: mock.fn(),
    sendMessage: mock.fn((_chatId, text, options) => show(text, options)),
    editMessageText: mock.fn((text, options) => show(text, options)),
    sendDocument: mock.fn(async () => ({})),
    answerCallbackQuery: mock.fn(async () => true),
  };
  const status = {
    app: { pid: 1, startedAt: Date.now() },
    version: { branch: 'main', sha: SHA },
    update: { sha: 'b'.repeat(40), count: 2 },
    isOffline: false,
    activity: { isBusy: true, since: 0 },
  };
  const deployer = {
    readStatus: mock.fn(async () => status),
    app: status.app,
    readActivity: mock.fn(
      /** @returns {Promise<typeof status.activity | null>} */ async () => status.activity,
    ),
    listBranches: mock.fn(async () => [{ name: 'feature', sha: SHA, age: '1 hour ago' }]),
    check: mock.fn(async (branch) => ({
      branch,
      sha: 'b'.repeat(40),
      commits: ['bbb new'],
      addedCount: 2,
      removedCount: 0,
    })),
    replace: mock.fn(async () => true),
    stop: mock.fn(async () => {}),
    start: mock.fn(async () => true),
    forceStop: mock.fn(),
    cancelWait: mock.fn(),
  };
  const panel = new ControlPanel({
    bot: /** @type {any} */ (bot),
    name: 'app',
    deployer: /** @type {any} */ (deployer),
    log: { readTail: async () => 'last line' },
    chatIds: [CHAT],
    commands: ['/panel'],
  });
  const open = (from = CHAT, text = '/panel') =>
    panel.handleMessage(
      /** @type {any} */ ({
        from: { id: from },
        chat: { id: from },
        text,
        date: Math.floor(Date.now() / 1000) + 1,
      }),
    );
  const press = (/** @type {string} */ data, from = CHAT) =>
    panel.handleCallbackQuery(
      /** @type {any} */ ({
        id: 'q',
        from: { id: from },
        data,
        message: { chat: { id: from }, message_id: 1 },
      }),
    );
  /** Нажимает кнопку последнего вида по тексту. */
  const click = (/** @type {string} */ label) => {
    const button = views.at(-1)?.buttons.find(({ text }) => text.includes(label));
    assert.ok(button, `no button "${label}"`);
    return press(button.callback_data);
  };
  return { bot, deployer, panel, views, open, press, click };
};

describe('ControlPanel', () => {
  it('updates the current branch with one tap and waits for a busy app', async () => {
    const { deployer, views, open, click } = createPanel();
    await open();
    assert.match(views[0].text, /app\n🟢 Running[\s\S]*main @ aaaaaaaa[\s\S]*2 new commit/);
    await click('Update main');
    assert.equal(deployer.check.mock.calls[0].arguments[0], 'main');
    const [target, mode] = /** @type {any[]} */ (deployer.replace.mock.calls[0].arguments);
    assert.equal(target.branch, 'main');
    assert.equal(mode, 'idle');
    assert.match(
      /** @type {any} */ (views.at(-1)).text,
      /Updated and started: \+2 −0 commits\nbbb new/,
    );
  });

  it('restarts at once if the app does not report its activity', async () => {
    const { deployer, open, click } = createPanel();
    deployer.readActivity.mock.mockImplementation(async () => null);
    await open();
    await click('Update main');
    assert.equal(/** @type {any[]} */ (deployer.replace.mock.calls[0].arguments)[1], 'now');
  });

  it('shows the running step in a new panel and cancels the wait', async () => {
    const { deployer, views, open, click } = createPanel();
    deployer.replace.mock.mockImplementation(
      /** @type {any} */ (
        (/** @type {any} */ _target, /** @type {any} */ _mode, /** @type {any} */ onStep) => {
          onStep('Waiting until the app is idle');
          return new Promise(() => {});
        }
      ),
    );
    await open();
    void click('Update main');
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    await open();
    assert.match(/** @type {any} */ (views.at(-1)).text, /Waiting until the app is idle/);
    await click('Cancel');
    assert.equal(deployer.cancelWait.mock.callCount(), 1);
  });

  it('checks the selected branch', async () => {
    const { deployer, open, click } = createPanel();
    await open();
    await click('Select branch');
    await click('feature');
    assert.equal(deployer.check.mock.calls[0].arguments[0], 'feature');
  });

  it('ignores other chats', async () => {
    const { bot, deployer, views, open, press } = createPanel();
    await open(8);
    assert.equal(bot.sendMessage.mock.callCount(), 0);
    await open();
    await press(views[0].buttons[0].callback_data, 8);
    assert.equal(deployer.check.mock.callCount(), 0);
  });

  it('ignores the buttons of a previous deployer run and a used choice', async () => {
    const { deployer, views, open, press, click } = createPanel();
    await press('old:start');
    assert.equal(deployer.start.mock.callCount(), 0);
    await open();
    await click('Stop');
    const choice = views.at(-1)?.buttons.find(({ text }) => text.includes('Stop now'));
    await press(choice.callback_data);
    await press(choice.callback_data);
    assert.equal(deployer.stop.mock.callCount(), 1);
  });

  it('runs one operation at a time and passes the forced stop through', async () => {
    const { deployer, views, open, press, click } = createPanel();
    /** @type {() => void} */
    let finish = () => {};
    deployer.stop.mock.mockImplementation(
      /** @type {any} */ (
        (/** @type {any} */ _mode, /** @type {any} */ onStep) => {
          onStep('Waiting until the app is idle');
          return new Promise((resolve) => {
            finish = () => resolve(undefined);
          });
        }
      ),
    );
    await open();
    const [update] = /** @type {any} */ (views.at(-1)).buttons;
    await click('Stop');
    const stopping = click('Wait until idle');
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    await press(update.callback_data);
    assert.equal(deployer.check.mock.callCount(), 0);
    await click('Stop now');
    assert.equal(deployer.forceStop.mock.callCount(), 1);
    finish();
    await stopping;
    assert.match(/** @type {any} */ (views.at(-1)).text, /Stopped/);
  });

  it('shows the error of a failed operation', async () => {
    const { deployer, views, open, click } = createPanel();
    deployer.check.mock.mockImplementation(async () => {
      throw new DeployError('pnpm test failed');
    });
    await open();
    await click('Update main');
    assert.match(/** @type {any} */ (views.at(-1)).text, /❌ pnpm test failed/);
  });

  it('hides the details of an unknown error', async () => {
    const { deployer, views, open, click } = createPanel();
    deployer.check.mock.mockImplementation(async () => {
      throw new Error('secret details');
    });
    await open();
    await click('Update main');
    assert.equal(/** @type {any} */ (views.at(-1)).text, 'app\n❌ The action failed');
  });

  it('opens only by the command from the config', async () => {
    const { views, open } = createPanel();
    await open(CHAT, '/bot');
    assert.equal(views.length, 0);
    await open(CHAT, '/panel@my_bot');
    assert.match(views[0].text, /⏳ In progress/);
  });

  it('announces new commits once', async () => {
    const { bot, views, panel } = createPanel();
    await panel.announceUpdate();
    await panel.announceUpdate();
    assert.equal(bot.sendMessage.mock.callCount(), 1);
    assert.match(views[0].text, /app: 2 new commit\(s\) on main/);
  });

  it('shows the logs and sends them as a file', async () => {
    const { bot, views, open, click } = createPanel();
    await open();
    await click('Logs');
    assert.match(/** @type {any} */ (views.at(-1)).text, /last line/);
    await click('File');
    assert.equal(bot.sendDocument.mock.callCount(), 1);
  });

  it('reports an unexpected exit with a start button', async () => {
    const { deployer, panel, views, click } = createPanel();
    await panel.announceExit({ reason: 'SIGTERM', uptimeMs: 90_000 });
    assert.match(views[0].text, /app stopped by itself\nReason: SIGTERM\nUptime: 1m$/);
    await click('Start');
    assert.equal(deployer.start.mock.callCount(), 1);
  });
});
