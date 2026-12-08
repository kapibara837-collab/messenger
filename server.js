// server.js — лёгкий бэкенд: http + ws + better-sqlite3
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

// ---------- БД ----------
const db = new Database(path.join(__dirname, 'messenger.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    session TEXT,
    online INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_user TEXT NOT NULL,
    to_user TEXT NOT NULL,
    body TEXT,
    media TEXT,
    media_type TEXT,
    reply_id INTEGER,
    edited INTEGER DEFAULT 0,
    deleted INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_msg_pair ON messages(from_user, to_user, created_at);
`);
const MAX_USERS = 5;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);

// ---------- MIME ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4',
  '.webm': 'video/webm', '.ogg': 'video/ogg'
};

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req, limit = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('too_large')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---------- HTTP сервер ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    // Регистрация
    if (p === '/api/register' && req.method === 'POST') {
      const { username, password } = JSON.parse((await readBody(req, 1e6)).toString());
      if (!username || !password) return send(res, 400, { error: 'Заполните поля' });
      if (username.length < 3 || password.length < 4) return send(res, 400, { error: 'Слишком коротко' });
      const count = db.prepare('SELECT COUNT(*) c FROM users').get().c;
      if (count >= MAX_USERS) return send(res, 403, { error: 'Достигнут лимит 5 пользователей' });
      try {
        db.prepare('INSERT INTO users (username, password) VALUES (?, ?)')
          .run(username, bcrypt.hashSync(password, 10));
        return send(res, 200, { ok: true });
      } catch { return send(res, 400, { error: 'Логин занят' }); }
    }

    // Вход
    if (p === '/api/login' && req.method === 'POST') {
      const { username, password } = JSON.parse((await readBody(req, 1e6)).toString());
      const u = db.prepare('SELECT * FROM users WHERE username=?').get(username);
      if (!u || !bcrypt.compareSync(password, u.password))
        return send(res, 401, { error: 'Неверный логин или пароль' });
      const token = crypto.randomBytes(24).toString('hex');
      db.prepare('UPDATE users SET session=? WHERE id=?').run(token, u.id);
      return send(res, 200, { token, username: u.username });
    }

    // Выход
    if (p === '/api/logout' && req.method === 'POST') {
      const { token } = JSON.parse((await readBody(req, 1e6)).toString());
      db.prepare('UPDATE users SET session=NULL WHERE session=?').run(token);
      return send(res, 200, { ok: true });
    }

    // Смена пароля
    if (p === '/api/password' && req.method === 'POST') {
      const { token, oldPw, newPw } = JSON.parse((await readBody(req, 1e6)).toString());
      const u = db.prepare('SELECT * FROM users WHERE session=?').get(token);
      if (!u || !bcrypt.compareSync(oldPw, u.password))
        return send(res, 401, { error: 'Неверный старый пароль' });
      if (newPw.length < 4) return send(res, 400, { error: 'Новый пароль слишком короткий' });
      db.prepare('UPDATE users SET password=? WHERE id=?')
        .run(bcrypt.hashSync(newPw, 10), u.id);
      return send(res, 200, { ok: true });
    }

    // Список пользователей
    if (p === '/api/users' && req.method === 'GET') {
      const token = url.searchParams.get('token');
      const me = db.prepare('SELECT * FROM users WHERE session=?').get(token);
      if (!me) return send(res, 401, { error: 'auth' });
      const users = db.prepare('SELECT username, online FROM users WHERE username != ?').all(me.username);
      return send(res, 200, { me: me.username, users });
    }

    // История
    if (p === '/api/history' && req.method === 'GET') {
      const token = url.searchParams.get('token');
      const peer = url.searchParams.get('peer');
      const before = parseInt(url.searchParams.get('before') || '0');
      const me = db.prepare('SELECT * FROM users WHERE session=?').get(token);
      if (!me) return send(res, 401, { error: 'auth' });
      const rows = db.prepare(`
        SELECT * FROM messages
        WHERE ((from_user=? AND to_user=?) OR (from_user=? AND to_user=?))
          AND id < ?
        ORDER BY id DESC LIMIT 50
      `).all(me.username, peer, peer, me.username, before || Number.MAX_SAFE_INTEGER);
      return send(res, 200, rows.reverse());
    }

    // Загрузка медиа
    if (p === '/api/upload' && req.method === 'POST') {
      const token = url.searchParams.get('token');
      const me = db.prepare('SELECT * FROM users WHERE session=?').get(token);
      if (!me) return send(res, 401, { error: 'auth' });
      const buf = await readBody(req, 50 * 1024 * 1024 + 1024);
      const ext = (url.searchParams.get('ext') || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
      const name = crypto.randomBytes(12).toString('hex') + '.' + ext;
      fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
      return send(res, 200, { url: '/uploads/' + name });
    }

    // uploads
    if (p.startsWith('/uploads/')) {
      const file = path.join(UPLOAD_DIR, path.basename(p));
      if (!fs.existsSync(file)) return send(res, 404, 'not found', 'text/plain');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      return fs.createReadStream(file).pipe(res);
    }

    // Статика
    let sp = p === '/' ? '/index.html' : p;
    const file = path.join(__dirname, 'public', sp);
    if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file)) {
      return send(res, 404, 'not found', 'text/plain');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server });
const online = new Map(); // username -> Set(ws)

function broadcastToUser(username, msg) {
  const set = online.get(username);
  if (!set) return;
  const data = JSON.stringify(msg);
  for (const ws of set) if (ws.readyState === 1) ws.send(data);
}
function broadcastAll(msg) {
  for (const set of online.values())
    for (const ws of set) if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function insertMessage(from, to, body, media, mediaType, replyId) {
  const info = db.prepare(`INSERT INTO messages (from_user,to_user,body,media,media_type,reply_id,created_at)
    VALUES (?,?,?,?,?,?,?)`)
    .run(from, to, body || null, media || null, mediaType || null, replyId || null, Date.now());
  return db.prepare('SELECT * FROM messages WHERE id=?').get(info.lastInsertRowid);
}

wss.on('connection', (ws) => {
  let username = null;

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'auth') {
      const u = db.prepare('SELECT * FROM users WHERE session=?').get(msg.token);
      if (!u) { ws.send(JSON.stringify({ type: 'auth_fail' })); return ws.close(); }
      username = u.username;
      if (!online.has(username)) online.set(username, new Set());
      online.get(username).add(ws);
      db.prepare('UPDATE users SET online=1 WHERE username=?').run(username);
      ws.send(JSON.stringify({ type: 'auth_ok', username }));
      broadcastAll({ type: 'presence', username, online: true });
      return;
    }
    if (!username) return;

    if (msg.type === 'message') {
      const row = insertMessage(username, msg.to, msg.body, msg.media, msg.mediaType, msg.replyId);
      broadcastToUser(msg.to, { type: 'message', message: row });
      ws.send(JSON.stringify({ type: 'message', message: row }));
    }
    if (msg.type === 'edit') {
      const m = db.prepare('SELECT * FROM messages WHERE id=?').get(msg.id);
      if (!m || m.from_user !== username) return;
      db.prepare('UPDATE messages SET body=?, edited=1 WHERE id=?').run(msg.body, msg.id);
      const upd = { type: 'edit', id: msg.id, body: msg.body };
      broadcastToUser(m.to_user, upd);
      ws.send(JSON.stringify(upd));
    }
    if (msg.type === 'delete') {
      const m = db.prepare('SELECT * FROM messages WHERE id=?').get(msg.id);
      if (!m || m.from_user !== username) return;
      db.prepare('UPDATE messages SET deleted=1, body=NULL, media=NULL WHERE id=?').run(msg.id);
      const upd = { type: 'delete', id: msg.id };
      broadcastToUser(m.to_user, upd);
      ws.send(JSON.stringify(upd));
    }
    if (msg.type === 'typing') {
      broadcastToUser(msg.to, { type: 'typing', from: username });
    }
    if (msg.type === 'call_offer' || msg.type === 'call_answer' || msg.type === 'call_ice') {
      broadcastToUser(msg.to, { ...msg, from: username });
    }
    if (msg.type === 'call_invite') {
      for (const t of msg.to) broadcastToUser(t, { type: 'call_invite', from: username, room: msg.room });
    }
    if (msg.type === 'call_leave') {
      broadcastAll({ type: 'call_leave', from: username });
    }
  });

  ws.on('close', () => {
    if (!username) return;
    const set = online.get(username);
    if (set) {
      set.delete(ws);
      if (set.size === 0) {
        online.delete(username);
        db.prepare('UPDATE users SET online=0 WHERE username=?').run(username);
        broadcastAll({ type: 'presence', username, online: false });
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Сервер: http://localhost:' + PORT));