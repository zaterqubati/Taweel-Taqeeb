// تعقيب الموظفين - مطاعم الطويل
// خادم محلي بلا أي مكتبات خارجية. يحتاج Node.js 22.13 أو أحدث.
'use strict';
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { makeXlsx } = require('./xlsx.js');
const { serverCert, caPem } = require('./cert.js');

const PORT = Number(process.env.PORT) || 8090;
const HTTPS_PORT = Number(process.env.HTTPS_PORT) || 8443;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');
fs.mkdirSync(path.join(DATA, 'backups'), { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'taqeeb.db'));
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN('hr','tracker')), active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS areas(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS employees(id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, job TEXT NOT NULL DEFAULT '',
  area_id INTEGER REFERENCES areas(id), active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS rounds(id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), started INTEGER NOT NULL, finished INTEGER);
CREATE TABLE IF NOT EXISTS marks(round_id TEXT NOT NULL REFERENCES rounds(id), emp_id INTEGER NOT NULL REFERENCES employees(id),
  status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, PRIMARY KEY(round_id, emp_id));
CREATE INDEX IF NOT EXISTS marks_at ON marks(at);
CREATE INDEX IF NOT EXISTS marks_emp ON marks(emp_id, at);
CREATE INDEX IF NOT EXISTS rounds_started ON rounds(started);
`);

const STATUS = { present: 'حاضر', absent: 'غائب', mission: 'مهمة', leave: 'إجازة' };
const cache = new Map();
const q = (sql) => { let s = cache.get(sql); if (!s) cache.set(sql, s = db.prepare(sql)); return s; };
const setting = (k, d) => q('SELECT v FROM settings WHERE k=?').get(k)?.v ?? d;
const setSetting = (k, v) => q('INSERT INTO settings VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
function tx(fn) { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }

class Bad extends Error { constructor(msg, code = 400) { super(msg); this.code = code; } }
const text = (v, max, label) => {
  const s = String(v ?? '').trim().slice(0, max);
  if (label && !s) throw new Bad(`${label} مطلوب`);
  return s;
};

// ---- كلمات المرور والجلسات ----
const hash = (p) => { const s = crypto.randomBytes(16); return s.toString('hex') + ':' + crypto.scryptSync(p, s, 32).toString('hex'); };
const check = (p, h) => { const [s, k] = h.split(':'); return crypto.timingSafeEqual(crypto.scryptSync(p, Buffer.from(s, 'hex'), 32), Buffer.from(k, 'hex')); };
const DUMMY = hash(crypto.randomBytes(8).toString('hex'));
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const password = (p) => { p = String(p ?? ''); if (p.length < 6 || p.length > 200) throw new Bad('كلمة المرور لا تقل عن 6 خانات'); return p; };
const SESSION_DAYS = 30;
function openSession(res, uid) {
  const t = crypto.randomBytes(32).toString('hex');
  q('DELETE FROM sessions WHERE expires<?').run(Date.now());
  q('INSERT INTO sessions VALUES(?,?,?)').run(sha(t), uid, Date.now() + SESSION_DAYS * 864e5);
  res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
}
const cookie = (req) => /(?:^|;\s*)sid=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
function currentUser(req) {
  const t = cookie(req);
  return t && q(`SELECT u.id,u.name,u.username,u.role FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token=? AND s.expires>? AND u.active=1`).get(sha(t), Date.now());
}
const fails = new Map(); // محاولات الدخول الخاطئة
function throttle(key) {
  const f = fails.get(key);
  if (f && f.until < Date.now()) fails.delete(key);
  else if (f && f.n >= 8) throw new Bad('محاولات كثيرة خاطئة، انتظر 5 دقائق', 429);
}
const failed = (key) => { fails.set(key, { n: (fails.get(key)?.n || 0) + 1, until: Date.now() + 3e5 }); };
const isLocal = (req) => /^(::1|(::ffff:)?127\.)/.test(req.socket.remoteAddress || '');

// ---- يوم العمل: يبدأ من ساعة محددة حتى لا تنقسم وردية الليل ----
const startHour = () => Number(setting('startHour', '5'));
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function workDay(ms) { const d = new Date(ms); d.setHours(d.getHours() - startHour()); return dayKey(d); }
function dayRange(day) {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(day || '');
  if (!m) throw new Bad('تاريخ غير صحيح');
  const at = (add) => new Date(+m[1], m[2] - 1, +m[3] + add, startHour()).getTime();
  return [at(0), at(1)];
}
const stamp = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

const EMP = `SELECT e.id,e.code,e.name,e.job,e.area_id AS area,e.active FROM employees e`;
const areas = (all) => db.prepare(`SELECT id,name,active FROM areas ${all ? '' : 'WHERE active=1'} ORDER BY id`).all();
function latest(from, to) {
  const m = {};
  for (const r of q(`SELECT m.emp_id,m.status,m.note,m.at,u.name AS byName FROM marks m JOIN rounds r ON r.id=m.round_id
    JOIN users u ON u.id=r.user_id WHERE m.at>=? AND m.at<? ORDER BY m.at`).iterate(from, to)) m[r.emp_id] = r;
  return m;
}

function report(from, to) {
  const a = dayRange(from)[0], b = dayRange(to)[1];
  if (b <= a) throw new Bad('تاريخ البداية بعد النهاية');
  if (b - a > 370 * 864e5) throw new Bad('أقصى مدة للتقرير سنة واحدة');
  const names = Object.fromEntries(areas(true).map((x) => [x.id, x.name]));
  const rows = new Map();
  for (const e of q(EMP + ' ORDER BY e.area_id,e.name').all())
    rows.set(e.id, { ...e, areaName: names[e.area] || '', total: 0, present: 0, absent: 0, mission: 0, leave: 0, first: null, last: null, days: new Set() });
  const details = [];
  for (const m of q(`SELECT m.*,u.name AS byName FROM marks m JOIN rounds r ON r.id=m.round_id JOIN users u ON u.id=r.user_id
    WHERE m.at>=? AND m.at<? ORDER BY m.at`).iterate(a, b)) {
    const r = rows.get(m.emp_id);
    r.total++; r[m.status]++;
    if (m.status === 'present' || m.status === 'mission') { r.days.add(workDay(m.at)); }
    if (m.status === 'present') { r.first ??= m.at; r.last = m.at; }
    details.push({ ...m, e: r });
  }
  const out = [...rows.values()].filter((r) => r.active || r.total)
    .map((r) => ({ ...r, days: r.days.size, rate: r.total ? Math.round((r.present + r.mission) / r.total * 100) : null }));
  return { rows: out, details };
}

// ---- الواجهات البرمجية ----
const open = {
  'GET /api/me': (c) => ({ setup: !q('SELECT 1 FROM users LIMIT 1').get(), local: isLocal(c.req), httpsPort: HTTPS_PORT, user: c.user || null }),
  'POST /api/setup': (c) => {
    if (q('SELECT 1 FROM users LIMIT 1').get()) throw new Bad('تم الإعداد مسبقًا', 403);
    if (!isLocal(c.req)) throw new Bad('الإعداد الأول يتم من جهاز الخادم نفسه', 403);
    const r = q("INSERT INTO users(name,username,pass,role) VALUES(?,?,?,'hr')")
      .run(text(c.body.name, 80, 'الاسم'), text(c.body.username, 40, 'اسم المستخدم'), hash(password(c.body.password)));
    openSession(c.res, r.lastInsertRowid);
    return { role: 'hr' };
  },
  'POST /api/login': (c) => {
    const username = text(c.body.username, 40), key = c.req.socket.remoteAddress + '|' + username.toLowerCase();
    throttle(key);
    const u = q('SELECT * FROM users WHERE username=? AND active=1').get(username);
    const ok = check(String(c.body.password ?? '').slice(0, 200), u?.pass || DUMMY);
    if (!u || !ok) { failed(key); throw new Bad('اسم المستخدم أو كلمة المرور غير صحيحة', 401); }
    fails.delete(key);
    openSession(c.res, u.id);
    return { role: u.role };
  },
  'POST /api/logout': (c) => {
    const t = cookie(c.req); if (t) q('DELETE FROM sessions WHERE token=?').run(sha(t));
    c.res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return {};
  },
};

const signedIn = {
  'GET /api/list': () => {
    const now = Date.now(), last = latest(...dayRange(workDay(now)));
    return {
      now, areas: areas(),
      employees: q(EMP + ' WHERE e.active=1 ORDER BY e.name').all().map((e) => ({ ...e, last: last[e.id] || null })),
    };
  },
  // الجهاز يرسل "منذ كم" بدل الساعة، فلا يؤثر خطأ ساعة الآيباد على الوقت المسجل
  'POST /api/sync': (c) => {
    const { round, marks } = c.body, now = Date.now();
    const ago = (v) => { v = Number(v); return now - (v >= 0 && v < 7 * 864e5 ? Math.round(v) : 0); };
    if (!round || !/^[0-9a-f]{32}$/.test(round.id) || !Array.isArray(marks) || marks.length > 5000) throw new Bad('بيانات غير صحيحة');
    return tx(() => {
      const r = q('SELECT * FROM rounds WHERE id=?').get(round.id);
      if (r && r.user_id !== c.user.id) throw new Bad('هذه اللفة لمستخدم آخر', 403);
      if (!r) q('INSERT INTO rounds VALUES(?,?,?,NULL)').run(round.id, c.user.id, ago(round.startedAgo));
      const rejected = [];
      for (const m of marks) {
        if (!Object.hasOwn(STATUS, m.status) || !q('SELECT 1 FROM employees WHERE id=?').get(Number(m.emp))) { rejected.push(m.emp); continue; }
        q(`INSERT INTO marks VALUES(?,?,?,?,?) ON CONFLICT(round_id,emp_id) DO UPDATE SET status=excluded.status,note=excluded.note,at=excluded.at`)
          .run(round.id, Number(m.emp), m.status, text(m.note, 200), ago(m.ago));
      }
      if (round.finishedAgo != null) q('UPDATE rounds SET finished=? WHERE id=? AND finished IS NULL').run(ago(round.finishedAgo), round.id);
      return { ok: true, rejected };
    });
  },
};

const hrOnly = {
  'GET /api/live': (c) => {
    const now = Date.now(), today = workDay(now), day = c.query.get('day') || today, [a, b] = dayRange(day), last = latest(a, b);
    return {
      now, today, day, staleMin: Number(setting('staleMin', '60')), areas: areas(true),
      employees: q(EMP + ' ORDER BY e.name').all().filter((e) => e.active || last[e.id]).map((e) => ({ ...e, last: last[e.id] || null })),
      rounds: q(`SELECT r.id,r.started,r.finished,u.name AS byName,COUNT(m.emp_id) AS n,
        COALESCE(SUM(m.status='present'),0) AS present,COALESCE(SUM(m.status='absent'),0) AS absent,
        COALESCE(SUM(m.status='mission'),0) AS mission,COALESCE(SUM(m.status='leave'),0) AS leave
        FROM rounds r JOIN users u ON u.id=r.user_id LEFT JOIN marks m ON m.round_id=r.id
        WHERE r.started>=? AND r.started<? GROUP BY r.id ORDER BY r.started DESC`).all(a, b),
    };
  },
  'GET /api/employee': (c) => {
    const [a, b] = dayRange(c.query.get('day'));
    return { marks: q(`SELECT m.status,m.note,m.at,u.name AS byName FROM marks m JOIN rounds r ON r.id=m.round_id JOIN users u ON u.id=r.user_id
      WHERE m.emp_id=? AND m.at>=? AND m.at<? ORDER BY m.at`).all(Number(c.query.get('id')), a, b) };
  },
  'GET /api/report': (c) => ({ rows: report(c.query.get('from'), c.query.get('to')).rows }),
  'GET /api/report.xlsx': (c) => {
    const from = c.query.get('from'), to = c.query.get('to'), { rows, details } = report(from, to);
    const buf = makeXlsx([
      { name: 'ملخص', widths: [12, 28, 20, 20, 12, 10, 10, 10, 10, 12, 12, 12, 14], rows: [
        ['الرقم', 'الموظف', 'الوظيفة', 'المنطقة', 'التعقيبات', 'حاضر', 'غائب', 'مهمة', 'إجازة', 'أيام التواجد', ...(from === to ? ['أول حضور', 'آخر حضور'] : []), 'نسبة التواجد %'],
        ...rows.map((r) => [r.code, r.name, r.job, r.areaName, r.total, r.present, r.absent, r.mission, r.leave, r.days,
          ...(from === to ? [r.first ? stamp(r.first) : '', r.last ? stamp(r.last) : ''] : []), r.rate ?? ''])] },
      { name: 'التفاصيل', widths: [13, 10, 12, 28, 20, 10, 30, 22], rows: [
        ['يوم العمل', 'الوقت', 'الرقم', 'الموظف', 'المنطقة', 'الحالة', 'ملاحظة', 'المعقّب'],
        ...details.map((m) => [workDay(m.at), stamp(m.at), m.e.code, m.e.name, m.e.areaName, STATUS[m.status], m.note, m.byName])] },
    ]);
    c.res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="taqeeb_${from}_${to}.xlsx"`, 'Cache-Control': 'no-store' });
    c.res.end(buf);
  },
  'GET /api/admin': () => ({
    areas: areas(true), employees: q(EMP + ' ORDER BY e.active DESC,e.name').all(),
    users: q('SELECT id,name,username,role,active FROM users ORDER BY active DESC,name').all(),
    startHour: startHour(), staleMin: Number(setting('staleMin', '60')), urls: lanUrls(),
  }),
  'POST /api/area': (c) => {
    const b = c.body, n = text(b.name, 60, 'اسم المنطقة'), on = b.active === false ? 0 : 1;
    if (b.id) {
      if (!on && q('SELECT 1 FROM employees WHERE area_id=? AND active=1').get(b.id)) throw new Bad('انقل موظفي هذه المنطقة أولًا ثم أوقفها');
      q('UPDATE areas SET name=?,active=? WHERE id=?').run(n, on, b.id);
    } else q('INSERT INTO areas(name) VALUES(?)').run(n);
    return {};
  },
  'POST /api/employee': (c) => {
    const b = c.body, v = [text(b.code, 30, 'رقم الموظف'), text(b.name, 100, 'اسم الموظف'), text(b.job, 60), Number(b.area) || null, b.active === false ? 0 : 1];
    if (b.id) q('UPDATE employees SET code=?,name=?,job=?,area_id=?,active=? WHERE id=?').run(...v, b.id);
    else q('INSERT INTO employees(code,name,job,area_id,active) VALUES(?,?,?,?,?)').run(...v);
    return {};
  },
  // لصق من إكسل: الرقم | الاسم | الوظيفة | المنطقة
  'POST /api/import': (c) => tx(() => {
    let added = 0, updated = 0; const bad = [];
    String(c.body.text || '').split(/\r?\n/).forEach((line, i) => {
      if (!line.trim()) return;
      const [code, name, job = '', area = ''] = line.split(line.includes('\t') ? '\t' : /[,،;]/).map((s) => s.trim());
      if (i === 0 && /اسم|الموظف|name/i.test(name || '') && !/\d|[٠-٩]/.test(code)) return;
      if (!code || !name) { bad.push(i + 1); return; }
      let aid = null;
      if (area) {
        q('INSERT INTO areas(name) VALUES(?) ON CONFLICT(name) DO UPDATE SET active=1').run(area.slice(0, 60));
        aid = q('SELECT id FROM areas WHERE name=?').get(area.slice(0, 60)).id;
      }
      const old = q('SELECT id FROM employees WHERE code=?').get(code.slice(0, 30));
      if (old) { q('UPDATE employees SET name=?,job=COALESCE(NULLIF(?,\'\'),job),area_id=COALESCE(?,area_id),active=1 WHERE id=?').run(name.slice(0, 100), job.slice(0, 60), aid, old.id); updated++; }
      else { q('INSERT INTO employees(code,name,job,area_id) VALUES(?,?,?,?)').run(code.slice(0, 30), name.slice(0, 100), job.slice(0, 60), aid); added++; }
    });
    return { added, updated, bad };
  }),
  'POST /api/user': (c) => {
    const b = c.body, name = text(b.name, 80, 'الاسم'), username = text(b.username, 40, 'اسم المستخدم'), role = b.role === 'hr' ? 'hr' : 'tracker', on = b.active === false ? 0 : 1;
    if (b.id) {
      if (b.id === c.user.id && (!on || role !== 'hr')) throw new Bad('لا يمكنك إيقاف حسابك أو تغيير صلاحيته');
      const pass = b.password ? hash(password(b.password)) : null;
      tx(() => {
        q('UPDATE users SET name=?,username=?,role=?,active=?,pass=COALESCE(?,pass) WHERE id=?').run(name, username, role, on, pass, b.id);
        if ((pass || !on) && b.id !== c.user.id) q('DELETE FROM sessions WHERE user_id=?').run(b.id);
      });
    } else q('INSERT INTO users(name,username,pass,role) VALUES(?,?,?,?)').run(name, username, hash(password(b.password)), role);
    return {};
  },
  'POST /api/settings': (c) => {
    const h = Number(c.body.startHour), s = Number(c.body.staleMin);
    if (!Number.isInteger(h) || h < 0 || h > 12) throw new Bad('بداية يوم العمل بين 0 و 12');
    if (!Number.isInteger(s) || s < 5 || s > 720) throw new Bad('مدة التنبيه بين 5 و 720 دقيقة');
    setSetting('startHour', h); setSetting('staleMin', s);
    return {};
  },
  'POST /api/icon': (c) => {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(c.body.png || ''), buf = m && Buffer.from(m[1], 'base64');
    if (!buf || buf.readUInt32BE(0) !== 0x89504e47) throw new Bad('الصورة غير صالحة');
    fs.writeFileSync(path.join(DATA, 'icon.png'), buf);
    return {};
  },
};

