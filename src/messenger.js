/* eslint-disable camelcase */
/**
 * @import TelegramBot from 'node-telegram-bot-api'
 * @import { CallbackQuery, InlineKeyboardButton } from 'node-telegram-bot-api'
 */

/**
 * @typedef {Object} View
 * @property {string} text
 * @property {InlineKeyboardButton[][]} buttons
 */

/** @typedef {{chatId: number, messageId: number}} MessageRef */

const MAX_TEXT = 3900;
const MAX_ANSWER = 190;

/** Отправляет и меняет сообщения с кнопками. Ошибки Telegram не бросает: показать их негде. */
export class Messenger {
  #bot;
  /** @type {Promise<void>} */
  #editing = Promise.resolve();

  /**
   * @param {Object} param
   * @param {Pick<TelegramBot, 'sendMessage' | 'editMessageText' | 'answerCallbackQuery' | 'sendDocument'>} param.bot
   */
  constructor({ bot }) {
    this.#bot = bot;
  }

  /**
   * @param {number} chatId
   * @param {View} view
   */
  async send(chatId, { text, buttons }) {
    try {
      await this.#bot.sendMessage(chatId, text.slice(0, MAX_TEXT), {
        reply_markup: { inline_keyboard: buttons },
      });
    } catch {
      // Оператор откроет панель снова
    }
  }

  /**
   * Меняет сообщение по порядку вызовов: иначе запоздавший шаг затёр бы итог.
   * Если правка не прошла, шлёт новое сообщение, чтобы итог не потерялся.
   * @param {MessageRef} message
   * @param {View} view
   * @returns {Promise<void>}
   */
  edit({ chatId, messageId }, view) {
    this.#editing = this.#editing.then(async () => {
      try {
        await this.#bot.editMessageText(view.text.slice(0, MAX_TEXT), {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: { inline_keyboard: view.buttons },
        });
      } catch (err) {
        if (String(err.message).includes('message is not modified')) return;
        await this.send(chatId, view);
      }
    });
    return this.#editing;
  }

  /**
   * @param {number} chatId
   * @param {string} filename
   * @param {string} text
   */
  async sendFile(chatId, filename, text) {
    try {
      const options = { filename, contentType: 'text/plain' };
      await this.#bot.sendDocument(chatId, Buffer.from(text), {}, options);
    } catch {
      // Оператор повторит нажатие
    }
  }

  /**
   * @param {CallbackQuery} query
   * @param {string} [text]
   */
  async answer(query, text) {
    try {
      await this.#bot.answerCallbackQuery(query.id, { text: text?.slice(0, MAX_ANSWER) });
    } catch {
      // Ответ устарел: на действие кнопки он не влияет
    }
  }
}
