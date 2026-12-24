// شهادة أمان محلية خاصة بهذا الخادم: تتيح عمل التطبيق بدون شبكة على الآيباد وتشفّر الاتصال
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const der = (t, ...c) => {
  const b = Buffer.concat(c), n = b.length;
  return Buffer.concat([Buffer.from(n < 128 ? [t, n] : n < 256 ? [t, 0x81, n] : [t, 0x82, n >> 8, n & 255]), b]);
};
const seq = (...c) => der(0x30, ...c);
const oid = (s) => {
  const [a, b, ...r] = s.split('.').map(Number), out = [a * 40 + b];
  for (let n of r) { const p = [n & 127]; while ((n = Math.floor(n / 128))) p.unshift((n & 127) | 128); out.push(...p); }
  return der(6, Buffer.from(out));
};
const TRUE = Buffer.from([1, 1, 255]);
const bits = (b, unused = 0) => der(3, Buffer.from([unused]), b);
const ext = (id, critical, v) => seq(oid(id), critical ? TRUE : Buffer.alloc(0), der(4, v));
const name = (cn) => seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from(cn)))));
const time = (ms) => der(0x17, Buffer.from(new Date(ms).toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
const ip = (s) => Buffer.from(s.split('.').map(Number));
const ALG = seq(oid('1.2.840.10045.4.3.2')); // ECDSA + SHA-256
const DAY = 864e5, CA_NAME = 'Taweel Taqeeb Local CA';

function build({ subject, publicKey, signKey, days, exts }) {
  const serial = crypto.randomBytes(16); serial[0] = (serial[0] & 0x7f) | 0x40;
  const tbs = seq(der(0xa0, der(2, Buffer.from([2]))), der(2, serial), ALG, name(CA_NAME), seq(time(Date.now() - 2 * DAY), time(Date.now() + days * DAY)),
    name(subject), publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, seq(...exts)));
  const cert = seq(tbs, ALG, bits(crypto.sign('sha256', tbs, signKey)));
  return `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
}
const keyId = (pub) => crypto.createHash('sha1').update(pub.export({ type: 'spki', format: 'der' }).subarray(-65)).digest();

// الشهادة الأم مقيّدة بعناوين الشبكات الداخلية فقط، فلا تصلح لأي موقع على الإنترنت
const NETS = [['10.0.0.0', '255.0.0.0'], ['172.16.0.0', '255.240.0.0'], ['192.168.0.0', '255.255.0.0'], ['100.64.0.0', '255.192.0.0'], ['127.0.0.0', '255.0.0.0']];
const num = (s) => ip(s).readUInt32BE(0);
const isPrivate = (s) => NETS.some(([n, m]) => ((num(s) & num(m)) >>> 0) === num(n));

function authority(dir) {
  const kf = path.join(dir, 'ca.key'), cf = path.join(dir, 'ca.crt');
  if (fs.existsSync(kf) && fs.existsSync(cf)) return { key: crypto.createPrivateKey(fs.readFileSync(kf)), pem: fs.readFileSync(cf, 'utf8') };
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const nets = NETS.map(([n, m]) => seq(der(0x87, ip(n), ip(m))));
  const pem = build({ subject: CA_NAME, publicKey, signKey: privateKey, days: 3650, exts: [
    ext('2.5.29.19', true, seq(TRUE, der(2, Buffer.from([0])))), ext('2.5.29.15', true, bits(Buffer.from([0x06]), 1)),
    ext('2.5.29.14', false, der(4, keyId(publicKey))), ext('2.5.29.30', true, seq(der(0xa0, seq(der(0x82, Buffer.from('localhost'))), ...nets)))] });
  fs.writeFileSync(kf, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(cf, pem);
  return { key: privateKey, pem };
}

let last;
// يعيد شهادة الخادم، ويجددها إذا تغيّر عنوان الجهاز أو اقترب انتهاؤها. null = لا تغيير
exports.serverCert = (dir, addresses) => {
  const ips = [...new Set(['127.0.0.1', ...addresses.filter(isPrivate)])].sort(), id = ips.join();
  if (last && last.id === id && Date.now() - last.at < 300 * DAY) return null;
  const ca = authority(dir), { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const cert = build({ subject: 'Taweel Taqeeb', publicKey, signKey: ca.key, days: 800, exts: [
    ext('2.5.29.19', true, seq()), ext('2.5.29.15', true, bits(Buffer.from([0x80]), 7)), ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))),
    ext('2.5.29.35', false, seq(der(0x80, keyId(crypto.createPublicKey(ca.key))))),
    ext('2.5.29.17', false, seq(der(0x82, Buffer.from('localhost')), ...ips.map((x) => der(0x87, ip(x)))))] });
  last = { id, at: Date.now() };
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert };
};
exports.caPem = (dir) => authority(dir).pem;
