#!/usr/bin/env node
/* Локальный сервер Артели: HTTP API + SQLite на Node.js.
   Запуск: node server.js   (нужен Node.js 22.5+, внешние пакеты не требуются) */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 13)) {
  console.error('Нужен Node.js 22.13 или новее (node:sqlite в более ранних версиях требует особого флага), сейчас ' + process.version + '. Скачайте LTS на https://nodejs.org');
  process.exit(1);
}
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const DB_PATH = path.join(ROOT, 'database', 'artel.sqlite');
const PORT = Number(process.env.PORT) || 3000;
const SESSIONS = new Map();

let db;
try {
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('CREATE TABLE IF NOT EXISTS _write_check(x)'); db.exec('DROP TABLE _write_check'); // проверка прав на запись
} catch (e) {
  console.error('Не удалось открыть базу данных: ' + DB_PATH);
  console.error(e.message);
  console.error('Проверьте, что архив РАСПАКОВАН (а не открыт внутри проводника), папка не защищена от записи и не лежит в OneDrive/на сетевом диске.');
  process.exit(1);
}

function initDb() {
  db.exec(fs.readFileSync(path.join(ROOT, 'database', 'schema.sql'), 'utf8'));
  const addMissing = (table, cols) => {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name));
    for (const [name, decl] of cols) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
  };
  addMissing('profiles', [['role', "TEXT NOT NULL DEFAULT 'buyer'"], ['theme', "TEXT NOT NULL DEFAULT 'light'"]]);
  addMissing('products', [['category', "TEXT NOT NULL DEFAULT 'Работы мастеров'"], ['location', 'TEXT']]);
}

/* Формат хеша тот же, что был в server.py: salt_hex$pbkdf2_sha256_hex (310000 итераций) —
   существующие аккаунты в базе продолжают работать. */
const ITER = 310000;
function passwordHash(password, salt = crypto.randomBytes(16)) {
  const digest = crypto.pbkdf2Sync(password, salt, ITER, 32, 'sha256');
  return salt.toString('hex') + '$' + digest.toString('hex');
}
function passwordOk(password, stored) {
  try {
    const [salt, expected] = String(stored).split('$');
    const actual = crypto.pbkdf2Sync(password, Buffer.from(salt, 'hex'), ITER, 32, 'sha256');
    const exp = Buffer.from(expected, 'hex');
    return exp.length === actual.length && crypto.timingSafeEqual(actual, exp);
  } catch { return false; }
}

function userPayload(uid) {
  const row = db.prepare(`SELECT u.id,u.email,p.display_name,p.avatar_path,p.role,p.theme
    FROM users u LEFT JOIN profiles p ON p.user_id=u.id WHERE u.id=? AND u.is_active=1`).get(uid);
  if (!row) return null;
  return { id: row.id, name: row.display_name || row.email.split('@')[0], mail: row.email,
           role: row.role || 'buyer', theme: row.theme || 'light', avatar: row.avatar_path || '' };
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8'
};
const HIDDEN = new Set(['server.js', 'package.json']);

