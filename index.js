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
const BTN_MAIN = {
  inline_keyboard: [
    [{ text: '📊 Статус', callback_data: 'status' }, { text: '⏰ До рестарта', callback_data: 'restart' }],
    [{ text: '⏱ Таймеры', callback_data: 'timers' }, { text: 'ℹ️ Помощь', callback_data: 'help' }],
  ],
};
const LOGO_URL = 'https://raw.githubusercontent.com/Teikereu/helper-telegram-bot/main/logo.png';

function nextRestartMinutes() {
  const { minutes } = moscowNow();
  return minutes < 7 * 60 ? 7 * 60 - minutes : 24 * 60 - minutes + 7 * 60;
}
function restartLine() {
  const m = nextRestartMinutes();
  return `через ${Math.floor(m / 60)} ч ${m % 60} мин`;
}
function statusText() {
  const timers = db.timers.filter((t) => !t.notified).length;
  const chats = new Set(Object.values(db.keys).map((k) => k.chatId));
  if (db.ownerChatId) chats.add(db.ownerChatId);
  return [
    '✨ <b>Helper by Teiker</b>',
    '🟢 Бот работает 24/7',
    '',
    `⏰ Рестарт сервера: <b>07:00 МСК</b> (${restartLine()})`,
    `⏱ Активных таймеров: <b>${timers}</b>`,
    `📱 Подключено чатов: <b>${chats.size}</b>`,
  ].join('\n');
}
function helpText() {
  return [
    '💜 <b>Помощь</b>',
    '',
    '<b>Команды:</b>',
    '/status — статус и время до рестарта',
    '/timers — активные таймеры',
    '/cancel ID — отменить таймер',
    '/rules 1.1 — пункт правил',
    '/id — твой chat id',
    '',
    '💬 Любое сообщение — обратная связь владельцу. Ответ придёт сюда реплаем.',
  ].join('\n');
}
function timersText(chatId) {
  const my = db.timers.filter((t) => t.chatId === chatId && !t.notified);
  if (!my.length) return '⏱ <b>Активных таймеров нет.</b>\nЗапусти таймер наказания в приложении Helper by Teiker.';
  const lines = my.map((t) => `• <b>${esc(t.title)}</b>\n  до ${new Date(t.endAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} · <code>${esc(t.id)}</code>`);
  return '⏱ <b>Активные таймеры</b>\n\n' + lines.join('\n\n');
}
async function sendWelcome(chatId, isOwner, linked) {
  const lines = [];
  if (isOwner) lines.push('👑 <b>Ты — владелец бота Helper by Teiker.</b>', '');
  lines.push(
    '✨ <b>Helper by Teiker</b>',
    'Я на связи 24/7 и слежу за сервером.',
    '',
    '🟣 <b>Что я умею</b>',
    '⏰ Напомню о плановом рестарте в <b>07:00 МСК</b>',
    '⏳ Пришлю уведомление, когда закончится наказание',
    '💬 Передам обращение владельцу и верну ответ',
    '',
    linked
      ? '✅ Telegram уже подключён к приложению.'
      : '🔗 Чтобы включить уведомления, нажми <b>«Включить уведомления в Telegram»</b> в приложении Helper by Teiker.',
    '',
    'Команды: /status · /help'
  );
  const caption = lines.join('\n');
  const photo = await tg('sendPhoto', { chat_id: chatId, photo: LOGO_URL, caption, parse_mode: 'HTML', reply_markup: BTN_MAIN });
  if (!photo || !photo.ok) {
    await tg('sendMessage', { chat_id: chatId, text: caption, parse_mode: 'HTML', reply_markup: BTN_MAIN });
  }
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

async function broadcast(text) {
  for (const chatId of allTargets()) {
    await tg('sendMessage', { chat_id: chatId, text });
  }
}

function moscowNow() {
  const d = new Date(Date.now() + 3 * 3600 * 1000);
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
    await broadcast('⏰ Через 10 минут плановый рестарт сервера (07:00 МСК).');
  }
  if (minutes >= now && minutes < now + 5 && !db.restart[date + ':now']) {
    db.restart[date + ':now'] = true;
    changed = true;
    await broadcast('🔄 Плановый рестарт сервера — 07:00 МСК.');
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
      await tg('sendMessage', {
        chat_id: t.chatId,
        text: `⏰ Таймер завершён: ${t.title}`,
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
  const items = findRules(query);
  if (!items.length) {
    await tg('sendMessage', { chat_id: chatId, text: 'Пункт не найден. Например: /rules 1.1' });
    return;
  }
  for (const it of items) {
    const parts = [`${it.doc} — п. ${it.num}`, it.name || '', it.text || ''];
    if (it.penalty) parts.push('Наказание: ' + it.penalty);
    await tg('sendMessage', { chat_id: chatId, text: parts.filter(Boolean).join('\n') });
  }
}

async function handleCommand(msg) {
  const chatId = msg.chat.id;
  const text = String(msg.text || '').trim();
  const cmd = text.split(/\s+/)[0].toLowerCase();
  if (cmd === '/id') {
    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `🆔 Твой chat id: <code>${chatId}</code>` });
  } else if (cmd === '/help') {
    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: helpText(), reply_markup: BTN_MAIN });
  } else if (cmd === '/status') {
    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: statusText(), reply_markup: BTN_MAIN });
  } else if (cmd === '/timers') {
    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: timersText(chatId), reply_markup: BTN_MAIN });
  } else if (cmd === '/cancel') {
    const id = text.split(/\s+/)[1];
    const idx = db.timers.findIndex((t) => t.chatId === chatId && t.id === id && !t.notified);
    if (idx < 0) {
      await tg('sendMessage', { chat_id: chatId, text: '❌ Таймер не найден. Посмотри /timers' });
    } else {
      db.timers.splice(idx, 1);
      save();
      await tg('sendMessage', { chat_id: chatId, text: '✅ Таймер отменён.' });
    }
  } else if (cmd === '/rules' || cmd === '/rule') {
    await sendRule(chatId, text.split(/\s+/).slice(1).join(' '));
  } else {
    await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '🤔 Неизвестная команда. Список: /help' });
  }
}

