// One certificate with each of its bytes changed in six ways, and what Node takes the key in it for.
// usage: node certificates.cjs <file>, then: cargo run --release --example keys <file>
const c = require('crypto'), fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const out = process.argv[2], at = path.join(path.dirname(path.resolve(out)), 'certificate.pem'), rows = [];
fs.writeFileSync(at, c.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
const cert = execFileSync('openssl', ['req', '-x509', '-new', '-sha256', '-key', at, '-subj', '/CN=keys/O=An organisation/C=US', '-days', '2'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
fs.unlinkSync(at);
const der = Buffer.from(cert.split('\n').filter(l => l && l[0] !== '-').join(''), 'base64');
const seen = t => { try { const k = c.createPublicKey(t); return `${k.type} ${k.asymmetricKeyType} ${k.asymmetricKeyDetails.modulusLength}`; } catch { return 'throws'; } };
for (let i = 0; i < der.length; i++) for (const v of [0, 255, der[i] ^ 1, der[i] ^ 0x80, der[i] + 1 & 255, c.randomInt(256)]) {
    if (v === der[i]) continue;
    const d = Buffer.from(der);
    d[i] = v;
    const t = `-----BEGIN CERTIFICATE-----\n${d.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
    rows.push([t, 'throws', seen(t)]);
}
fs.writeFileSync(out, JSON.stringify(rows), { mode: 0o600 });