// ---- الخادم ----
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.json': 'application/manifest+json; charset=utf-8' };
const PAGES = { '/': 'index.html', '/tracker': 'tracker.html', '/hr': 'hr.html', '/style.css': 'style.css', '/common.js': 'common.js', '/manifest.json': 'manifest.json', '/ipad': 'ipad.html', '/sw.js': 'sw.js' };

function readBody(req) {
  return new Promise((ok, no) => {
    const parts = []; let n = 0;
    req.on('data', (d) => { n += d.length; if (n > 4e6) { no(new Bad('الملف كبير', 413)); req.destroy(); } else parts.push(d); });
    req.on('error', no);
    req.on('end', () => { try { const b = JSON.parse(Buffer.concat(parts).toString() || '{}'); ok(b && typeof b === 'object' ? b : {}); } catch { no(new Bad('بيانات غير صحيحة')); } });
  });
}

async function handle(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  try {
    const url = new URL(req.url, 'http://x'), key = `${req.method} ${url.pathname}`;
    if (req.method === 'GET' && url.pathname === '/icon.png') {
      const own = path.join(DATA, 'icon.png');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(fs.existsSync(own) ? own : path.join(PUBLIC, 'icon.png')));
    }
    if (req.method === 'GET' && url.pathname === '/ca.crt') {
      res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Cache-Control': 'no-store' });
      return res.end(caPem(DATA));
    }
    if (req.method === 'GET' && Object.hasOwn(PAGES, url.pathname)) {
      const f = PAGES[url.pathname];
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)], 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(PUBLIC, f)));
    }
    const pick = (t) => (Object.hasOwn(t, key) ? t[key] : null);
    const user = currentUser(req);
    let fn = pick(open);
    if (!fn) {
      fn = pick(signedIn) || pick(hrOnly);
      if (!fn) throw new Bad('غير موجود', 404);
      if (!user) throw new Bad('سجّل الدخول أولًا', 401);
      if (pick(hrOnly) && user.role !== 'hr') throw new Bad('هذه الصفحة للموارد البشرية فقط', 403);
    }
    let body = {};
    if (req.method === 'POST') {
      if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new Bad('نوع غير مدعوم', 415);
      body = await readBody(req);
    }
    const out = fn({ req, res, user, body, query: url.searchParams });
    if (!res.headersSent) send(200, out);
  } catch (e) {
    if (res.headersSent) return res.end();
    if (/UNIQUE constraint/.test(e.message)) return send(409, { error: 'هذا الاسم أو الرقم مستخدم من قبل' });
    if (/FOREIGN KEY/.test(e.message)) return send(400, { error: 'المنطقة غير موجودة' });
    if (!(e instanceof Bad)) console.error(new Date().toISOString(), e);
    send(e.code > 0 ? e.code : 500, { error: e instanceof Bad ? e.message : 'حدث خطأ في الخادم' });
  }
}
const server = http.createServer(handle);
const secure = https.createServer(serverCert(DATA, lanIps()), handle);

