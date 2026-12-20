// Texts that are nearly keys, and what Node takes each for. The keys are made anew in every run.
// usage: node keys.cjs <file> [<count>], then: cargo run --release --example keys <file>
const c = require('crypto'), fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const out = process.argv[2], count = +(process.argv[3] ?? 6000), pick = a => a[c.randomInt(a.length)], pem = (k, type) => k.export({ type, format: 'pem' });
const rsa = c.generateKeyPairSync('rsa', { modulusLength: 2048 }), small = c.generateKeyPairSync('rsa', { modulusLength: 1024 }), ec = ['P-256', 'P-384', 'P-521'].map(namedCurve => c.generateKeyPairSync('ec', { namedCurve })), ed = c.generateKeyPairSync('ed25519');
const at = path.join(path.dirname(path.resolve(out)), 'certificate.pem');
fs.writeFileSync(at, pem(rsa.privateKey, 'pkcs8'), { mode: 0o600 });
const cert = execFileSync('openssl', ['req', '-x509', '-new', '-sha256', '-key', at, '-subj', '/CN=keys', '-days', '2'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
fs.unlinkSync(at);
const whole = [cert, ...[rsa, small].flatMap(k => [pem(k.privateKey, 'pkcs8'), pem(k.privateKey, 'pkcs1'), pem(k.publicKey, 'spki'), pem(k.publicKey, 'pkcs1')]), ...ec.flatMap(k => [pem(k.privateKey, 'pkcs8'), pem(k.privateKey, 'sec1'), pem(k.publicKey, 'spki')]), pem(ed.privateKey, 'pkcs8'), pem(ed.publicKey, 'spki')];
const body = t => t.split('\n').filter(l => l && !l.startsWith('-----')).join(''), head = t => t.split('\n')[0], foot = t => t.trim().split('\n').pop();
const wrap = (b, n) => (b.match(new RegExp(`.{1,${n}}`, 'g')) ?? ['']).join('\n');
const changes = [
    t => t, t => t.trim(), t => t.replace(/\n/g, '\r\n'), t => t.replace(/\n/g, '\r'), t => t.replace(/\n/g, ' '), t => t.replace(/\n/g, ''), t => t.replace(/\n/g, '\\n'), t => t.replace(/\n/g, '\n\n'), t => t.replace(/\n/g, ' \n'), t => t.replace(/\n/g, '\t\n'), t => t.replace(/\n/g, '\n '),
    t => ` ${t}`, t => `\n\n${t}`, t => `x${t}`, t => `text\n${t}text`, t => `\ufeff${t}`, t => `"${t}"`, t => `${head(t)}\n${body(t)}\n${foot(t)}`, t => `${head(t)}\n${wrap(body(t), c.randomInt(1, 120))}\n${foot(t)}\n`, t => `${head(t)}${body(t)}\n${foot(t)}`, t => `${head(t)}\n${body(t)}${foot(t)}`,
    t => t.replace(/=+/, ''), t => t.replace(/(.)\n-----END/, '$1=\n-----END'), t => body(t), t => t.toLowerCase(), t => t.replace(/-----/g, '----'), t => t.replace(foot(t), ''), t => t.replace(head(t), ''), t => t.replace('-----END ', '-----END X'), t => t.replace(/PRIVATE KEY/g, 'PUBLIC KEY'), t => t.replace(/PUBLIC KEY/g, 'PRIVATE KEY'), t => t.replace(/(RSA|EC) /g, ''), t => t.replace(/(BEGIN|END) (?=P)/g, `$1 ${pick(['RSA', 'EC', 'DSA', 'OPENSSH', 'ENCRYPTED', 'X'])} `),
    t => t.replace('-----\n', '-----\nComment: x\n\n'), t => t.replace('-----\n', '-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00112233445566778899AABBCCDDEEFF\n\n'), t => t + pick(whole), t => pick(whole) + t, t => t.slice(0, c.randomInt(t.length)) + t, t => `-----BEGIN X-----\nAAAA\n-----END X-----\n${t}`, t => `-----BEGIN X-----\n!!\n-----END X-----\n${t}`, t => `-----BEGIN X-----\n${t}`,
    t => { const i = c.randomInt(t.length); return t.slice(0, i) + t.slice(i + 1); }, t => { const i = c.randomInt(t.length); return t.slice(0, i) + pick('AZz09+/=-_ \n\té!') + t.slice(i); }, t => { const i = c.randomInt(t.length); return t.slice(0, i) + pick('AZz09+/=') + t.slice(i + 1); }, t => t.slice(0, c.randomInt(t.length)),
    t => { const b = Buffer.from(body(t), 'base64'); if (b.length) b[c.randomInt(Math.min(b.length, pick([8, 40, b.length])))] = c.randomInt(256); return `${head(t)}\n${wrap(b.toString('base64'), 64)}\n${foot(t)}\n`; }, t => `${head(t)}\n${wrap(Buffer.concat([Buffer.from(body(t), 'base64'), c.randomBytes(c.randomInt(1, 5))]).toString('base64'), 64)}\n${foot(t)}\n`,
];
const seen = (f, t) => { try { const k = f(t), d = k.asymmetricKeyDetails; return [k.type, k.asymmetricKeyType, d.modulusLength ?? d.namedCurve ?? ''].join(' '); } catch { return 'throws'; } };
const rows = [];
for (const t of whole) for (const f of changes) rows.push(f(t));
while (rows.length < count) { let t = pick(whole); for (let n = c.randomInt(1, 4); n > 0; n--) if (t.includes('\n') && body(t)) t = pick(changes)(t); rows.push(t); }
fs.writeFileSync(out, JSON.stringify(rows.map(t => [t, seen(c.createPrivateKey, t), seen(c.createPublicKey, t)])), { mode: 0o600 });
