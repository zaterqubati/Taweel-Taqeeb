'use strict';
const $ = (id) => document.getElementById(id);
const STATUS = { present: 'حاضر', absent: 'غائب', mission: 'مهمة', leave: 'إجازة' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
const clock = (ms) => new Date(ms).toLocaleTimeString('ar-u-nu-latn', { hour: 'numeric', minute: '2-digit' });
const tag = (s) => `<span class="tag ${STATUS[s] ? s : 'none'}">${STATUS[s] || 'لم يُعقّب'}</span>`;
// بحث لا يتأثر بالهمزات والتاء المربوطة
const norm = (s) => String(s).toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[\u064b-\u0652]/g, '');

// داخل تطبيق أندرويد تمر الطلبات عبر التطبيق نفسه
const APP = window.TaqeebApp, waiting = new Map();
window.taqeebReply = (id, code, body) => { waiting.get(id)?.(code, body); waiting.delete(id); };
const native = (fn, ...args) => new Promise((ok, no) => {
  const id = native.n = (native.n || 0) + 1;
  waiting.set(id, (code, body) => {
    let j = {}; try { j = JSON.parse(body); } catch {}
    if (code >= 200 && code < 300) ok(j);
    else no(Object.assign(new Error(code ? j.error || 'حدث خطأ' : 'لا يوجد اتصال بالخادم'), { code }));
  });
  APP[fn](id, ...args);
});

async function api(path, body) {
  if (APP) return native('request', path, body ? JSON.stringify(body) : null);
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(path, { signal: ctl.signal, ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'حدث خطأ'), { code: r.status });
    return j;
  } catch (e) {
    if (!e.code || e.name === 'AbortError') throw Object.assign(new Error('لا يوجد اتصال بالخادم'), { code: 0 });
    throw e;
  } finally { clearTimeout(timer); }
}
const mem = (k, v) => { try { if (v === undefined) return JSON.parse(localStorage.getItem(k)); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch { return null; } };
async function logout() { await api('/api/logout', {}).catch(() => {}); location.href = '/'; }
