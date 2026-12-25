'use strict';
/*
 * Helper by Teiker — Telegram bot for 24/7 hosting (long polling, no dependencies).
 * Required env: BOT_TOKEN
 * Optional env: PORT (default 3000), ADMIN_CHAT_ID, DATA_FILE
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const TOKEN = String(process.env.BOT_TOKEN || '').trim();
const OWNER_ENV = String(process.env.ADMIN_CHAT_ID || process.env.OWNER_CHAT_ID || '').trim();
const PORT = Number(process.env.PORT) || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const API = `https://api.telegram.org/bot${TOKEN}`;

if (!TOKEN) {
  console.error('BOT_TOKEN is required');
  process.exit(1);
}

let db = {
  ownerChatId: OWNER_ENV ? Number(OWNER_ENV) : null,
  links: {},
  keys: {},
  timers: [],
  feedback: {},
  restart: {},
};

function load() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      db = {
        ownerChatId: raw.ownerChatId || db.ownerChatId,
        links: raw.links || {},
        keys: raw.keys || {},
        timers: Array.isArray(raw.timers) ? raw.timers : [],
        feedback: raw.feedback || {},
        restart: raw.restart || {},
      };
    }
  } catch (err) {
    console.error('[data] load failed:', err.message);
  }
}
function save() {
  try {
    const dir = path.dirname(DATA_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
  } catch (err) {
    console.error('[data] save failed:', err.message);
  }
}
load();

function newKey() { return crypto.randomBytes(24).toString('hex'); }
function keySig(chatId) {
  return crypto.createHmac('sha256', TOKEN).update('helper-chat:' + chatId).digest('hex').slice(0, 24);
}
function makeApiKey(chatId) {
  return `${chatId}.${keySig(chatId)}`;
}
function parseApiKey(key) {
  const raw = String(key || '');
  const i = raw.indexOf('.');
  if (i <= 0) return null;
  const id = raw.slice(0, i);
  const sig = raw.slice(i + 1);
  if (!/^-?\d+$/.test(id)) return null;
  const expected = keySig(id);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  return Number(id);
}
function tag(user) {
  return user && user.username ? '@' + user.username : 'id ' + (user && user.id);
}
function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function clip(s, max) {
  const v = String(s == null ? '' : s).trim();
  return v.length > max ? v.slice(0, Math.max(1, max - 1)).trimEnd() + '…' : v;
}
function clipPlain(s, max) {
  return clip(String(s == null ? '' : s).replace(/\s+/g, ' '), max);
}

const BANNER_URL = 'https://raw.githubusercontent.com/Teikereu/helper-telegram-bot/main/banner.png';
const MSK_OFFSET = 3 * 3600 * 1000;
const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

function pad2(n) { return String(n).padStart(2, '0'); }
function mskParts(ts) {
  const d = new Date(Number(ts) + MSK_OFFSET);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, day: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes() };
}
function fmtShort(ts) {
  const p = mskParts(ts);
  return `${pad2(p.day)}.${pad2(p.mo)} · ${pad2(p.h)}:${pad2(p.mi)} МСК`;
}
function fmtDate(ts, withYear) {
  const p = mskParts(ts);
  return `${p.day} ${MONTHS[p.mo - 1]}${withYear ? ' ' + p.y : ''}`;
}
function nextRestartAt(now = Date.now()) {
  const p = mskParts(now);
  let target = Date.UTC(p.y, p.mo - 1, p.day, 7, 0, 0) - MSK_OFFSET;
  if (target <= now) target += 24 * 3600 * 1000;
  return target;
}
function fmtDuration(ms) {
  const total = Math.max(0, Math.ceil(Number(ms) / 60000));
  if (total <= 0) return 'меньше минуты';
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}
function restartInText() { return fmtDuration(nextRestartAt() - Date.now()); }
function bar(ratio, width = 10) {
  const r = Math.min(1, Math.max(0, Number(ratio) || 0));
  const filled = Math.round(r * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}
function activeTimers(chatId) {
  return db.timers.filter((t) => t.chatId === chatId && !t.notified).sort((a, b) => a.endAt - b.endAt);
}
function isLinked(chatId) {
  if (db.keys[makeApiKey(chatId)]) return true;
  return Object.values(db.keys).some((k) => k.chatId === chatId);
}
function connectedChats() {
  const ids = new Set();
  if (db.ownerChatId) ids.add(db.ownerChatId);
  for (const k of Object.values(db.keys)) if (k.chatId) ids.add(k.chatId);
  return ids.size;
}
function timerKey(id) {
  const s = String(id || '');
  if (/^[A-Za-z0-9_.:-]{1,48}$/.test(s)) return s;
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}
function timerProgress(t, now) {
  const start = Number(t.createdAt);
  const end = Number(t.endAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const ratio = Math.min(1, Math.max(0, (now - start) / (end - start)));
  return { ratio, pct: Math.round(ratio * 100) };
}

function navKeyboard(refreshCallback) {
  return {
    inline_keyboard: [[
      { text: '🔄 Обновить', callback_data: refreshCallback },
      { text: '🏠 Меню', callback_data: 'menu' },
    ]],
  };
}
function menuKeyboard() {
  return { inline_keyboard: [[{ text: '🏠 Меню', callback_data: 'menu' }]] };
}
function mainMenu(chatId) {
  const count = chatId ? activeTimers(chatId).length : 0;
  return {
    inline_keyboard: [
      [{ text: '📊 Статус', callback_data: 'status' }, { text: '⏰ До рестарта', callback_data: 'restart' }],
      [{ text: count ? `⏳ Таймеры · ${count}` : '⏳ Таймеры', callback_data: 'timers' }, { text: '📚 Правила', callback_data: 'rules' }],
      [{ text: '✉️ Обратная связь', callback_data: 'feedback' }, { text: 'ℹ️ Помощь', callback_data: 'help' }],
    ],
  };
}
function timersKeyboard(chatId) {
  const rows = activeTimers(chatId).slice(0, 8).map((t) => ([{
    text: '❌ ' + clipPlain(t.title || 'Таймер', 28),
    callback_data: 'tc:' + timerKey(t.id),
  }]));
  rows.push([{ text: '🔄 Обновить', callback_data: 'timers' }, { text: '🏠 Меню', callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}
function rulesKeyboard() {
  return {
    inline_keyboard: [[
      { text: '📚 Правила', callback_data: 'rules' },
      { text: '🏠 Меню', callback_data: 'menu' },
    ]],
  };
}
function helpKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '✉️ Обратная связь', callback_data: 'feedback' }, { text: '📚 Правила', callback_data: 'rules' }],
      [{ text: '🏠 Меню', callback_data: 'menu' }],
    ],
  };
}

function menuText(chatId, withHeader = true) {
  const owner = chatId === db.ownerChatId;
  const linked = isLinked(chatId);
  const count = activeTimers(chatId).length;
  const lines = [];
  if (withHeader) {
    lines.push(
      '💜 <b>HELPER BY TEIKER</b>',
      '<i>Твой помощник на сервере «Россия Онлайн»</i>',
      '',
      '<blockquote>Слежу за сервером 24/7 и присылаю важное прямо в Telegram.</blockquote>',
      '',
    );
  }
  if (owner) lines.push('👑 <b>Ты — владелец бота</b>');
  lines.push(
    linked ? '✅ <b>Приложение подключено</b>' : '🔗 <b>Приложение не подключено</b>',
    `🟢 Онлайн · до рестарта <b>${esc(restartInText())}</b>`,
    `⏳ Твоих активных таймеров: <b>${count}</b>`,
    '',
    '<b>Что я умею</b>',
    '⏰ Предупреждаю о рестарте в <b>07:00 МСК</b>',
    '⏳ Напоминаю о завершении наказаний и колеса',
    '📚 Помогаю найти пункт правил',
    '✉️ Передаю сообщения владельцу',
  );
  if (!linked) lines.push('', '<i>Подключение: Helper by Teiker → Настройки → Telegram</i>');
  if (!withHeader) lines.push('', '<i>Выбери действие кнопками ниже.</i>');
  return lines.join('\n');
}
function linkedText() {
  return [
    '✅ <b>Telegram подключён</b>',
    '<blockquote>Helper by Teiker теперь на связи — уведомления будут приходить сюда.</blockquote>',
    '',
    '<b>Что будет приходить</b>',
    '⏰ Рестарты сервера · 06:50 и 07:00 МСК',
    '⏳ Завершение таймеров наказаний и колеса',
    '✉️ Ответы на обращения',
    '',
    '<i>Управление — кнопками ниже.</i>',
  ].join('\n');
}
function statusText(chatId) {
  const now = Date.now();
  return [
    '📊 <b>Статус · Helper by Teiker</b>',
    '<blockquote>Сервис работает в штатном режиме.</blockquote>',
    '',
    '🟢 <b>Бот онлайн</b>',
    `🕒 Сейчас: <b>${esc(fmtShort(now))}</b>`,
    '',
    '<b>Рестарт сервера</b>',
    '🕖 Ежедневно в <b>07:00 МСК</b>',
    `⏳ До следующего: <b>${esc(restartInText())}</b>`,
    '',
    '<b>Активность</b>',
    `⏳ Твоих таймеров: <b>${activeTimers(chatId).length}</b>`,
    `📱 Подключено чатов: <b>${connectedChats()}</b>`,
  ].join('\n');
}
function restartText() {
  const now = Date.now();
  const target = nextRestartAt(now);
  const prev = target - 24 * 3600 * 1000;
  const ratio = Math.min(1, Math.max(0, (now - prev) / (target - prev)));
  const withYear = mskParts(target).y !== mskParts(now).y;
  return [
    '⏰ <b>До рестарта сервера</b>',
    '<blockquote>Плановый рестарт — каждый день в <b>07:00 МСК</b>.</blockquote>',
    '',
    '🗓 <b>Ближайший рестарт</b>',
    `${esc(fmtDate(target, withYear))}, <b>07:00 МСК</b>`,
    `⏳ Через <b>${esc(fmtDuration(target - now))}</b>`,
    '',
    `<code>${bar(ratio, 14)}</code>  <b>${Math.round(ratio * 100)}%</b>`,
    '',
    '<i>Напоминания придут в 06:50 и 07:00 МСК.</i>',
  ].join('\n');
}
function helpText() {
  return [
    'ℹ️ <b>Помощь · Helper by Teiker</b>',
    '<blockquote>Всё, что нужно знать о боте.</blockquote>',
    '',
    '<b>Команды</b>',
    '<code>/start</code> — главное меню',
    '<code>/status</code> — статус и время до рестарта',
    '<code>/timers</code> — активные таймеры',
    '<code>/cancel ID</code> — отменить таймер',
    '<code>/rules 1.1</code> — найти пункт правил',
    '<code>/id</code> — твой chat ID',
    '',
    '<b>Обратная связь</b>',
    '✉️ Просто напиши сообщение сюда — оно уйдёт владельцу. Ответ придёт реплаем.',
    '',
    '<b>Подключение приложения</b>',
    'Открой Helper by Teiker → Настройки → Telegram → «Подключить Telegram».',
  ].join('\n');
}
function feedbackText(chatId) {
  if (chatId === db.ownerChatId) {
    return [
      '✉️ <b>Обратная связь</b>',
      '<blockquote>Ты владелец бота. Сообщения пользователей приходят сюда — ответь на них реплаем, и ответ уйдёт автору.</blockquote>',
    ].join('\n');
  }
  return [
    '✉️ <b>Обратная связь</b>',
    '<blockquote>Напиши сообщение прямо в этот чат — я передам его владельцу. Ответ придёт сюда реплаем.</blockquote>',
    '',
    '<b>Что можно написать</b>',
    '• идею или пожелание',
    '• баг в приложении или боте',
    '• вопрос по работе Helper by Teiker',
  ].join('\n');
}
function rulesHintText() {
  return [
    '📚 <b>Правила сервера</b>',
    '<blockquote>Введи номер пункта — пришлю полный текст и наказание.</blockquote>',
    '',
    '<b>Как искать</b>',
    '• по номеру: <code>/rules 1.1</code>',
    '• по названию: <code>/rules оскорбление</code>',
  ].join('\n');
}
function timersText(chatId) {
  const my = activeTimers(chatId);
  if (!my.length) {
    return [
      '⏳ <b>Активные таймеры</b>',
      '<blockquote>Сейчас таймеров нет — можно не переживать.</blockquote>',
      '',
      'Запусти таймер наказания или колесо удачи в <b>Helper by Teiker</b> — я напомню, когда время выйдет.',
    ].join('\n');
  }
  const now = Date.now();
  const shown = my.slice(0, 8);
  const blocks = shown.map((t, i) => {
    const pr = timerProgress(t, now);
    const lines = [
      `<b>${i + 1}. ${esc(clip(t.title || 'Таймер', 120))}</b>`,
      `🕒 До <b>${esc(fmtShort(t.endAt))}</b> · осталось <b>${esc(fmtDuration(t.endAt - now))}</b>`,
    ];
    if (pr) lines.push(`<code>${bar(pr.ratio, 10)}</code>  <b>${pr.pct}%</b>`);
    lines.push(`<i>ID:</i> <code>${esc(clip(String(t.id || ''), 48))}</code>`);
    return lines.join('\n');
  });
  const parts = [
    '⏳ <b>Активные таймеры</b>',
    `<blockquote>Уведомлю, когда время выйдет · всего: <b>${my.length}</b></blockquote>`,
    '',
    blocks.join('\n\n'),
  ];
  if (my.length > shown.length) {
    parts.push('', `<i>Показаны первые ${shown.length} из ${my.length}. Остальные можно отменить через <code>/cancel ID</code>.</i>`);
  }
  parts.push('', '<i>Отменить таймер можно кнопкой ниже или командой <code>/cancel ID</code>.</i>');
  return parts.join('\n');
}

async function sendPhotoCard(chatId, caption, keyboard, fallbackText) {
  const photo = await tg('sendPhoto', {
    chat_id: chatId,
    photo: BANNER_URL,
    caption,
    parse_mode: 'HTML',
    reply_markup: keyboard,
  });
  if (!photo || !photo.ok) {
    return tg('sendMessage', {
      chat_id: chatId,
      text: fallbackText || caption,
      parse_mode: 'HTML',
      reply_markup: keyboard,
    });
  }
  return photo;
}
async function sendHtml(chatId, html, keyboard) {
  return tg('sendMessage', {
    chat_id: chatId,
    text: html,
    parse_mode: 'HTML',
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
}
async function sendWelcome(chatId) {
  return sendPhotoCard(chatId, menuText(chatId, false), mainMenu(chatId), menuText(chatId, true));
}
async function sendLinked(chatId) {
  return sendPhotoCard(chatId, linkedText(), mainMenu(chatId));
}

async function tg(method, payload) {
  try {
    const res = await fetch(`${API}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) console.error('[tg]', method, data.description || res.status);
    return data;
  } catch (err) {
    console.error('[tg]', method, err.message);
    return { ok: false };
  }
}

function allTargets() {
  const ids = new Set();
  if (db.ownerChatId) ids.add(db.ownerChatId);
  for (const k of Object.values(db.keys)) if (k.chatId) ids.add(k.chatId);
  return [...ids];
}

async function broadcast(html, keyboard) {
  for (const chatId of allTargets()) {
    await tg('sendMessage', {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
  }
}

function moscowNow() {
  const d = new Date(Date.now() + MSK_OFFSET);
  return {
    date: d.toISOString().slice(0, 10),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

async function checkRestart() {
  const { date, minutes } = moscowNow();
  const ten = 6 * 60 + 50;
  const now = 7 * 60;
  let changed = false;
  if (minutes >= ten && minutes < ten + 5 && !db.restart[date + ':10']) {
    db.restart[date + ':10'] = true;
    changed = true;
    await broadcast([
      '⏰ <b>Рестарт через 10 минут</b>',
      '<blockquote>Плановый рестарт сервера начнётся в <b>07:00 МСК</b>. Успей завершить игровые дела.</blockquote>',
    ].join('\n'), {
      inline_keyboard: [[
        { text: '⏰ До рестарта', callback_data: 'restart' },
        { text: '🏠 Меню', callback_data: 'menu' },
      ]],
    });
  }
  if (minutes >= now && minutes < now + 5 && !db.restart[date + ':now']) {
    db.restart[date + ':now'] = true;
    changed = true;
    await broadcast([
      '🔄 <b>Плановый рестарт сервера</b>',
      '<blockquote>Сервер уходит на рестарт — <b>07:00 МСК</b>. Скоро вернёмся.</blockquote>',
    ].join('\n'), {
      inline_keyboard: [[
        { text: '📊 Статус', callback_data: 'status' },
        { text: '🏠 Меню', callback_data: 'menu' },
      ]],
    });
  }
  if (changed) {
    const keep = Object.keys(db.restart).filter((k) => k.startsWith(date));
    db.restart = Object.fromEntries(keep.map((k) => [k, true]));
    save();
  }
}

async function checkTimers() {
  const now = Date.now();
  let changed = false;
  for (const t of db.timers) {
    if (!t.notified && t.endAt <= now) {
      t.notified = true;
      changed = true;
      const title = esc(clip(t.title || 'Таймер', 150));
      await tg('sendMessage', {
        chat_id: t.chatId,
        parse_mode: 'HTML',
        text: `⏳ <b>Таймер завершён</b>\n<blockquote><b>${title}</b>\nВремя вышло.</blockquote>`,
        reply_markup: {
          inline_keyboard: [[
            { text: '⏳ Мои таймеры', callback_data: 'timers' },
            { text: '🏠 Меню', callback_data: 'menu' },
          ]],
        },
      });
    }
  }
  if (changed) {
    db.timers = db.timers.filter((t) => !t.notified || Date.now() - t.endAt < 10 * 60 * 1000);
    save();
  }
}

function findRules(query) {
  try {
    const file = path.join(__dirname, 'rules.json');
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const q = String(query || '').trim().replace(',', '.').toLowerCase();
    if (!q) return [];
    const out = [];
    for (const doc of data) {
      for (const it of doc.items || []) {
        const num = String(it.num || '').toLowerCase();
        const name = String(it.name || '').toLowerCase();
        const text = String(it.text || '').toLowerCase();
        if (num === q || num.startsWith(q + '.') || name.includes(q) || (q.length > 3 && text.includes(q))) {
          out.push({ doc: doc.title, num: it.num, name: it.name, text: it.text, penalty: it.penalty });
          if (out.length >= 5) return out;
        }
      }
    }
    return out;
  } catch (err) {
    console.error('[rules]', err.message);
    return [];
  }
}

async function sendRule(chatId, query) {
  const q = String(query || '').trim();
  if (!q) {
    await sendHtml(chatId, rulesHintText(), rulesKeyboard());
    return;
  }
  const items = findRules(q);
  if (!items.length) {
    await sendHtml(chatId, [
      '🔍 <b>Пункт не найден</b>',
      `<blockquote>По запросу «<b>${esc(clip(q, 80))}</b>» ничего не нашлось.</blockquote>`,
      '',
      '<b>Как искать</b>',
      '• по номеру: <code>/rules 1.1</code>',
      '• по названию: <code>/rules оскорбление</code>',
    ].join('\n'), rulesKeyboard());
    return;
  }
  for (const it of items) {
    const lines = [
      `📚 <b>${esc(clip(it.doc || 'Правила', 100))}</b>`,
      `🔹 <b>Пункт ${esc(clip(String(it.num || ''), 30))}</b>${it.name ? '\n<i>' + esc(clip(it.name, 160)) + '</i>' : ''}`,
      '',
      `<blockquote>${esc(clip(it.text || '', 2800))}</blockquote>`,
    ];
    if (it.penalty) lines.push('', `⚠️ <b>Наказание:</b> ${esc(clip(String(it.penalty), 700))}`);
    await sendHtml(chatId, lines.join('\n'), rulesKeyboard());
  }
}

async function handleCommand(msg) {
  const chatId = msg.chat.id;
  const text = String(msg.text || '').trim();
  const cmd = text.split(/\s+/)[0].toLowerCase();
  if (cmd === '/id') {
    await sendHtml(chatId, `🆔 <b>Твой chat ID</b>\n<blockquote>Нажми на число, чтобы скопировать:\n<code>${chatId}</code></blockquote>`, menuKeyboard());
  } else if (cmd === '/help') {
    await sendHtml(chatId, helpText(), helpKeyboard());
  } else if (cmd === '/status') {
    await sendHtml(chatId, statusText(chatId), navKeyboard('status'));
  } else if (cmd === '/timers') {
    await sendHtml(chatId, timersText(chatId), timersKeyboard(chatId));
  } else if (cmd === '/cancel') {
    const id = text.split(/\s+/)[1];
    if (!id) {
      await sendHtml(chatId, 'ℹ️ <b>Как отменить таймер</b>\n<blockquote>Напиши команду с ID: <code>/cancel ID</code>. Список таймеров — в разделе «Таймеры».</blockquote>', timersKeyboard(chatId));
      return;
    }
    const idx = db.timers.findIndex((t) => t.chatId === chatId && t.id === id && !t.notified);
    if (idx < 0) {
      await sendHtml(chatId, '❌ <b>Таймер не найден</b>\n<blockquote>Возможно, он уже завершён или отменён.</blockquote>', timersKeyboard(chatId));
    } else {
      const removed = db.timers[idx];
      db.timers.splice(idx, 1);
      save();
      await sendHtml(chatId, `✅ <b>Таймер отменён</b>\n<blockquote><b>${esc(clip(removed.title || 'Таймер', 150))}</b></blockquote>`, menuKeyboard());
    }
  } else if (cmd === '/rules' || cmd === '/rule') {
    await sendRule(chatId, text.split(/\s+/).slice(1).join(' '));
  } else if (cmd === '/menu') {
    await sendWelcome(chatId);
  } else {
    await sendHtml(chatId, '🤔 <b>Неизвестная команда</b>\n<blockquote>Такой команды нет. Открой меню ниже или напиши <code>/help</code>.</blockquote>', mainMenu(chatId));
  }
}

async function showTextScreen(chatId, sourceMessage, html, keyboard) {
  const mid = sourceMessage && sourceMessage.message_id;
  const isPhoto = !!(sourceMessage && sourceMessage.photo);
  if (mid && !isPhoto) {
    const r = await tg('editMessageText', {
      chat_id: chatId,
      message_id: mid,
      text: html,
      parse_mode: 'HTML',
      reply_markup: keyboard,
    });
    if (r && (r.ok || /message is not modified/i.test(String(r.description || '')))) return r;
  }
  if (mid && isPhoto) {
    await tg('deleteMessage', { chat_id: chatId, message_id: mid });
  }
  return sendHtml(chatId, html, keyboard);
}

async function showMenuScreen(chatId, sourceMessage) {
  const mid = sourceMessage && sourceMessage.message_id;
  const isPhoto = !!(sourceMessage && sourceMessage.photo);
  if (mid && isPhoto) {
    const r = await tg('editMessageCaption', {
      chat_id: chatId,
      message_id: mid,
      caption: menuText(chatId, false),
      parse_mode: 'HTML',
      reply_markup: mainMenu(chatId),
    });
    if (r && (r.ok || /message is not modified/i.test(String(r.description || '')))) return r;
  } else if (mid) {
    const r = await tg('editMessageText', {
      chat_id: chatId,
      message_id: mid,
      text: menuText(chatId, true),
      parse_mode: 'HTML',
      reply_markup: mainMenu(chatId),
    });
    if (r && (r.ok || /message is not modified/i.test(String(r.description || '')))) return r;
  }
  return sendWelcome(chatId);
}

async function handleUpdate(update) {
  const cb = update.callback_query;
  if (cb && cb.message && cb.message.chat) {
    const chatId = cb.message.chat.id;
    const data = cb.data || '';
    if (data.startsWith('tc:')) {
      const key = data.slice(3);
      const idx = db.timers.findIndex((t) => t.chatId === chatId && !t.notified && timerKey(t.id) === key);
      if (idx < 0) {
        await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Таймер уже завершён или отменён', show_alert: true });
        return;
      }
      const removed = db.timers[idx];
      db.timers.splice(idx, 1);
      save();
      await tg('answerCallbackQuery', { callback_query_id: cb.id, text: '✅ Таймер отменён: ' + clipPlain(removed.title || 'Таймер', 60) });
      await showTextScreen(chatId, cb.message, timersText(chatId), timersKeyboard(chatId));
      return;
    }
    await tg('answerCallbackQuery', { callback_query_id: cb.id });
    if (data === 'status') {
      await showTextScreen(chatId, cb.message, statusText(chatId), navKeyboard('status'));
    } else if (data === 'restart') {
      await showTextScreen(chatId, cb.message, restartText(), {
        inline_keyboard: [[
          { text: '📊 Статус', callback_data: 'status' },
          { text: '🏠 Меню', callback_data: 'menu' },
        ]],
      });
    } else if (data === 'timers') {
      await showTextScreen(chatId, cb.message, timersText(chatId), timersKeyboard(chatId));
    } else if (data === 'rules') {
      await showTextScreen(chatId, cb.message, rulesHintText(), rulesKeyboard());
    } else if (data === 'feedback') {
      await showTextScreen(chatId, cb.message, feedbackText(chatId), menuKeyboard());
    } else if (data === 'help') {
      await showTextScreen(chatId, cb.message, helpText(), helpKeyboard());
    } else if (data === 'menu') {
      await showMenuScreen(chatId, cb.message);
    }
    return;
  }
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const chatId = msg.chat.id;
  const text = String(msg.text || '').trim();
  if (!text) return;

  if (!db.ownerChatId) {
    db.ownerChatId = chatId;
    save();
  }

  const start = text.match(/^\/start(?:\s+(\S+))?/i);
  if (start) {
    const code = start[1];
    if (code && /^[a-f0-9-]{8,80}$/i.test(code)) {
      const apiKey = makeApiKey(chatId);
      const row = { chatId, username: msg.from && msg.from.username ? msg.from.username : '', apiKey, linkedAt: Date.now() };
      db.links[code] = row;
      db.keys[apiKey] = { chatId, username: row.username, linkedAt: row.linkedAt };
      save();
      await sendLinked(chatId);
    } else {
      await sendWelcome(chatId);
    }
    return;
  }

  if (chatId === db.ownerChatId && msg.reply_to_message) {
    const target = db.feedback[String(msg.reply_to_message.message_id)];
    if (target) {
      await sendHtml(target, [
        '✉️ <b>Ответ от владельца</b>',
        `<blockquote>${esc(clip(text, 3500))}</blockquote>`,
      ].join('\n'), menuKeyboard());
      await sendHtml(chatId, '✅ <b>Ответ отправлен</b>\n<blockquote>Пользователь получил твоё сообщение.</blockquote>');
      return;
    }
  }

  if (text.startsWith('/')) {
    await handleCommand(msg);
    return;
  }

  if (chatId === db.ownerChatId) {
    await sendHtml(chatId, [
      '👑 <b>Панель владельца</b>',
      '<blockquote>Ты владелец бота Helper by Teiker.</blockquote>',
      '',
      '<b>Обратная связь</b>',
      '✉️ Сообщения пользователей приходят сюда — ответь реплаем, и ответ уйдёт автору.',
      '',
      '<b>Команды</b>',
      '<code>/status</code> · <code>/timers</code> · <code>/help</code>',
    ].join('\n'), menuKeyboard());
    return;
  }

  const own = db.ownerChatId;
  const fwd = await tg('sendMessage', {
    chat_id: own,
    parse_mode: 'HTML',
    text: [
      '📬 <b>Новое обращение</b>',
      `<b>От:</b> ${esc(tag(msg.from))} · <code>${chatId}</code>`,
      `🕒 <b>Время:</b> ${esc(fmtShort(Date.now()))}`,
      '',
      `<blockquote>${esc(clip(text, 3000))}</blockquote>`,
      '',
      '<i>Ответь реплаем на это сообщение — ответ уйдёт пользователю.</i>',
    ].join('\n'),
  });
  if (fwd && fwd.ok && fwd.result && fwd.result.message_id) {
    db.feedback[String(fwd.result.message_id)] = chatId;
    save();
  }
  await sendHtml(chatId, '✅ <b>Сообщение отправлено</b>\n<blockquote>Я передал его владельцу. Ответ придёт сюда реплаем.</blockquote>', menuKeyboard());
}

async function poll() {
  let offset = 0;
  for (;;) {
    try {
      const res = await fetch(`${API}/getUpdates?timeout=25&offset=${offset}`);
      const data = await res.json();
      if (data && data.ok && Array.isArray(data.result)) {
        for (const upd of data.result) {
          offset = Math.max(offset, upd.update_id + 1);
          try { await handleUpdate(upd); } catch (err) { console.error('[update]', err.message); }
        }
      } else if (!data || !data.ok) {
        console.error('[poll]', (data && data.description) || res.status);
        await new Promise((r) => setTimeout(r, 3000));
      }
    } catch (err) {
      console.error('[poll]', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 100000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
  });
}
function auth(req) {
  const key = String(req.headers['x-api-key'] || '');
  if (!key) return null;
  if (db.keys[key]) return db.keys[key];
  const chatId = parseApiKey(key);
  if (chatId === null) return null;
  const row = { chatId, username: '', linkedAt: Date.now() };
  db.keys[key] = row;
  save();
  return row;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { json(res, 204, {}); return; }
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/api/health')) {
      json(res, 200, { ok: true, service: 'helper-teiker-bot', linkedChats: Object.keys(db.keys).length });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/link/status') {
      const code = String(url.searchParams.get('code') || '');
      const row = db.links[code];
      if (!row) { json(res, 200, { ok: true, linked: false }); return; }
      json(res, 200, { ok: true, linked: true, apiKey: row.apiKey, chatId: row.chatId, username: row.username || '' });
      return;
    }
    if (url.pathname === '/api/feedback' && req.method === 'POST') {
      const body = await readBody(req);
      const text = String(body.text || '').trim().slice(0, 2000);
      const contact = String(body.contact || '').trim().slice(0, 120);
      if (!text) { json(res, 400, { ok: false, error: 'empty message' }); return; }
      if (!db.ownerChatId) { json(res, 400, { ok: false, error: 'owner not connected' }); return; }
      const lines = [
        '📬 <b>Новое обращение</b>',
        '<blockquote>Сообщение из Helper by Teiker</blockquote>',
        '',
        `🕒 <b>Время:</b> ${esc(fmtShort(Date.now()))}`,
      ];
      if (contact) lines.push(`👤 <b>Контакт:</b> ${esc(clip(contact, 80))}`);
      lines.push('', `<blockquote>${esc(clip(text, 3000))}</blockquote>`);
      const r = await tg('sendMessage', {
        chat_id: db.ownerChatId,
        text: lines.join('\n'),
        parse_mode: 'HTML',
      });
      json(res, r && r.ok ? 200 : 502, { ok: !!(r && r.ok) });
      return;
    }
    const user = auth(req);
    if (url.pathname === '/api/notify' && req.method === 'POST') {
      if (!user) { json(res, 401, { ok: false, error: 'bad api key' }); return; }
      const body = await readBody(req);
      const text = String(body.text || '').trim().slice(0, 3000);
      if (!text) { json(res, 400, { ok: false, error: 'empty text' }); return; }
      const r = await tg('sendMessage', {
        chat_id: user.chatId,
        parse_mode: 'HTML',
        text: ['🔔 <b>Уведомление · Helper by Teiker</b>', `<blockquote>${esc(text)}</blockquote>`].join('\n'),
        reply_markup: menuKeyboard(),
      });
      json(res, r && r.ok ? 200 : 502, { ok: !!(r && r.ok) });
      return;
    }
    if (url.pathname === '/api/timers' && req.method === 'GET') {
      if (!user) { json(res, 401, { ok: false, error: 'bad api key' }); return; }
      json(res, 200, { ok: true, timers: db.timers.filter((t) => t.chatId === user.chatId && !t.notified) });
      return;
    }
    if (url.pathname === '/api/timers' && req.method === 'POST') {
      if (!user) { json(res, 401, { ok: false, error: 'bad api key' }); return; }
      const body = await readBody(req);
      const id = String(body.id || '').slice(0, 80);
      const title = String(body.title || 'Наказание').slice(0, 300);
      const endAt = Number(body.endAt);
      if (!id || !Number.isFinite(endAt)) { json(res, 400, { ok: false, error: 'bad timer' }); return; }
      db.timers = db.timers.filter((t) => !(t.chatId === user.chatId && t.id === id));
      db.timers.push({ id, chatId: user.chatId, title, endAt, notified: false, createdAt: Date.now() });
      save();
      json(res, 200, { ok: true, timer: { id, title, endAt } });
      return;
    }
    const del = url.pathname.match(/^\/api\/timers\/([^/]+)$/);
    if (del && req.method === 'DELETE') {
      if (!user) { json(res, 401, { ok: false, error: 'bad api key' }); return; }
      const id = decodeURIComponent(del[1]);
      const before = db.timers.length;
      db.timers = db.timers.filter((t) => !(t.chatId === user.chatId && t.id === id));
      save();
      json(res, 200, { ok: true, removed: before - db.timers.length });
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  } catch (err) {
    console.error('[http]', err.message);
    json(res, 500, { ok: false, error: 'server error' });
  }
});

function startBot() {
  server.listen(PORT, () => {
    console.log(`[helper-bot] HTTP on :${PORT}`);
    tg('setMyCommands', {
      commands: [
        { command: 'start', description: 'Главное меню' },
        { command: 'status', description: 'Статус и время до рестарта' },
        { command: 'timers', description: 'Активные таймеры' },
        { command: 'rules', description: 'Найти пункт правил: /rules 1.1' },
        { command: 'help', description: 'Помощь и команды' },
        { command: 'id', description: 'Узнать свой chat ID' },
      ],
    });
    tg('setMyShortDescription', {
      short_description: '💜 Helper by Teiker — рестарты, таймеры и правила «Россия Онлайн»',
    });
    tg('setMyDescription', {
      description: [
        '💜 Helper by Teiker — твой помощник на сервере «Россия Онлайн».',
        '',
        '⏰ Предупреждаю о плановом рестарте в 07:00 МСК.',
        '⏳ Напоминаю о завершении таймеров наказаний и колеса удачи.',
        '📚 Помогаю найти пункт правил.',
        '✉️ Передаю обращения владельцу.',
        '',
        'Открой меню командой /start.',
      ].join('\n'),
    });
    poll();
    checkRestart();
    checkTimers();
    setInterval(checkRestart, 15000);
    setInterval(checkTimers, 10000);
  });
}

if (require.main === module) startBot();

module.exports = {
  menuText,
  linkedText,
  statusText,
  restartText,
  helpText,
  feedbackText,
  rulesHintText,
  timersText,
  restartInText,
};