function sendJson(res, data, status = 200, extra = {}) {
  const raw = Buffer.from(JSON.stringify(data));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': raw.length, 'Cache-Control': 'no-store', ...extra });
  res.end(raw);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 2_000_000) { reject(new Error('Слишком большой запрос')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { const t = Buffer.concat(chunks).toString('utf8'); resolve(t ? JSON.parse(t) : {}); }
      catch { reject(new Error('Некорректный JSON')); }
    });
    req.on('error', reject);
  });
}
function sessionToken(req) {
  const m = /(?:^|;\s*)artel_session=([^;]+)/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
const currentUid = req => { const t = sessionToken(req); return t ? SESSIONS.get(t) || null : null; };
const str = v => (v === undefined || v === null ? '' : String(v));
const parseCode = code => {
  code = str(code);
  if (!code.startsWith('DB-')) return null;
  const n = Number(code.slice(3));
  return Number.isInteger(n) && n > 0 ? n : null;
};
const isUnique = e => /UNIQUE|constraint/i.test(String(e && e.message));

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400); return res.end(); }
  if (rel === '/') { res.writeHead(302, { Location: '/' + encodeURIComponent('Артель.html') }); return res.end(); }
  const file = path.normalize(path.join(ROOT, rel));
  const top = path.relative(ROOT, file).split(path.sep)[0];
  if (!file.startsWith(ROOT + path.sep) || top === 'database' || top === 'node_modules' || HIDDEN.has(top) || top.startsWith('.')) {
    res.writeHead(404); return res.end('Not found');
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

function handleGet(req, res, pathname, url) {
  const uid = currentUid(req);
  const need = () => { if (!uid) { sendJson(res, { error: 'Требуется вход' }, 401); return false; } return true; };

  if (pathname === '/api/health') return sendJson(res, { ok: true, node: process.version });
  if (pathname === '/api/session') return sendJson(res, { user: uid ? userPayload(uid) : null });
  if (pathname === '/api/products') {
    const rows = db.prepare(`SELECT p.*,u.email,pf.display_name FROM products p JOIN users u ON u.id=p.seller_id
      LEFT JOIN profiles pf ON pf.user_id=u.id WHERE p.status='published' ORDER BY p.created_at DESC`).all();
    return sendJson(res, { products: rows.map(r => ({
      code: 'DB-' + r.id, title: r.title, author: r.display_name || r.email, sellerMail: r.email,
      cat: r.category || 'Работы мастеров', price: r.price_minor / 100, desc: r.description || '',
      img: r.image_path || '', place: r.location || '', t: r.id })) });
  }
  if (pathname === '/api/profile') { if (!need()) return; return sendJson(res, { user: userPayload(uid) }); }
  if (pathname === '/api/purchases') {
    if (!need()) return;
    const rows = db.prepare(`SELECT p.id,p.product_id,p.price_minor,p.status,pr.title,rv.id AS review_id,rv.rating,rv.comment
      FROM purchases p JOIN products pr ON pr.id=p.product_id LEFT JOIN reviews rv ON rv.purchase_id=p.id
      WHERE p.buyer_id=? ORDER BY p.created_at DESC`).all(uid);
    return sendJson(res, { purchases: rows.map(r => ({ purchase_id: r.id, code: 'DB-' + r.product_id, title: r.title, status: r.status,
      review: r.review_id ? { rating: r.rating, comment: r.comment } : null })) });
  }
  if (pathname === '/api/conversations') {
    if (!need()) return;
    const rows = db.prepare(`SELECT c.id,p.id AS product_id,p.title,pf.display_name,u.email,COUNT(m.id) AS message_count
      FROM conversations c JOIN products p ON p.id=c.product_id JOIN users u ON u.id=c.seller_id
      LEFT JOIN profiles pf ON pf.user_id=u.id LEFT JOIN messages m ON m.conversation_id=c.id
      WHERE c.buyer_id=? GROUP BY c.id ORDER BY c.updated_at DESC`).all(uid);
    return sendJson(res, { conversations: rows.map(r => ({ code: 'DB-' + r.product_id, title: r.title,
      seller: r.display_name || r.email, messages: r.message_count })) });
  }
  if (pathname === '/api/messages') {
    if (!need()) return;
    const pid = parseCode(url.searchParams.get('product_code'));
    if (!pid) return sendJson(res, { messages: [] });
    const conv = db.prepare('SELECT * FROM conversations WHERE product_id=? AND (buyer_id=? OR seller_id=?) ORDER BY id DESC LIMIT 1').get(pid, uid, uid);
    if (!conv) return sendJson(res, { messages: [] });
    const rows = db.prepare('SELECT m.body,m.sent_at,m.sender_id FROM messages m WHERE m.conversation_id=? ORDER BY m.id').all(conv.id);
    return sendJson(res, { messages: rows.map(r => ({ text: r.body, at: r.sent_at, mine: r.sender_id === uid })) });
  }
  return false;
}

async function handlePost(req, res, pathname) {
  let data;
  try { data = await readBody(req); } catch (e) { return sendJson(res, { error: e.message }, 400); }

  if (pathname === '/api/register' || pathname === '/api/login') {
    const mail = str(data.mail).trim().toLowerCase(), password = str(data.pass);
    if (!mail || password.length < 8) return sendJson(res, { error: 'Укажите почту и пароль не короче 8 символов' }, 400);
    let uid;
    if (pathname === '/api/register') {
      const name = str(data.name).trim(), role = data.role === undefined ? 'buyer' : data.role;
      if (!name || !['buyer', 'author'].includes(role)) return sendJson(res, { error: 'Проверьте имя и тип аккаунта' }, 400);
      try {
        db.exec('BEGIN');
        uid = Number(db.prepare('INSERT INTO users(email,password_hash) VALUES(?,?)').run(mail, passwordHash(password)).lastInsertRowid);
        db.prepare('INSERT INTO profiles(user_id,display_name,role) VALUES(?,?,?)').run(uid, name, role);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        if (isUnique(e)) return sendJson(res, { error: 'Аккаунт с такой почтой уже существует' }, 409);
        throw e;
      }
    } else {
      const row = db.prepare('SELECT id,password_hash FROM users WHERE email=? AND is_active=1').get(mail);
      if (!row || !passwordOk(password, row.password_hash)) return sendJson(res, { error: 'Неверная почта или пароль' }, 401);
      uid = row.id;
    }
    const token = crypto.randomBytes(32).toString('base64url');
    SESSIONS.set(token, uid);
    return sendJson(res, { user: userPayload(uid) }, 200, { 'Set-Cookie': `artel_session=${token}; HttpOnly; SameSite=Lax; Path=/` });
  }
  if (pathname === '/api/logout') {
    const t = sessionToken(req); if (t) SESSIONS.delete(t);
    return sendJson(res, { ok: true }, 200, { 'Set-Cookie': 'artel_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  }

  const uid = currentUid(req);
  if (!uid) return sendJson(res, { error: 'Требуется вход' }, 401);
  const roleOf = () => (db.prepare('SELECT role FROM profiles WHERE user_id=?').get(uid) || {}).role;

  if (pathname === '/api/products') {
    const title = str(data.title).trim(), price = Number(data.price === undefined ? 0 : data.price);
    if (!title || !Number.isFinite(price) || price < 0) return sendJson(res, { error: 'Проверьте название и цену' }, 400);
    if (roleOf() !== 'author') return sendJson(res, { error: 'Добавлять товары могут только продавцы' }, 403);
    const image = str(data.image);
    if (image && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+\/=]+$/.test(image) || image.length > 1_500_000))
      return sendJson(res, { error: 'Картинка должна быть PNG, JPG или WebP до 1 МБ' }, 400);
    const r = db.prepare("INSERT INTO products(seller_id,title,description,price_minor,category,location,image_path,status) VALUES(?,?,?,?,?,?,?, 'published')")
      .run(uid, title, str(data.description), Math.round(price * 100), str(data.category || 'Работы мастеров'), str(data.location), image || null);
    return sendJson(res, { code: 'DB-' + r.lastInsertRowid }, 201);
  }
  if (pathname === '/api/purchases') {
    const created = [];
    for (const code of Array.isArray(data.codes) ? data.codes : []) {
      const pid = parseCode(code); if (!pid) continue;
      const p = db.prepare("SELECT id,seller_id,price_minor FROM products WHERE id=? AND status='published'").get(pid);
      if (!p || p.seller_id === uid) continue;
      const r = db.prepare("INSERT INTO purchases(product_id,buyer_id,seller_id,price_minor,status) VALUES(?,?,?,?, 'created')").run(pid, uid, p.seller_id, p.price_minor);
      created.push(Number(r.lastInsertRowid));
    }
    return sendJson(res, { created }, 201);
  }
  if (pathname === '/api/reviews') {
    const purchaseId = parseInt(data.purchase_id, 10) || 0, rating = parseInt(data.rating, 10) || 0, comment = str(data.comment).trim();
    const purchase = db.prepare('SELECT id,seller_id FROM purchases WHERE id=? AND buyer_id=?').get(purchaseId, uid);
    if (!purchase || rating < 1 || rating > 5) return sendJson(res, { error: 'Отзыв доступен только для вашей покупки' }, 400);
    try { db.prepare('INSERT INTO reviews(purchase_id,author_id,seller_id,rating,comment) VALUES(?,?,?,?,?)').run(purchaseId, uid, purchase.seller_id, rating, comment); }
    catch (e) { if (isUnique(e)) return sendJson(res, { error: 'Отзыв для этой покупки уже оставлен' }, 409); throw e; }
    return sendJson(res, { ok: true }, 201);
  }
  if (pathname === '/api/messages') {
    const body = str(data.text).trim(), pid = parseCode(data.product_code);
    if (!str(data.product_code).startsWith('DB-') || !body) return sendJson(res, { error: 'Некорректное сообщение' }, 400);
    if (!pid) return sendJson(res, { error: 'Некорректный товар' }, 400);
    const p = db.prepare("SELECT seller_id FROM products WHERE id=? AND status='published'").get(pid);
    if (!p || p.seller_id === uid) return sendJson(res, { error: 'Чат недоступен' }, 403);
    if (roleOf() !== 'buyer') return sendJson(res, { error: 'Писать продавцам могут покупатели' }, 403);
    const conv = db.prepare('SELECT id FROM conversations WHERE product_id=? AND buyer_id=? AND seller_id=?').get(pid, uid, p.seller_id);
    const cid = conv ? conv.id : Number(db.prepare('INSERT INTO conversations(product_id,buyer_id,seller_id) VALUES(?,?,?)').run(pid, uid, p.seller_id).lastInsertRowid);
    db.prepare('INSERT INTO messages(conversation_id,sender_id,body) VALUES(?,?,?)').run(cid, uid, body);
    db.prepare('UPDATE conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(cid);
    return sendJson(res, { ok: true }, 201);
  }
  return sendJson(res, { error: 'Not found' }, 404);
}

async function handlePut(req, res, pathname) {
  if (pathname !== '/api/profile') return sendJson(res, { error: 'Not found' }, 404);
  const uid = currentUid(req);
  if (!uid) return sendJson(res, { error: 'Требуется вход' }, 401);
  let data;
  try { data = await readBody(req); } catch (e) { return sendJson(res, { error: e.message }, 400); }
  if (Object.keys(data).some(k => !['name', 'avatar', 'theme'].includes(k))) return sendJson(res, { error: 'Недопустимые поля' }, 400);
  if ('name' in data) db.prepare('UPDATE profiles SET display_name=? WHERE user_id=?').run(str(data.name).slice(0, 120), uid);
  if ('avatar' in data) db.prepare('UPDATE profiles SET avatar_path=? WHERE user_id=?').run(str(data.avatar), uid);
  if ('theme' in data && ['light', 'dark', 'green'].includes(data.theme)) db.prepare('UPDATE profiles SET theme=? WHERE user_id=?').run(data.theme, uid);
  return sendJson(res, { user: userPayload(uid) });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  try {
    if (pathname.startsWith('/api/')) {
      if (req.method === 'GET') { if (handleGet(req, res, pathname, url) !== false) return; return sendJson(res, { error: 'Not found' }, 404); }
      if (req.method === 'POST') return await handlePost(req, res, pathname);
      if (req.method === 'PUT') return await handlePut(req, res, pathname);
      return sendJson(res, { error: 'Method not allowed' }, 405);
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
    res.writeHead(405); res.end();
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, { error: e.message }, 500); else res.end();
  }
});

initDb();
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE'
    ? `Порт ${PORT} уже занят (возможно, запущена старая копия сервера). Закройте её или запустите на другом порту: PORT=3001 node server.js`
    : e.code === 'EACCES' ? `Нет доступа к порту ${PORT} (брандмауэр/антивирус). Попробуйте другой порт: PORT=3001 node server.js`
    : e);
  process.exit(1);
});
/* без указания адреса сервер слушает и IPv4, и IPv6, поэтому localhost открывается в любом браузере */
server.listen(PORT, () => console.log(`Node ${process.version}, папка: ${ROOT}\nАртель запущена: http://localhost:${PORT}/  (страница: http://localhost:${PORT}/Артель.html)`));
