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

function resolveDataFile() {
  const fromEnv = String(process.env.DATA_FILE || '').trim();
  if (fromEnv) return fromEnv;
  const dataDir = String(process.env.DATA_DIR || '').trim();
  if (dataDir) return path.join(dataDir, 'data.json');
  // Bothost: каталог /app/data сохраняется между обновлениями из Git.
  if (process.platform !== 'win32' && fs.existsSync('/app')) {
    try {
      const persistentDir = '/app/data';
      fs.mkdirSync(persistentDir, { recursive: true });
      if (fs.existsSync(persistentDir)) return path.join(persistentDir, 'data.json');
    } catch {}
  }
  return path.join(__dirname, 'data.json');
}

const DATA_FILE = resolveDataFile();
const API = `https://api.telegram.org/bot${TOKEN}`;
const NEWS_TG_CHANNELS = String(process.env.NEWS_TG_CHANNELS || process.env.NEWS_TG_CHANNEL || 'russiaonline')
  .split(',').map((s) => s.trim().replace(/^@/, '')).filter(Boolean);
const DISCORD_BOT_TOKEN = String(process.env.DISCORD_BOT_TOKEN || process.env.NEWS_DISCORD_TOKEN || '').trim();
const DISCORD_NEWS_CHANNELS = String(process.env.DISCORD_NEWS_CHANNEL_ID || process.env.NEWS_DISCORD_CHANNEL_ID || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const DISCORD_GUILD_ID = String(process.env.DISCORD_GUILD_ID || '').trim();
const WIKI_CHANGELOG_URL = String(process.env.NEWS_WIKI_URL || 'https://wiki.russia.online/ru/changelogs').trim();
const NEWS_POLL_MS = Math.max(60, Number(process.env.NEWS_POLL_MINUTES) || 5) * 60 * 1000;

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
  prefs: {},
  favorites: {},
  news: [],
  newsState: { channels: {}, lastDigestDate: '' },
};

function migrateLegacyData() {
  try {
    const legacy = path.join(__dirname, 'data.json');
    if (path.resolve(legacy) === path.resolve(DATA_FILE)) return;
    if (fs.existsSync(DATA_FILE) || !fs.existsSync(legacy)) return;
    const dir = path.dirname(DATA_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(legacy, DATA_FILE);
    console.log('[data] migrated legacy data to', DATA_FILE);
  } catch (err) {
    console.error('[data] migration failed:', err.message);
  }
}

function load() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      db = {
        ownerChatId: OWNER_ENV ? Number(OWNER_ENV) : (raw.ownerChatId || db.ownerChatId),
        links: raw.links || {},
        keys: raw.keys || {},
        timers: Array.isArray(raw.timers) ? raw.timers : [],
        feedback: raw.feedback || {},
        restart: raw.restart || {},
        prefs: raw.prefs && typeof raw.prefs === 'object' ? raw.prefs : {},
        favorites: raw.favorites && typeof raw.favorites === 'object' ? raw.favorites : {},
        news: Array.isArray(raw.news) ? raw.news : [],
        newsState: raw.newsState && typeof raw.newsState === 'object' ? raw.newsState : { channels: {}, lastDigestDate: '' },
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
    const json = JSON.stringify(db, null, 2);
    const tmp = DATA_FILE + '.tmp';
    try {
      fs.writeFileSync(tmp, json);
      fs.renameSync(tmp, DATA_FILE);
    } catch {
      fs.writeFileSync(DATA_FILE, json);
      try { fs.unlinkSync(tmp); } catch {}
    }
  } catch (err) {
    console.error('[data] save failed:', err.message);
  }
}
migrateLegacyData();
console.log('[data] file:', DATA_FILE);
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

const BANNER_URL = 'https://raw.githubusercontent.com/Teikereu/helper-telegram-bot/main/banner-v4.png';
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