function lanIps() {
  return Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
}
function lanUrls() { return lanIps().map((i) => `http://${i}:${PORT}/ipad`); }
function backup() { // نسخة يومية، ويُحتفظ بآخر 14 نسخة
  try {
    const dir = path.join(DATA, 'backups'), f = path.join(dir, `taqeeb_${dayKey(new Date())}.db`);
    if (!fs.existsSync(f)) db.prepare('VACUUM INTO ?').run(f);
    fs.readdirSync(dir).filter((x) => /^taqeeb_.*\.db$/.test(x)).sort().slice(0, -14).forEach((x) => fs.unlinkSync(path.join(dir, x)));
  } catch (e) { console.error('تعذر النسخ الاحتياطي', e.message); }
}
for (const s of [server, secure]) s.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${e.port} is in use. Taqeeb may already be running.` : e); process.exit(1); });
secure.listen(HTTPS_PORT, '0.0.0.0');
setInterval(() => { const c = serverCert(DATA, lanIps()); if (c) secure.setSecureContext(c); }, 6e4).unref();
server.listen(PORT, '0.0.0.0', () => {
  backup(); setInterval(backup, 36e5).unref();
  console.log(`\n  Taqeeb is running\n\n  HR computer : http://localhost:${PORT}`);
  lanUrls().forEach((u) => console.log(`  Apple only  : ${u}`));
  console.log('\n  Keep this window open.\n');
});