async function handleUpdate(update) {
  const cb = update.callback_query;
  if (cb && cb.message && cb.message.chat) {
    await tg('answerCallbackQuery', { callback_query_id: cb.id });
    const chatId = cb.message.chat.id;
    const data = cb.data || '';
    if (data === 'status' || data === 'restart') {
      await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: statusText(), reply_markup: BTN_MAIN });
    } else if (data === 'timers') {
      await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: timersText(chatId), reply_markup: BTN_MAIN });
    } else if (data === 'help') {
      await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: helpText(), reply_markup: BTN_MAIN });
    }
    return;
  }
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const chatId = msg.chat.id;
  const text = String(msg.text || '').trim();
  if (!text) return;

  let becameOwner = false;
  if (!db.ownerChatId) {
    db.ownerChatId = chatId;
    becameOwner = true;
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
      await tg('sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text: '✅ <b>Telegram подключён к Helper by Teiker</b>\n\nСюда будут приходить уведомления о рестартах, наказаниях и ответы на обращения.\n\nКоманды: /status · /help',
        reply_markup: BTN_MAIN,
      });
    } else {
      await sendWelcome(chatId, becameOwner, false);
    }
    return;
  }

  if (chatId === db.ownerChatId) {
    if (msg.reply_to_message) {
      const target = db.feedback[String(msg.reply_to_message.message_id)];
      if (target) {
        await tg('sendMessage', { chat_id: target, text });
        await tg('sendMessage', { chat_id: chatId, text: '✅ Ответ отправлен пользователю.' });
        return;
      }
    }
    if (text.startsWith('/')) {
      await handleCommand(msg);
      return;
    }
    await tg('sendMessage', {
      chat_id: chatId,
      text: 'ℹ️ Ты владелец бота. Сообщения пользователей и заявки из кнопки «Обратная связь» в приложении приходят сюда автоматически. Ответить пользователю можно реплаем.',
    });
    return;
  }

  const own = db.ownerChatId;
  const fwd = await tg('sendMessage', {
    chat_id: own,
    text: `📩 Обращение от ${tag(msg.from)} (${chatId}):\n\n${text}`,
  });
  if (fwd && fwd.ok && fwd.result && fwd.result.message_id) {
    db.feedback[String(fwd.result.message_id)] = chatId;
    save();
  }
  await tg('sendMessage', { chat_id: chatId, text: '✅ Сообщение передано администратору. Ответ придёт сюда.' });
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
      const r = await tg('sendMessage', {
        chat_id: db.ownerChatId,
        text: `📩 Обратная связь из Helper by Teiker\n\n${text}${contact ? '\n\nКонтакт: ' + contact : ''}`,
      });
      json(res, r && r.ok ? 200 : 502, { ok: !!(r && r.ok) });
      return;
    }
    const user = auth(req);
    if (url.pathname === '/api/notify' && req.method === 'POST') {
      if (!user) { json(res, 401, { ok: false, error: 'bad api key' }); return; }
      const body = await readBody(req);
      const text = String(body.text || '').slice(0, 4000);
      if (!text) { json(res, 400, { ok: false, error: 'empty text' }); return; }
      const r = await tg('sendMessage', { chat_id: user.chatId, text });
      json(res, r.ok ? 200 : 502, { ok: !!r.ok });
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

server.listen(PORT, () => {
  console.log(`[helper-bot] HTTP on :${PORT}`);
  tg('setMyCommands', {
    commands: [
      { command: 'start', description: 'Подключить уведомления / начать' },
      { command: 'status', description: 'Статус и время до рестарта' },
      { command: 'timers', description: 'Активные таймеры наказаний' },
      { command: 'rules', description: 'Найти пункт правил: /rules 1.1' },
      { command: 'help', description: 'Помощь и команды' },
      { command: 'id', description: 'Узнать свой chat id' },
    ],
  });
  poll();
  checkRestart();
  checkTimers();
  setInterval(checkRestart, 15000);
  setInterval(checkTimers, 10000);
});