function brandLine(tag) {
  return tag ? `◈ <b>HELPER BY TEIKER</b> · <i>${tag}</i>` : '◈ <b>HELPER BY TEIKER</b>';
}
function navKeyboard(refreshCallback) {
  return {
    inline_keyboard: [[
      { text: '↻ Обновить', callback_data: refreshCallback },
      { text: '◈ Меню', callback_data: 'menu' },
    ]],
  };
}
function menuKeyboard() {
  return { inline_keyboard: [[{ text: '◈ Меню', callback_data: 'menu' }]] };
}
function mainMenu(chatId) {
  const count = chatId ? activeTimers(chatId).length : 0;
  return {
    inline_keyboard: [
      [{ text: '◈ Статус', callback_data: 'status' }, { text: '▸ Новости', callback_data: 'news' }],
      [{ text: '◷ Рестарт', callback_data: 'restart' }, { text: count ? `⏳ Таймеры · ${count}` : '⏳ Таймеры', callback_data: 'timers' }],
      [{ text: '⚖ Калькулятор', callback_data: 'calc' }, { text: '🔎 Разбор', callback_data: 'razbor' }],
      [{ text: '◇ Правила', callback_data: 'rules' }, { text: '✉ Обратная связь', callback_data: 'feedback' }],
      [{ text: '⚙ Настройки', callback_data: 'settings' }, { text: 'ℹ Помощь', callback_data: 'help' }],
    ],
  };
}
const NOTIFY_LABELS = {
  restart: '⏰ Рестарты',
  news: '📰 Новости',
  tech: '🛠 Технические уведомления',
  changelog: '📋 Changelog',
};
const NOTIFY_ORDER = ['restart', 'news', 'tech', 'changelog'];
function getPrefs(chatId) {
  if (!db.prefs || typeof db.prefs !== 'object') db.prefs = {};
  const saved = db.prefs[chatId] || {};
  return {
    restart: saved.restart !== false,
    news: saved.news !== false,
    tech: saved.tech !== false,
    changelog: saved.changelog !== false,
  };
}
function prefsSummary(chatId) {
  const p = getPrefs(chatId);
  const on = NOTIFY_ORDER.filter((k) => p[k]).length;
  if (on === NOTIFY_ORDER.length) return 'все';
  if (!on) return 'выключены';
  return `${on} из ${NOTIFY_ORDER.length}`;
}
function settingsText(chatId) {
  const p = getPrefs(chatId);
  const mark = (v) => (v ? '◉' : '○');
  return [
    brandLine('НАСТРОЙКИ'),
    '',
    '<blockquote>Что бот будет присылать в этот чат. Настройки сохраняются.</blockquote>',
    '',
    `${mark(p.restart)} <b>Рестарты</b> — 06:50 и 07:00 МСК`,
    `${mark(p.news)} <b>Новости</b> — любые новые публикации проекта`,
    `${mark(p.tech)} <b>Технические уведомления</b> — ошибки, вылеты, техработы`,
    `${mark(p.changelog)} <b>Changelog</b> — новые сборки с вики`,
    '',
    `<i>Включено: ${NOTIFY_ORDER.filter((k) => p[k]).length} из ${NOTIFY_ORDER.length}</i>`,
  ].join('\n');
}
function settingsKeyboard(chatId) {
  const p = getPrefs(chatId);
  const rows = NOTIFY_ORDER.map((key) => ([{
    text: `${NOTIFY_LABELS[key]} · ${p[key] ? 'ВКЛ' : 'ВЫКЛ'}`,
    callback_data: 'ns:' + key,
  }]));
  rows.push([{ text: '◈ Меню', callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}
function targetsFor(categories) {
  const cats = Array.isArray(categories) ? categories : [categories];
  return allTargets().filter((chatId) => {
    const p = getPrefs(chatId);
    return cats.some((c) => p[c] !== false);
  });
}
function timersKeyboard(chatId) {
  const rows = activeTimers(chatId).slice(0, 8).map((t) => ([{
    text: '✕ ' + clipPlain(t.title || 'Таймер', 28),
    callback_data: 'tc:' + timerKey(t.id),
  }]));
  rows.push([{ text: '↻ Обновить', callback_data: 'timers' }, { text: '◈ Меню', callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}
function getFavorites(chatId) {
  if (!db.favorites || typeof db.favorites !== 'object') db.favorites = {};
  const list = db.favorites[chatId];
  return Array.isArray(list) ? list.map(String) : [];
}
function isFavorite(chatId, num) {
  return getFavorites(chatId).includes(String(num));
}
function toggleFavorite(chatId, num) {
  if (!db.favorites || typeof db.favorites !== 'object') db.favorites = {};
  const key = String(num);
  const list = getFavorites(chatId);
  const idx = list.indexOf(key);
  if (idx >= 0) list.splice(idx, 1);
  else {
    list.unshift(key);
    if (list.length > 20) list.length = 20;
  }
  db.favorites[chatId] = list;
  save();
  return idx < 0;
}
function favoritesText(chatId) {
  const list = getFavorites(chatId);
  if (!list.length) {
    return [
      brandLine('ИЗБРАННОЕ'),
      '',
      '<blockquote>Пока пусто. Открой пункт правил и нажми «☆ В избранное» — он появится здесь.</blockquote>',
      '',
      '<i>Найти пункт: <code>/rules 5.1</code></i>',
    ].join('\n');
  }
  return [
    brandLine('ИЗБРАННОЕ'),
    '',
    `<blockquote>Сохранённые пункты: <b>${list.length}</b>. Нажми на нужный кнопкой ниже.</blockquote>`,
    '',
    list.map((n) => `☆ <b>${esc(n)}</b>`).join('  ·  '),
  ].join('\n');
}
function favoritesKeyboard(chatId) {
  const list = getFavorites(chatId).slice(0, 12);
  const rows = [];
  for (let i = 0; i < list.length; i += 2) {
    rows.push(list.slice(i, i + 2).map((num) => ({
      text: '▸ ' + num,
      callback_data: 'r:' + num,
    })));
  }
  rows.push([{ text: '◇ Правила', callback_data: 'rules' }, { text: '◈ Меню', callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}
function ruleCardKeyboard(chatId, num) {
  const numStr = String(num || '');
  const fav = isFavorite(chatId, numStr);
  return {
    inline_keyboard: [
      [{ text: fav ? '★ В избранном' : '☆ В избранное', callback_data: 'fav:' + numStr }],
      [{ text: '◇ Правила', callback_data: 'rules' }, { text: '◈ Меню', callback_data: 'menu' }],
    ],
  };
}
const QUICK_RULES = [
  ['5.1', 'DM'],
  ['5.2', 'DB'],
  ['5.4', 'NLR'],
  ['5.8', 'MG'],
  ['5.18', 'Зоны'],
  ['6.8', 'Баги'],
  ['6.16', 'Софт'],
  ['6.21', 'Реал'],
];
function quickRulesKeyboard() {
  const rows = [];
  for (let i = 0; i < QUICK_RULES.length; i += 2) {
    rows.push(QUICK_RULES.slice(i, i + 2).map(([num, label]) => ({
      text: `▸ ${num} · ${label}`,
      callback_data: 'r:' + num,
    })));
  }
  rows.push([{ text: '⭐ Избранное', callback_data: 'favorites' }, { text: '◈ Меню', callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}
function rulesKeyboard() {
  return {
    inline_keyboard: [[
      { text: '◇ Правила', callback_data: 'rules' },
      { text: '◈ Меню', callback_data: 'menu' },
    ]],
  };
}
function helpKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '✉ Обратная связь', callback_data: 'feedback' }, { text: '★ Избранное', callback_data: 'favorites' }],
      [{ text: '⚙ Настройки', callback_data: 'settings' }, { text: '◈ Меню', callback_data: 'menu' }],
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
      '◈ <b>HELPER BY TEIKER</b>',
      '<i>Твой помощник на проекте «Россия Онлайн»</i>',
      '',
      '<blockquote>Слежу за сервером 24/7 — рестарты, новости, правила и таймеры в одном месте.</blockquote>',
      '',
    );
  }
  if (owner) lines.push('👑 <b>Ты — владелец бота</b>');
  lines.push(
    linked ? '🟢 <b>Приложение подключено</b>' : '🔗 <b>Приложение не подключено</b>',
    `⏳ До рестарта: <b>${esc(restartInText())}</b>`,
    `⏱ Таймеры: <b>${count}</b>  ·  ⚙ Уведомления: <b>${esc(prefsSummary(chatId))}</b>`,
    '',
    '<b>РАЗДЕЛЫ</b>',
    '▸ Новости проекта и техуведомления',
    '▸ Правила, избранное и быстрый поиск',
    '▸ Калькулятор наказаний и разбор ситуаций',
    '▸ Напоминания: <code>/remind 30m текст</code>',
    '▸ Связь с владельцем',
  );
  if (!linked) lines.push('', '<i>Подключение: Helper by Teiker → Настройки → Telegram</i>');
  if (!withHeader) lines.push('', '<i>Выбери раздел кнопками ниже.</i>');
  return lines.join('\n');
}
function linkedText() {
  return [
    brandLine('ПОДКЛЮЧЕНО'),
    '',
    '<blockquote>Telegram подключён к Helper by Teiker — уведомления теперь приходят сюда.</blockquote>',
    '',
    '<b>ЧТО БУДЕТ ПРИХОДИТЬ</b>',
    '⏰ Рестарты · 06:50 и 07:00 МСК',
    '📰 Новости и дайджест «Что нового»',
    '⚠️ Технические уведомления',
    '⏳ Завершение таймеров',
    '✉️ Ответы на обращения',
    '',
    '<i>Настроить категории можно в ⚙ Настройках.</i>',
  ].join('\n');
}
function statusText(chatId) {
  const now = Date.now();
  return [
    brandLine('СТАТУС'),
    '',
    '🟢 <b>Система в норме</b>',
    `<blockquote>Сейчас: <b>${esc(fmtShort(now))}</b>\nБот работает 24/7 без перебоев</blockquote>`,
    '',
    '<b>РЕСТАРТ СЕРВЕРА</b>',
    '06:50 — предупреждение',
    '07:00 — плановый рестарт',
    `⏳ Осталось: <b>${esc(restartInText())}</b>`,
    '',
    '<b>ТВОИ ДАННЫЕ</b>',
    `⏳ Таймеры: <b>${activeTimers(chatId).length}</b>`,
    `⚙ Уведомления: <b>${esc(prefsSummary(chatId))}</b>`,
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
    brandLine('РЕСТАРТ'),
    '',
    '⏰ <b>Плановый рестарт сервера</b>',
    `🗓 <b>${esc(fmtDate(target, withYear))}, 07:00 МСК</b>`,
    `⏳ Через <b>${esc(fmtDuration(target - now))}</b>`,
    '',
    `<code>${bar(ratio, 14)}</code>  <b>${Math.round(ratio * 100)}%</b>`,
    '',
    '<blockquote>06:50 — предупреждение и дайджест «Что нового»\n07:00 — сообщение о рестарте</blockquote>',
  ].join('\n');
}
function helpText() {
  return [
    brandLine('ПОМОЩЬ'),
    '',
    '<blockquote>Команды и фишки Helper by Teiker.</blockquote>',
    '',
    '<b>КОМАНДЫ</b>',
    '<code>/start</code> — главное меню',
    '<code>/status</code> — статус и рестарт',
    '<code>/news</code> — новости-карусель',
    '<code>/rules 1.1</code> — найти пункт правил',
    '<code>/calc 5.1 5.4</code> — калькулятор наказаний',
    '<code>/razbor ограбили на спавне</code> — разбор ситуации',
    '<code>/fav</code> — избранные пункты',
    '<code>/settings</code> — настроить уведомления',
    '<code>/timers</code> — активные таймеры',
    '<code>/remind 30m текст</code> — напоминание',
    '<code>/cancel ID</code> — отменить таймер',
    '<code>/id</code> — chat ID',
    '',
    '<b>ФИШКИ</b>',
    '⚖ Калькулятор складывает наказания и запускает таймер',
    '🔎 Разбор подбирает пункты правил по описанию ситуации',
    '★ Сохраняй любимые пункты в избранное',
    '▸ Листай новости кнопками «Назад / Вперёд»',
    '⚙ Выбирай, какие уведомления получать',
    '',
    '<b>СВЯЗЬ</b>',
    '✉ Любое сообщение сюда — владельцу. Ответ придёт реплаем.',
    '',
    '<b>ПРИЛОЖЕНИЕ</b>',
    'Helper by Teiker → Настройки → Telegram.',
  ].join('\n');
}
function feedbackText(chatId) {
  if (chatId === db.ownerChatId) {
    return [
      brandLine('ОБРАТНАЯ СВЯЗЬ'),
      '',
      '<blockquote>Ты владелец бота. Сообщения пользователей приходят сюда — ответь на них реплаем, и ответ уйдёт автору.</blockquote>',
    ].join('\n');
  }
  return [
    brandLine('ОБРАТНАЯ СВЯЗЬ'),
    '',
    '<blockquote>Напиши сообщение прямо в этот чат — я передам его владельцу. Ответ придёт сюда реплаем.</blockquote>',
    '',
    '<b>ЧТО МОЖНО НАПИСАТЬ</b>',
    '▸ идею или пожелание',
    '▸ баг в приложении или боте',
    '▸ вопрос по работе Helper by Teiker',
  ].join('\n');
}
function rulesHintText() {
  return [
    brandLine('ПРАВИЛА'),
    '',
    '<blockquote>Быстрый доступ к частым пунктам. Полный поиск — вручную.</blockquote>',
    '',
    '<code>/rules 1.1</code>  ·  <code>/rules оскорбление</code>',
    '<i>★ Понравившийся пункт можно сохранить в избранное.</i>',
  ].join('\n');
}
function timersText(chatId) {
  const my = activeTimers(chatId);
  if (!my.length) {
    return [
      brandLine('ТАЙМЕРЫ'),
      '',
      '<blockquote>Сейчас таймеров нет. Поставь напоминание прямо здесь:</blockquote>',
      '',
      '<code>/remind 30m Название</code>',
      '<code>/remind 1h30m Колесо удачи</code>',
    ].join('\n');
  }
  const now = Date.now();
  const shown = my.slice(0, 8);
  const blocks = shown.map((t, i) => {
    const pr = timerProgress(t, now);
    const lines = [
      `<b>${pad2(i + 1)} · ${esc(clip(t.title || 'Таймер', 120))}</b>`,
      `🕒 До <b>${esc(fmtShort(t.endAt))}</b> · осталось <b>${esc(fmtDuration(t.endAt - now))}</b>`,
    ];
    if (pr) lines.push(`<code>${bar(pr.ratio, 10)}</code>  <b>${pr.pct}%</b>`);
    lines.push(`<i>ID:</i> <code>${esc(clip(String(t.id || ''), 48))}</code>`);
    return lines.join('\n');
  });
  const parts = [
    brandLine('ТАЙМЕРЫ'),
    '',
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
  const targets = allTargets();
  if (!targets.length) {
    console.warn('[broadcast] skipped: no targets (owner is not connected)');
    return false;
  }
  for (const chatId of targets) {
    await tg('sendMessage', {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
  }
  return true;
}

function getNewsState() {
  if (!db.newsState || typeof db.newsState !== 'object') db.newsState = { channels: {}, lastDigestDate: '' };
  if (!db.newsState.channels || typeof db.newsState.channels !== 'object') db.newsState.channels = {};
  return db.newsState;
}
function decodeHtmlEntities(input) {
  return String(input || '')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; } })
    .replace(/&#(\d+);/g, (m, d) => { try { return String.fromCodePoint(Number(d)); } catch { return ''; } })
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
function stripHtml(html) {
  return decodeHtmlEntities(String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|blockquote|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
function parseTelegramPreview(html, channel) {
  const src = String(html || '');
  const marks = [];
  const re = /data-post="([^"\/]+)\/(\d+)"/g;
  let m;
  while ((m = re.exec(src))) marks.push({ index: m.index, channel: m[1], id: m[2] });
  const out = [];
  for (let i = 0; i < marks.length; i++) {
    const a = marks[i];
    const chunk = src.slice(a.index, i + 1 < marks.length ? marks[i + 1].index : src.length);
    const tm = chunk.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (!tm) continue;
    const text = stripHtml(tm[1]);
    if (!text) continue;
    const timeM = chunk.match(/<time[^>]*datetime="([^"]+)"/i);
    const publishedAt = timeM ? Date.parse(timeM[1]) : NaN;
    const ch = a.channel || channel;
    const id = `${ch}/${a.id}`;
    out.push({
      key: `tg:${id}`,
      source: 'tg',
      channel: ch,
      id,
      text,
      url: `https://t.me/${ch}/${a.id}`,
      publishedAt: Number.isFinite(publishedAt) ? publishedAt : Date.now(),
    });
  }
  const map = new Map(out.map((x) => [x.key, x]));
  return [...map.values()].sort((a, b) => a.publishedAt - b.publishedAt);
}
function fetchTimeout(url, opts = {}, ms = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}
async function fetchTelegramNews(channel) {
  const res = await fetchTimeout(`https://t.me/s/${encodeURIComponent(channel)}`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'Accept-Language': 'ru,en;q=0.9',
    },
  });
  if (!res.ok) throw new Error(`t.me HTTP ${res.status}`);
  const html = await res.text();
  return parseTelegramPreview(html, channel);
}
const WIKI_LABELS = {
  FIX: 'Исправлено',
  ADD: 'Добавлено',
  CHANGE: 'Изменено',
  UPDATE: 'Обновлено',
  IMPROVE: 'Улучшено',
  DELETE: 'Удалено',
  REMOVE: 'Удалено',
};
function parseWikiChangelogList(html) {
  const src = String(html || '');
  const out = [];
  const seen = new Set();
  const re = /href="(?:https:\/\/wiki\.russia\.online)?\/ru\/changelogs\/(\d+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(src))) {
    const id = m[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const block = m[2];
    const timeM = block.match(/dateTime="([^"]+)"/i) || block.match(/datetime="([^"]+)"/i);
    const titleM = block.match(/<span[^>]*>([\s\S]*?)<\/span>/i);
    const title = stripHtml(titleM ? titleM[1] : `Сборка #${id}`);
    const ts = timeM ? Date.parse(timeM[1]) : NaN;
    out.push({ id, title, date: Number.isFinite(ts) ? ts : Date.now() });
  }
  return out.sort((a, b) => b.date - a.date);
}
function parseWikiChangelogPage(html, id, meta = {}) {
  const src = String(html || '');
  const titleM = src.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const title = stripHtml(titleM ? titleM[1] : (meta.title || `Сборка #${id}`)) || `Сборка #${id}`;
  const items = [];
  let hasTech = false;
  const itemRe = /<div class="flex items-start gap-2\.5"><span[^>]*>([^<]+)<\/span><div>([\s\S]*?)<\/div><\/div>/gi;
  let m;
  while ((m = itemRe.exec(src))) {
    const rawLabel = stripHtml(m[1]).toUpperCase();
    const label = WIKI_LABELS[rawLabel] || rawLabel;
    const text = stripHtml(m[2]);
    if (!text) continue;
    if (/^(FIX|BUG|BUGFIX|HOTFIX|FIXES)$/.test(rawLabel)) hasTech = true;
    items.push(label ? `• ${label}: ${text}` : `• ${text}`);
  }
  const text = items.join('\n');
  return {
    key: `wiki:changelog:${id}`,
    source: 'wiki',
    channel: 'changelog',
    id: String(id),
    title,
    text,
    hasTech,
    url: `https://wiki.russia.online/ru/changelogs/${id}`,
    publishedAt: Number(meta.date) || Date.now(),
  };
}
async function fetchWikiChangelogs() {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    'Accept-Language': 'ru,en;q=0.9',
  };
  const res = await fetchTimeout(WIKI_CHANGELOG_URL, { headers });
  if (!res.ok) throw new Error(`wiki HTTP ${res.status}`);
  const html = await res.text();
  const entries = parseWikiChangelogList(html).slice(0, 6);
  const known = new Set((db.news || []).map((n) => n.key));
  const out = [];
  for (const entry of entries) {
    const key = `wiki:changelog:${entry.id}`;
    if (known.has(key)) continue;
    const pageUrl = `https://wiki.russia.online/ru/changelogs/${entry.id}`;
    const pageRes = await fetchTimeout(pageUrl, { headers });
    if (!pageRes.ok) continue;
    const pageHtml = await pageRes.text();
    const item = parseWikiChangelogPage(pageHtml, entry.id, entry);
    if (item.text) out.push(item);
  }
  return out;
}
function cleanDiscordText(raw) {
  return String(raw || '')
    .replace(/<a?:\w+:\d+>/g, '')
    .replace(/<@&?\d+>/g, '@упоминание')
    .replace(/<#\d+>/g, '#канал')
    .replace(/<@!?\d+>/g, '@пользователь')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 ($2)')
    .replace(/\*\*|__|~~|\|\||`+/g, '')
    .replace(/\r/g, '')
    .trim();
}
function parseDiscordMessages(arr, channelId) {
  const out = [];
  for (const m of Array.isArray(arr) ? arr : []) {
    if (!m || !m.id) continue;
    const parts = [];
    if (m.content) parts.push(cleanDiscordText(m.content));
    for (const e of Array.isArray(m.embeds) ? m.embeds : []) {
      if (e.title) parts.push(cleanDiscordText(e.title));
      if (e.description) parts.push(cleanDiscordText(e.description));
      for (const f of Array.isArray(e.fields) ? e.fields : []) {
        if (f.name || f.value) parts.push(cleanDiscordText(`${f.name || ''}${f.name && f.value ? ': ' : ''}${f.value || ''}`));
      }
    }
    const text = parts.filter(Boolean).join('\n').trim();
    if (!text) continue;
    const id = String(m.id);
    const url = DISCORD_GUILD_ID
      ? `https://discord.com/channels/${DISCORD_GUILD_ID}/${channelId}/${id}`
      : '';
    out.push({
      key: `discord:${channelId}:${id}`,
      source: 'discord',
      channel: channelId,
      id,
      text,
      url,
      publishedAt: Date.parse(m.timestamp) || Date.now(),
    });
  }
  return out.sort((a, b) => a.publishedAt - b.publishedAt);
}
async function fetchDiscordNews(channelId) {
  if (!DISCORD_BOT_TOKEN) throw new Error('DISCORD_BOT_TOKEN is not set');
  const res = await fetchTimeout(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages?limit=20`, {
    headers: {
      Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
      'User-Agent': 'HelperByTeiker/1.0',
    },
  });
  if (!res.ok) throw new Error(`discord HTTP ${res.status}`);
  const data = await res.json();
  return parseDiscordMessages(data, channelId);
}
const NEWS_ALERT_PATTERNS = [
  /(?<![a-zа-я0-9])техническ(?:ие|их|ими|им|ого|ий)?\s+(?:работ|перерыв|обслуж|сбо|проблем)/u,
  /(?<![a-zа-я0-9])тех\.?\s*работ/u,
  /(?<![a-zа-я0-9])техработ/u,
  /(?<![a-zа-я0-9])профилактическ(?:ие|их|ими)?\s+(?:работ|обслуж)/u,
  /(?<![a-zа-я0-9])профилакт/u,
  /(?<![a-zа-я0-9])ремонтн(?:ые|ых|ыми)?\s+работ/u,
  /(?<![a-zа-я0-9])ремонт\s+сервер/u,
  /(?<![a-zа-я0-9])сервер\s+(?:недоступ|не\s+работа|отключ|лежит|упал)/u,
  /(?<![a-zа-я0-9])неполадк/u,
  /(?<![a-zа-я0-9])сбо(?:й|я|и|ев|ем|ях)(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])ошибк(?:а|и|у|ой|ок|ах|ам|ами)?(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])баг(?:и|ов|ам|ами|ах)?(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])вылет(?:ы|ов|а|ом|е|ит|ает|ают|ел|ела|ели)?(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])лаг(?:и|ов|ает|ают|ало|нуть|нуло)?(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])зависа(?:ет|ют|ние|ния|ний|л|ла)(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])недоступ(?:ен|на|но|ны|ность)?(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])не\s+работа(?:ет|ют|ло)(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])отключ(?:ен|ена|ено|ены|ение|или)(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])дисконнект/u,
  /(?<![a-zа-я0-9])(?:maintenance|downtime|crash|hotfix|bugfix|rollback)(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])авари(?:я|и|ю|ей)(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])исправлен(?:а|о|ы|ие|ных|ную|ной)?\s+(?:проблем|ошибк|вылет|баг|лаг|зависан|некоррект|отображен|работ)/u,
  /(?<![a-zа-я0-9])исправил(?:и|а)?\s+(?:проблем|ошибк|вылет|баг|лаг|зависан|некоррект|отображен|работ)/u,
  /(?<![a-zа-я0-9])фикс(?:ы|ов|ами|ах|а|ом)?(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])починил(?:и|а)?(?![a-zа-я0-9])/u,
  /(?<![a-zа-я0-9])починк(?:а|и|у|ой)(?![a-zа-я0-9])/u,
];
function normalizeNewsText(text) {
  return String(text || '').toLowerCase().replace(/ё/g, 'е');
}
function isTechNews(text) {
  const s = normalizeNewsText(text);
  return NEWS_ALERT_PATTERNS.some((re) => re.test(s));
}
function isTechNewsItem(item) {
  if (!item) return false;
  if (item.source === 'wiki' && item.hasTech) return true;
  const text = item.title ? `${item.title}\n${item.text || ''}` : (item.text || '');
  return isTechNews(text);
}
function deriveCategories(item) {
  if (!item) return [];
  const cats = [];
  if (item.source === 'wiki') cats.push('changelog');
  if (isTechNewsItem(item)) cats.push('tech');
  if (!cats.length) cats.push('news');
  return cats;
}
function itemCategories(item) {
  if (item && Array.isArray(item.categories) && item.categories.length) return item.categories;
  return deriveCategories(item);
}
function newsSafeUrl(url) {
  const u = String(url || '');
  return /^https:\/\/(t\.me|telegram\.me|discord\.com)\//i.test(u) ? u : '';
}
function escAttr(s) {
  return esc(s).replace(/"/g, '&quot;');
}
function newsSourceLabel(item) {
  if (item.source === 'discord') return 'Discord';
  if (item.source === 'wiki') return 'Changelog';
  return 'Telegram';
}
function newsLink(item, maxLen = 110) {
  const raw = item.title ? `${item.title}: ${item.text || ''}` : (item.text || '');
  const title = esc(clipPlain(raw, maxLen));
  const url = newsSafeUrl(item.url);
  return url ? `<a href="${escAttr(url)}">${title}</a>` : title;
}
function uniqueNews(items) {
  const seen = new Set();
  return (Array.isArray(items) ? items : []).filter((n) => {
    const k = String(n.text || '').toLowerCase().replace(/\s+/g, ' ').slice(0, 70);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
function recentNews(limit = 6) {
  return uniqueNews((db.news || []).slice().sort((a, b) => b.publishedAt - a.publishedAt)).slice(0, limit);
}
function newsText() {
  const items = recentNews(6);
  if (!items.length) {
    return [
      '📰 <b>Новости · Россия Онлайн</b>',
      '<blockquote>Свежих публикаций пока нет — я слежу за официальными каналами проекта.</blockquote>',
      '',
      'Как только появятся новости или технические уведомления разработчиков, я покажу их здесь и пришлю к рестарту.',
    ].join('\n');
  }
  const lines = [
    '📰 <b>Новости · Россия Онлайн</b>',
    '<blockquote>Последние публикации из официальных каналов проекта.</blockquote>',
    '',
  ];
  for (const n of items) {
    const src = newsSourceLabel(n);
    lines.push(`• ${newsLink(n, 120)}`);
    lines.push(`  <i>${src} · ${esc(fmtShort(n.publishedAt))}</i>`);
  }
  return lines.join('\n');
}
function newsScreen(chatId, idx = 0) {
  const items = recentNews(8);
  if (!items.length) {
    return {
      text: [
        brandLine('НОВОСТИ'),
        '',
        '<blockquote>Свежих публикаций пока нет — я слежу за официальными каналами проекта.</blockquote>',
        '',
        '<i>Загляни позже или обнови экран.</i>',
      ].join('\n'),
      keyboard: navKeyboard('news'),
    };
  }
  const total = items.length;
  const i = ((Number(idx) || 0) % total + total) % total;
  const item = items[i];
  const src = newsSourceLabel(item);
  const lines = [
    brandLine('НОВОСТИ'),
    '',
    `<blockquote><b>Публикация ${i + 1} из ${total}</b> · ${src}\n${esc(fmtShort(item.publishedAt))}</blockquote>`,
    '',
  ];
  if (item.title) lines.push(`<b>${esc(clip(item.title, 120))}</b>`, '');
  lines.push(`<blockquote>${esc(clip(item.text || '', 2800))}</blockquote>`);
  const url = newsSafeUrl(item.url);
  const rows = [];
  if (url) rows.push([{ text: '🔗 Открыть публикацию', url }]);
  rows.push([
    { text: '‹ Назад', callback_data: 'nw:' + ((i - 1 + total) % total) },
    { text: `${i + 1} / ${total}`, callback_data: 'noop' },
    { text: 'Вперёд ›', callback_data: 'nw:' + ((i + 1) % total) },
  ]);
  rows.push([{ text: '◈ Меню', callback_data: 'menu' }]);
  return { text: lines.join('\n'), keyboard: { inline_keyboard: rows } };
}
function buildNewsDigest(now = Date.now(), prefs = null) {
  let items = uniqueNews((db.news || [])
    .filter((n) => n.publishedAt >= now - 24 * 3600 * 1000 && n.publishedAt <= now + 120000)
    .sort((a, b) => b.publishedAt - a.publishedAt));
  if (prefs) items = items.filter((n) => itemCategories(n).some((c) => prefs[c] !== false));
  items = items.slice(0, 5);
  if (!items.length) {
    return ['<b>📰 Что нового</b>', '<i>За последние 24 часа новых публикаций по выбранным темам не было.</i>'].join('\n');
  }
  const lines = ['<b>📰 Что нового к рестарту</b>'];
  for (const n of items) lines.push(`• ${newsLink(n, 105)}`);
  return lines.join('\n');
}
async function sendNewsCard(chatId, item, style) {
  const url = newsSafeUrl(item.url);
  const src = newsSourceLabel(item);
  let tag;
  let subtitle;
  if (style === 'tech') {
    const isWiki = item.source === 'wiki';
    tag = isWiki ? 'ТЕХНИЧЕСКИЕ ИЗМЕНЕНИЯ' : 'ТЕХУВЕДОМЛЕНИЕ';
    subtitle = isWiki
      ? '<blockquote>Официальный changelog проекта: исправления и технические правки.</blockquote>'
      : '<blockquote>Разработчики сообщают о технической проблеме или работах.</blockquote>';
  } else if (style === 'changelog') {
    tag = 'CHANGELOG';
    subtitle = '<blockquote>Официальный changelog проекта: список изменений новой сборки.</blockquote>';
  } else {
    tag = 'НОВОСТИ';
    subtitle = '<blockquote>Новая публикация из официальных каналов проекта.</blockquote>';
  }
  const lines = [brandLine(tag), subtitle, ''];
  if (item.title) lines.push(`<b>${esc(clip(item.title, 100))}</b>`, '');
  lines.push(
    `<blockquote>${esc(clip(item.text || '', style === 'tech' ? 1200 : 3000))}</blockquote>`,
    '',
    `<i>Источник: ${src} · ${esc(fmtShort(item.publishedAt))}</i>`,
  );
  const keyboard = url
    ? { inline_keyboard: [[{ text: '🔗 Открыть публикацию', url }, { text: '🏠 Меню', callback_data: 'menu' }]] }
    : menuKeyboard();
  return tg('sendMessage', {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: keyboard,
  });
}
async function sendNewsItem(item) {
  const cats = itemCategories(item);
  let sent = 0;
  for (const chatId of allTargets()) {
    const prefs = getPrefs(chatId);
    const allowed = cats.filter((c) => prefs[c] !== false);
    if (!allowed.length) continue;
    let style = 'news';
    if (cats.includes('tech') && allowed.includes('tech')) style = 'tech';
    else if (cats.includes('changelog') && allowed.includes('changelog')) style = 'changelog';
    const r = await sendNewsCard(chatId, item, style);
    if (r && r.ok) sent++;
  }
  return sent;
}
let newsPollBusy = false;
let lastNewsPollAt = 0;
async function checkNews(force = false) {
  if (newsPollBusy) return;
  if (!force && Date.now() - lastNewsPollAt < 30000) return;
  newsPollBusy = true;
  lastNewsPollAt = Date.now();
  try {
    const state = getNewsState();
    let changed = false;
    const ingest = async (source, channelKey, items) => {
      if (!Array.isArray(items) || !items.length) return;
      const scope = `${source}:${channelKey}`;
      const first = !state.channels[scope];
      if (first) {
        state.channels[scope] = { ready: true, lastPollAt: Date.now() };
        changed = true;
      }
      const known = new Set((db.news || []).map((n) => n.key));
      const fresh = [];
      for (const item of items) {
        if (!item || !item.key || known.has(item.key)) continue;
        known.add(item.key);
        item.fetchedAt = Date.now();
        item.alerted = first;
        item.categories = deriveCategories(item);
        db.news.push(item);
        fresh.push(item);
        changed = true;
      }
      if (fresh.length) {
        db.news = db.news.sort((a, b) => b.publishedAt - a.publishedAt).slice(0, 120);
        save();
        for (const item of fresh) {
          if (!first) {
            await sendNewsItem(item);
            item.alerted = true;
            save();
          }
        }
      }
    };
    for (const channel of NEWS_TG_CHANNELS) {
      try {
        const items = await fetchTelegramNews(channel);
        await ingest('tg', channel, items);
      } catch (err) {
        console.error('[news:tg]', channel, err.message);
      }
    }
    if (WIKI_CHANGELOG_URL) {
      try {
        const items = await fetchWikiChangelogs();
        await ingest('wiki', 'changelog', items);
      } catch (err) {
        console.error('[news:wiki]', err.message);
      }
    }
    for (const channelId of DISCORD_NEWS_CHANNELS) {
      if (!DISCORD_BOT_TOKEN) {
        console.error('[news:discord] DISCORD_BOT_TOKEN is not set');
        break;
      }
      try {
        const items = await fetchDiscordNews(channelId);
        await ingest('discord', channelId, items);
      } catch (err) {
        console.error('[news:discord]', channelId, err.message);
      }
    }
    if (changed) save();
  } finally {
    newsPollBusy = false;
  }
}

function moscowNow() {
  const d = new Date(Date.now() + MSK_OFFSET);
  return {
    date: d.toISOString().slice(0, 10),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

async function broadcastRestart(headerLines, keyboard, includeDigest = false) {
  const targets = targetsFor(['restart']);
  const now = Date.now();
  let sent = 0;
  for (const chatId of targets) {
    const lines = headerLines.slice();
    if (includeDigest) lines.push('', buildNewsDigest(now, getPrefs(chatId)));
    const r = await tg('sendMessage', {
      chat_id: chatId,
      text: lines.join('\n'),
      parse_mode: 'HTML',
      reply_markup: keyboard,
    });
    if (r && r.ok) sent++;
  }
  return sent;
}

async function checkRestart() {
  const { date, minutes } = moscowNow();
  const ten = 6 * 60 + 50;
  const now = 7 * 60;
  let changed = false;
  const state = getNewsState();
  if (!allTargets().length) {
    if ((minutes >= ten && minutes < ten + 5) || (minutes >= now && minutes < now + 5)) {
      console.warn('[restart] skipped: no targets (owner is not connected)');
    }
    return;
  }
  if (!targetsFor(['restart']).length) return;
  if (minutes >= ten && minutes < ten + 5 && !db.restart[date + ':10']) {
    db.restart[date + ':10'] = true;
    changed = true;
    try { await checkNews(true); } catch {}
    state.lastDigestDate = date;
    const header = [
      brandLine('РЕСТАРТ'),
      '',
      '⏰ <b>Рестарт через 10 минут</b>',
      '<blockquote>Плановый рестарт сервера начнётся в <b>07:00 МСК</b>. Успей завершить игровые дела.</blockquote>',
    ];
    await broadcastRestart(header, {
      inline_keyboard: [[
        { text: '📰 Новости', callback_data: 'news' },
        { text: '🏠 Меню', callback_data: 'menu' },
      ]],
    }, true);
  }
  if (minutes >= now && minutes < now + 5 && !db.restart[date + ':now']) {
    db.restart[date + ':now'] = true;
    changed = true;
    const needDigest = state.lastDigestDate !== date;
    if (needDigest) {
      try { await checkNews(true); } catch {}
      state.lastDigestDate = date;
    }
    const header = [
      brandLine('РЕСТАРТ'),
      '',
      '🔄 <b>Плановый рестарт сервера</b>',
      '<blockquote>Сервер уходит на рестарт — <b>07:00 МСК</b>. Скоро вернёмся.</blockquote>',
    ];
    await broadcastRestart(header, {
      inline_keyboard: [[
        { text: '📰 Новости', callback_data: 'news' },
        { text: '🏠 Меню', callback_data: 'menu' },
      ]],
    }, needDigest);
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
        text: `${brandLine('ТАЙМЕР ЗАВЕРШЁН')}\n\n⏳ <b>Время вышло</b>\n<blockquote><b>${title}</b></blockquote>`,
        reply_markup: {
          inline_keyboard: [[
            { text: '⏳ Таймеры', callback_data: 'timers' },
            { text: '◈ Меню', callback_data: 'menu' },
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

let rulesCache = null;
function loadRulesData() {
  if (rulesCache) return rulesCache;
  try {
    const file = path.join(__dirname, 'rules.json');
    rulesCache = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  } catch (err) {
    console.error('[rules]', err.message);
    rulesCache = [];
  }
  return rulesCache;
}

function findExactRule(num) {
  const q = String(num || '').trim().toLowerCase().replace(',', '.');
  if (!q) return null;
  let fallback = null;
  for (const doc of loadRulesData()) {
    for (const it of doc.items || []) {
      if (String(it.num || '').toLowerCase() !== q) continue;
      const row = { doc: doc.title, num: it.num, name: it.name, text: it.text, penalty: it.penalty };
      if (row.penalty) return row;
      fallback = fallback || row;
    }
  }
  return fallback;
}

function parseDemorganRange(penalty) {
  const s = String(penalty || '');
  const re = /demorgan\s*(?:на\s*)?(\d+)(?:\s*[-–—]\s*(\d+))?/gi;
  let min = 0;
  let max = 0;
  let matched = false;
  let m;
  while ((m = re.exec(s))) {
    matched = true;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    min += Math.min(a, b);
    max += Math.max(a, b);
  }
  return matched ? { min, max } : null;
}

const CALC_EXAMPLES = [
  ['5.1', '5.4'],
  ['5.8', '6.16'],
  ['6.8'],
];

function calcRules(query) {
  const raw = String(query || '').trim();
  if (!raw) return null;
  const allTokens = [...new Set(raw.split(/[\s,+/]+/).map((t) => t.trim().replace(',', '.')).filter(Boolean))];
  const tokens = allTokens.slice(0, 5);
  const found = [];
  const missing = [];
  for (const token of tokens) {
    const rule = findExactRule(token);
    if (rule) found.push(rule);
    else missing.push(token);
  }
  if (!found.length) return { found: [], missing, text: '' };
  let min = 0;
  let max = 0;
  const rows = found.map((r, i) => {
    const dm = parseDemorganRange(r.penalty);
    if (dm) {
      min += dm.min;
      max += dm.max;
    }
    const penalty = r.penalty ? esc(clip(String(r.penalty), 180)) : '<i>не указано</i>';
    return [
      `<b>${pad2(i + 1)} · Пункт ${esc(String(r.num || ''))}</b>${r.name ? ` — ${esc(clip(r.name, 60))}` : ''}`,
      `<i>${esc(clip(r.doc || 'Правила', 80))}</i>`,
      `<blockquote>${esc(clip(r.text || '', 260))}</blockquote>`,
      `⚠️ ${penalty}`,
    ].join('\n');
  });
  const total = max > 0 ? (min === max ? `${min} мин` : `${min}–${max} мин`) : 'не указан';
  const lines = [
    brandLine('КАЛЬКУЛЯТОР НАКАЗАНИЙ'),
    '',
    '<blockquote>Складывает Demorgan из выбранных пунктов. Проверь итог перед выдачей.</blockquote>',
    '',
    rows.join('\n\n'),
    '',
  ];
  if (allTokens.length > tokens.length) lines.push(`<i>Учтены первые ${tokens.length} пунктов из ${allTokens.length}.</i>`, '');
  if (missing.length) lines.push(`<i>Не найдены: ${missing.map((x) => esc(clip(x, 20))).join(', ')}</i>`, '');
  lines.push(
    '⚖️ <b>ИТОГО</b>',
    `<blockquote>Demorgan: <b>${total}</b>${found.length > 1 ? `\nПунктов: <b>${found.length}</b>` : ''}</blockquote>`,
    '',
    '<i>Расчёт предварительный — сверяйся с решением администрации.</i>',
  );
  return { text: lines.join('\n'), found, missing, minMinutes: min, maxMinutes: max, minutes: max };
}

function calcKeyboard(res) {
  const rows = [];
  if (res && res.minutes > 0) {
    const nums = res.found.map((r) => String(r.num || '')).filter(Boolean).join(',');
    const numPart = Buffer.byteLength(nums, 'utf8') <= 28 ? nums : '';
    const cb = 'ct:' + res.minutes + (numPart ? ':' + numPart : '');
    rows.push([{ text: `⏳ Таймер на ${res.minutes} мин`, callback_data: cb.length <= 64 ? cb : 'ct:' + res.minutes }]);
  }
  rows.push([{ text: '⚖ Другой расчёт', callback_data: 'calc' }, { text: '◈ Меню', callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}

function calcUsageScreen() {
  const text = [
    brandLine('КАЛЬКУЛЯТОР НАКАЗАНИЙ'),
    '',
    '<blockquote>Укажи номера пунктов через пробел, запятую или «+» — бот сложит Demorgan и покажет наказания.</blockquote>',
    '',
    '<code>/calc 5.1 5.4</code>',
    '<code>/calc 5.8, 6.16</code>',
    '<code>/calc 6.8+6.21</code>',
    '',
    '<i>Из результата можно сразу поставить таймер на итоговый срок.</i>',
  ].join('\n');
  const rows = CALC_EXAMPLES.map((arr, i) => ([{
    text: `▸ ${arr.join(' + ')}`,
    callback_data: 'calcq:' + i,
  }]));
  rows.push([{ text: '◇ Правила', callback_data: 'rules' }, { text: '◈ Меню', callback_data: 'menu' }]);
  return { text, keyboard: { inline_keyboard: rows } };
}

function calcResultScreen(query) {
  const res = calcRules(query);
  if (!res) return calcUsageScreen();
  if (!res.found || !res.found.length) {
    return {
      text: [
        brandLine('КАЛЬКУЛЯТОР НАКАЗАНИЙ'),
        '',
        `❌ <b>Пункты не найдены:</b> ${esc(clip((res.missing || []).join(', '), 160))}`,
        '',
        '<blockquote>Проверь номер пункта или выбери пример кнопкой ниже.</blockquote>',
      ].join('\n'),
      keyboard: calcUsageScreen().keyboard,
    };
  }
  return { text: res.text, keyboard: calcKeyboard(res) };
}

const RAZBOR_EXAMPLES = [
  'ограбили на спавне',
  'оскорбление в чате',
  'стрельба в безопасной зоне',
];
const SEARCH_STOP = new Set([
  'что', 'это', 'как', 'если', 'или', 'меня', 'мне', 'мой', 'моя', 'мои', 'мое',
  'его', 'ее', 'их', 'был', 'была', 'были', 'быть', 'есть', 'нет', 'так', 'там',
  'тут', 'уже', 'еще', 'можно', 'нельзя', 'когда', 'где', 'кто', 'чего', 'чтобы',
  'этом', 'этого', 'этой', 'они', 'она', 'оно', 'тебя', 'тебе', 'нас', 'нам',
  'вас', 'вам', 'под', 'над', 'без', 'через', 'после', 'перед', 'между', 'около',
  'возле', 'вокруг', 'против', 'ради', 'вместо', 'кроме', 'помимо', 'внутри', 'вне',
  'вдоль', 'мимо', 'насчет', 'благодаря', 'согласно', 'наподобие', 'вроде',
  'посредством', 'путем', 'ввиду', 'вслед', 'спустя', 'смотря', 'невзирая',
  'несмотря', 'просто', 'очень', 'быстро', 'сильно', 'сейчас', 'потом', 'тогда',
]);
const WORD_SYNONYMS = { 'дм': 'dm', 'дб': 'db', 'нлр': 'nlr', 'мг': 'mg', 'пг': 'pg' };

function normalizeSearch(text) {
  return String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
}
function stemWord(word) {
  let s = String(word || '').toLowerCase().replace(/ё/g, 'е');
  if (s.length > 4) {
    s = s.replace(/(?:иями|ями|ами|иях|иям|ого|ему|ому|ыми|ими|ую|юю|ая|яя|ое|ее|ых|их|ый|ия|ии|ию|ой|ей|ах|ях|ов|ев|ам|ям|ом|ем|ым|им|а|я|о|е|ы|и|у|ю|ь|й)$/u, '');
  }
  return s.slice(0, 5);
}
function searchTokens(query) {
  const words = normalizeSearch(query).split(/\s+/).filter(Boolean);
  const out = [];
  for (const raw of words) {
    const mapped = WORD_SYNONYMS[raw] || raw;
    if (SEARCH_STOP.has(mapped)) continue;
    const st = stemWord(mapped);
    const keep = st.length >= 3 || ['dm', 'db', 'mg', 'nlr', 'pg', 'rk'].includes(st);
    if (keep && !out.includes(st)) out.push(st);
  }
  return out;
}
function analyzeSituation(query) {
  const q = String(query || '').trim();
  const stems = searchTokens(q);
  if (!stems.length) return { query: q, matches: [] };
  const scored = [];
  for (const doc of loadRulesData()) {
    const docTitle = normalizeSearch(doc.title || '');
    for (const it of doc.items || []) {
      const name = normalizeSearch(it.name || '');
      const text = normalizeSearch(it.text || '');
      if (!name && !text) continue;
      let score = 0;
      for (const st of stems) {
        if (name.includes(st)) score += 4;
        if (text.includes(st)) score += 1;
        if (docTitle.includes(st)) score += 1;
      }
      if (score >= 2) {
        scored.push({ score, doc: doc.title, num: it.num, name: it.name, text: it.text, penalty: it.penalty });
      }
    }
  }
  scored.sort((a, b) => b.score - a.score || String(a.num).localeCompare(String(b.num), 'ru', { numeric: true }));
  const matches = [];
  const seen = new Set();
  for (const r of scored) {
    const key = String(r.num || '');
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push(r);
    if (matches.length >= 4) break;
  }
  return { query: q, matches };
}
function razborScreen(query) {
  const q = String(query || '').trim();
  if (!q) {
    const rows = RAZBOR_EXAMPLES.map((example, i) => ([{
      text: `▸ ${example}`,
      callback_data: 'rz:' + i,
    }]));
    rows.push([{ text: '◇ Правила', callback_data: 'rules' }, { text: '◈ Меню', callback_data: 'menu' }]);
    return {
      text: [
        brandLine('РАЗБОР СИТУАЦИИ'),
        '',
        '<blockquote>Опиши, что произошло — бот подберёт возможные пункты правил по ключевым словам.</blockquote>',
        '',
        '<b>ПРИМЕРЫ</b>',
        '<code>/razbor ограбили на спавне</code>',
        '<code>/razbor оскорбление в чате</code>',
        '',
        '<i>Подбор предварительный и не заменяет решение администрации.</i>',
      ].join('\n'),
      keyboard: { inline_keyboard: rows },
    };
  }
  const res = analyzeSituation(q);
  if (!res.matches.length) {
    return {
      text: [
        brandLine('РАЗБОР СИТУАЦИИ'),
        '',
        `<blockquote><b>Ситуация:</b> ${esc(clip(q, 150))}</blockquote>`,
        '',
        '🤔 <b>Ничего не нашёл.</b>',
        '<blockquote>Попробуй описать иначе — например: «ограбили на спавне», «стрелял в зелёной зоне».</blockquote>',
      ].join('\n'),
      keyboard: menuKeyboard(),
    };
  }
  const lines = [
    brandLine('РАЗБОР СИТУАЦИИ'),
    '',
    `<blockquote><b>Ситуация:</b> ${esc(clip(q, 160))}\n<b>Возможные пункты:</b> ${res.matches.length}</blockquote>`,
    '',
  ];
  res.matches.forEach((r, i) => {
    lines.push(`<b>${pad2(i + 1)} · Пункт ${esc(String(r.num || ''))}</b>${r.name ? ` — ${esc(clip(r.name, 80))}` : ''}`);
    lines.push(`<blockquote>${esc(clip(r.text || '', 300))}</blockquote>`);
    if (r.penalty) lines.push(`⚠️ ${esc(clip(String(r.penalty), 180))}`);
    lines.push('');
  });
  lines.push('<i>Это предварительный подбор по тексту правил — окончательное решение за администрацией.</i>');
  const rows = res.matches.map((r) => ([{
    text: `▸ ${r.num} · ${clipPlain(r.name || 'Пункт', 24)}`,
    callback_data: 'r:' + r.num,
  }]));
  rows.push([{ text: '◇ Все правила', callback_data: 'rules' }, { text: '◈ Меню', callback_data: 'menu' }]);
  return { text: lines.join('\n'), keyboard: { inline_keyboard: rows } };
}

async function sendRule(chatId, query) {
  const q = String(query || '').trim();
  if (!q) {
    await sendHtml(chatId, rulesHintText(), quickRulesKeyboard());
    return;
  }
  const items = findRules(q);
  if (!items.length) {
    await sendHtml(chatId, [
      brandLine('ПРАВИЛА'),
      '',
      '🔍 <b>Пункт не найден</b>',
      `<blockquote>По запросу «<b>${esc(clip(q, 80))}</b>» ничего не нашлось.</blockquote>`,
      '',
      '<b>КАК ИСКАТЬ</b>',
      '▸ по номеру: <code>/rules 1.1</code>',
      '▸ по названию: <code>/rules оскорбление</code>',
    ].join('\n'), rulesKeyboard());
    return;
  }
  for (const it of items) {
    const num = String(it.num || '');
    const lines = [
      brandLine('ПРАВИЛА'),
      '',
      `<b>Пункт ${esc(clip(num, 30))}</b>${it.name ? '\n<i>' + esc(clip(it.name, 160)) + '</i>' : ''}`,
      `<i>${esc(clip(it.doc || 'Правила', 100))}</i>`,
      '',
      `<blockquote>${esc(clip(it.text || '', 2800))}</blockquote>`,
    ];
    if (it.penalty) {
      lines.push('', '⚠️ <b>НАКАЗАНИЕ</b>', `<blockquote>${esc(clip(String(it.penalty), 700))}</blockquote>`);
    }
    await sendHtml(chatId, lines.join('\n'), ruleCardKeyboard(chatId, num));
  }
}

function createTimer(chatId, title, mins) {
  const createdAt = Date.now();
  const endAt = createdAt + mins * 60000;
  const id = 'b' + createdAt.toString(36) + crypto.randomBytes(2).toString('hex');
  const timer = { id, chatId, title: clip(String(title || 'Таймер'), 150), endAt, notified: false, createdAt };
  db.timers.push(timer);
  save();
  return timer;
}
function parseDurationToken(token) {
  const s = String(token || '').trim().toLowerCase();
  if (!s) return 0;
  const re = /(\d+)\s*(дн(?:я|ей)?|д|d|час(?:а|ов)?|ч|h|мин(?:ут(?:а|ы)?)?|м|m)/g;
  let total = 0;
  let consumed = 0;
  let m;
  while ((m = re.exec(s))) {
    consumed += m[0].length;
    const n = Number(m[1]);
    const u = m[2];
    if (/^(д|дн|d)/.test(u)) total += n * 1440;
    else if (/^(ч|час|h)/.test(u)) total += n * 60;
    else total += n;
  }
  return consumed === s.length && total > 0 ? total : 0;
}
function reminderUsageText() {
  return [
    brandLine('ТАЙМЕР'),
    '',
    '<blockquote>Напиши команду с длительностью и названием:\n<code>/remind 30m Деморган</code>\n<code>/remind 1h30m Колесо удачи</code></blockquote>',
    '',
    'Поддерживаются <code>m</code> (минуты), <code>h</code> (часы) и <code>d</code> (дни).',
    'Активные таймеры и кнопки отмены — в разделе <b>⏳ Таймеры</b>.',
  ].join('\n');
}
async function handleReminderCommand(chatId, text) {
  const rest = String(text || '').replace(/^\/\S+\s*/, '').trim();
  const m = rest.match(/^(\S+)\s+([\s\S]+)$/);
  if (!m) {
    await sendHtml(chatId, reminderUsageText(), menuKeyboard());
    return;
  }
  const mins = parseDurationToken(m[1]);
  const title = clip(m[2], 150);
  if (!mins || mins < 1 || mins > 60 * 24 * 30 || !title) {
    await sendHtml(chatId, '❌ <b>Не понял длительность или название</b>\n\n' + reminderUsageText(), menuKeyboard());
    return;
  }
  if (activeTimers(chatId).length >= 25) {
    await sendHtml(chatId, '⏳ <b>Слишком много активных таймеров</b>\n<blockquote>Отмени ненужные в разделе «Таймеры», затем создай новый.</blockquote>', timersKeyboard(chatId));
    return;
  }
  const timer = createTimer(chatId, title, mins);
  await sendHtml(chatId, [
    brandLine('ТАЙМЕР УСТАНОВЛЕН'),
    '',
    `<blockquote><b>${esc(timer.title)}</b>\n⏰ ${esc(fmtShort(timer.endAt))} · через ${esc(fmtDuration(timer.endAt - Date.now()))}</blockquote>`,
    '',
    `<i>ID:</i> <code>${esc(timer.id)}</code>`,
  ].join('\n'), timersKeyboard(chatId));
}

async function handleCommand(msg) {
  const chatId = msg.chat.id;
  const text = String(msg.text || '').trim();
  const cmd = text.split(/\s+/)[0].toLowerCase();
  if (cmd === '/id') {
    await sendHtml(chatId, `${brandLine('CHAT ID')}\n\n<blockquote>Твой ID для <code>ADMIN_CHAT_ID</code>:\n<code>${chatId}</code></blockquote>`, menuKeyboard());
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
  } else if (cmd === '/calc' || cmd === '/калькулятор') {
    const q = text.replace(/^\/\S+\s*/, '').trim();
    const s = q ? calcResultScreen(q) : calcUsageScreen();
    await sendHtml(chatId, s.text, s.keyboard);
  } else if (cmd === '/razbor' || cmd === '/разбор' || cmd === '/situation') {
    const q = text.replace(/^\/\S+\s*/, '').trim();
    const s = razborScreen(q);
    await sendHtml(chatId, s.text, s.keyboard);
  } else if (cmd === '/fav' || cmd === '/favorites') {
    await sendHtml(chatId, favoritesText(chatId), favoritesKeyboard(chatId));
  } else if (cmd === '/remind' || cmd === '/timer' || cmd === '/addtimer') {
    await handleReminderCommand(chatId, text);
  } else if (cmd === '/news') {
    await checkNews(true);
    const s = newsScreen(chatId, 0);
    await sendHtml(chatId, s.text, s.keyboard);
  } else if (cmd === '/settings' || cmd === '/notifications') {
    await sendHtml(chatId, settingsText(chatId), settingsKeyboard(chatId));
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
    if (data.startsWith('ns:')) {
      const key = data.slice(3);
      if (!NOTIFY_ORDER.includes(key)) {
        await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Неизвестная настройка', show_alert: true });
        return;
      }
      const prefs = getPrefs(chatId);
      prefs[key] = prefs[key] === false;
      db.prefs[chatId] = prefs;
      save();
      await tg('answerCallbackQuery', { callback_query_id: cb.id, text: `${NOTIFY_LABELS[key]}: ${prefs[key] ? 'включено' : 'выключено'}` });
      await showTextScreen(chatId, cb.message, settingsText(chatId), settingsKeyboard(chatId));
      return;
    }
    if (data.startsWith('fav:')) {
      const num = data.slice(4);
      if (!num) {
        await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Не удалось сохранить пункт', show_alert: true });
        return;
      }
      const added = toggleFavorite(chatId, num);
      await tg('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: added ? `★ Пункт ${clipPlain(num, 24)} в избранном` : `Пункт ${clipPlain(num, 24)} убран из избранного`,
      });
      await tg('editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: cb.message.message_id,
        reply_markup: ruleCardKeyboard(chatId, num),
      });
      return;
    }
    if (data.startsWith('ct:')) {
      const parts = data.split(':');
      const mins = Number(parts[1]);
      const nums = /^[0-9.,]{1,40}$/.test(parts[2] || '') ? parts[2] : '';
      if (!Number.isFinite(mins) || mins < 1 || mins > 60 * 24 * 30) {
        await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Некорректная длительность', show_alert: true });
        return;
      }
      if (activeTimers(chatId).length >= 25) {
        await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Слишком много активных таймеров', show_alert: true });
        return;
      }
      const timer = createTimer(chatId, nums ? `Наказание · ${nums}` : 'Наказание по калькулятору', mins);
      await tg('answerCallbackQuery', { callback_query_id: cb.id, text: `⏳ Таймер на ${mins} мин установлен` });
      await sendHtml(chatId, [
        brandLine('ТАЙМЕР ИЗ КАЛЬКУЛЯТОРА'),
        '',
        `<blockquote><b>${esc(timer.title)}</b>\n⏰ ${esc(fmtShort(timer.endAt))} · через ${esc(fmtDuration(timer.endAt - Date.now()))}</blockquote>`,
        '',
        `<i>ID:</i> <code>${esc(timer.id)}</code>`,
      ].join('\n'), timersKeyboard(chatId));
      return;
    }
    await tg('answerCallbackQuery', { callback_query_id: cb.id });
    if (data === 'noop') {
      return;
    } else if (data === 'status') {
      await showTextScreen(chatId, cb.message, statusText(chatId), navKeyboard('status'));
    } else if (data === 'restart') {
      await showTextScreen(chatId, cb.message, restartText(), {
        inline_keyboard: [[
          { text: '◈ Статус', callback_data: 'status' },
          { text: '◈ Меню', callback_data: 'menu' },
        ]],
      });
    } else if (data === 'timers') {
      await showTextScreen(chatId, cb.message, timersText(chatId), timersKeyboard(chatId));
    } else if (data === 'news') {
      await checkNews(true);
      const s = newsScreen(chatId, 0);
      await showTextScreen(chatId, cb.message, s.text, s.keyboard);
    } else if (data.startsWith('nw:')) {
      const s = newsScreen(chatId, Number(data.slice(3)) || 0);
      await showTextScreen(chatId, cb.message, s.text, s.keyboard);
    } else if (data === 'calc') {
      const s = calcUsageScreen();
      await showTextScreen(chatId, cb.message, s.text, s.keyboard);
    } else if (data.startsWith('calcq:')) {
      const raw = data.slice(6);
      const ex = /^\d+$/.test(raw) ? CALC_EXAMPLES[Number(raw)] : null;
      const query = ex ? ex.join(' ') : raw.replace(/,/g, ' ');
      const s = calcResultScreen(query);
      await showTextScreen(chatId, cb.message, s.text, s.keyboard);
    } else if (data === 'razbor') {
      const s = razborScreen('');
      await showTextScreen(chatId, cb.message, s.text, s.keyboard);
    } else if (data.startsWith('rz:')) {
      const idx = Number(data.slice(3));
      const s = razborScreen(RAZBOR_EXAMPLES[idx] || '');
      await showTextScreen(chatId, cb.message, s.text, s.keyboard);
    } else if (data === 'favorites') {
      await showTextScreen(chatId, cb.message, favoritesText(chatId), favoritesKeyboard(chatId));
    } else if (data.startsWith('r:')) {
      await sendRule(chatId, data.slice(2));
    } else if (data === 'rules') {
      await showTextScreen(chatId, cb.message, rulesHintText(), quickRulesKeyboard());
    } else if (data === 'feedback') {
      await showTextScreen(chatId, cb.message, feedbackText(chatId), menuKeyboard());
    } else if (data === 'settings') {
      await showTextScreen(chatId, cb.message, settingsText(chatId), settingsKeyboard(chatId));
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
      json(res, 200, {
        ok: true,
        service: 'helper-teiker-bot',
        linkedChats: Object.keys(db.keys).length,
        ownerConnected: !!db.ownerChatId,
        targets: allTargets().length,
        news: db.news.length,
        dataFile: DATA_FILE,
        time: new Date().toISOString(),
      });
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
        { command: 'news', description: 'Новости и обновления проекта' },
        { command: 'timers', description: 'Активные таймеры' },
        { command: 'remind', description: 'Напоминание: /remind 30m текст' },
        { command: 'rules', description: 'Найти пункт правил: /rules 1.1' },
        { command: 'calc', description: 'Калькулятор наказаний: /calc 5.1 5.4' },
        { command: 'razbor', description: 'Разбор ситуации по правилам' },
        { command: 'fav', description: 'Избранные пункты правил' },
        { command: 'settings', description: 'Выбрать уведомления' },
        { command: 'help', description: 'Помощь и команды' },
        { command: 'id', description: 'Узнать свой chat ID' },
      ],
    });
    tg('setChatMenuButton', { menu_button: { type: 'commands' } });
    tg('setMyShortDescription', {
      short_description: '◈ Helper by Teiker — рестарты, новости, правила и таймеры «Россия Онлайн»',
    });
    tg('setMyDescription', {
      description: [
        '◈ Helper by Teiker — твой помощник на проекте «Россия Онлайн».',
        '',
        '⏰ Предупреждаю о плановом рестарте в 07:00 МСК и присылаю дайджест новостей.',
        '📰 Слежу за новостями и официальным changelog проекта.',
        '⚠️ Сообщаю о технических ошибках и работах.',
        '📚 Помогаю найти правила, сохраняю избранные пункты.',
        '⏳ Ставлю таймеры и напоминания: /remind 30m текст.',
        '⚙ В /settings можно выбрать, какие уведомления получать.',
        '',
        'Открой меню командой /start.',
      ].join('\n'),
    });
    poll();
    checkRestart();
    checkTimers();
    checkNews();
    setInterval(checkRestart, 15000);
    setInterval(checkTimers, 10000);
    setInterval(() => { checkNews(); }, NEWS_POLL_MS);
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
  newsText,
  buildNewsDigest,
  parseTelegramPreview,
  parseDiscordMessages,
  parseWikiChangelogList,
  parseWikiChangelogPage,
  fetchWikiChangelogs,
  stripHtml,
  isTechNews,
  isTechNewsItem,
  newsSafeUrl,
  checkNews,
  cleanDiscordText,
  parseDurationToken,
  getPrefs,
  targetsFor,
  deriveCategories,
  itemCategories,
  settingsText,
  sendNewsItem,
  newsScreen,
  favoritesText,
  favoritesKeyboard,
  quickRulesKeyboard,
  ruleCardKeyboard,
  getFavorites,
  toggleFavorite,
  isFavorite,
  mainMenu,
  calcRules,
  calcResultScreen,
  calcUsageScreen,
  parseDemorganRange,
  analyzeSituation,
  razborScreen,
  createTimer,
  searchTokens,
  DATA_FILE,
};
