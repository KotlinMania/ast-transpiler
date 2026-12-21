// AES in GCM mode, PBKDF2 and random bytes, as Node answers them: each case is a list of calls, with what Node gave for
// each call. Among them, values that the package `cryptr` encrypted, opened step by step as it opens them.
// usage: node ciphers.cjs <file> <cryptr's folder>, then: cargo run --release --example ciphers <file> <values>,
// and:   node ciphers.cjs --check <values> <file> <cryptr's folder>, where Node's cryptr opens what js-host encrypted.
const c = require('crypto'), fs = require('fs'), path = require('path');
const Cryptr = require(path.resolve(process.argv[process.argv[2] === '--check' ? 5 : 3]));

// A value in a call: {b: hex} bytes, {u: 1} undefined, {n: text} a number JSON cannot hold, {secret: hex} and {pub: pem}
// key objects, {fn: 1} a function. Text, numbers, null and other objects are as they are.
const dec = j => j === null || typeof j !== 'object' ? j : 'b' in j ? Buffer.from(j.b, 'hex') : 'u' in j ? undefined : 'n' in j ? Number(j.n)
  : 'secret' in j ? c.createSecretKey(Buffer.from(j.secret, 'hex')) : 'pub' in j ? c.createPublicKey(j.pub) : 'fn' in j ? () => {} : j.o;
const shown = (r, o) => r === o && o !== undefined ? 'this' : Buffer.isBuffer(r) ? 'buffer ' + r.toString('hex') : typeof r === 'string' ? 'string ' + Buffer.from(r).toString('hex')
  : r === undefined ? 'undefined' : 'other ' + typeof r;
const thrown = e => `throws ${e.name} ${e.code} ${e.message}`;
function run(steps) {
  let o;
  return steps.map(([f, ...args]) => {
    try {
      const a = args.map(dec);
      if (f === 'createCipheriv' || f === 'createDecipheriv') { o = c[f](...a); return 'made'; }
      if (f === 'pbkdf2Sync') return shown(c.pbkdf2Sync(...a));
      if (f === 'randomBytes') return 'length ' + c.randomBytes(...a).length;
      if (o === undefined) return 'no object';
      return shown(o[f](...a), o);
    } catch (e) { return thrown(e); }
  });
}

if (process.argv[2] === '--check') {
  const made = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')), cross = JSON.parse(fs.readFileSync(process.argv[4], 'utf8').split('\n')[0]).cross;
  let refused = 0;
  for (const [i, value] of made) {
    const [secret, text, saltLength, pbkdf2Iterations] = cross[i];
    let got; try { got = new Cryptr(secret, { saltLength, pbkdf2Iterations }).decrypt(value); } catch (e) { got = thrown(e); }
    if (got !== text) { refused++; console.log(`${i}: Node's cryptr gives ${JSON.stringify(got).slice(0, 80)}, not ${JSON.stringify(text).slice(0, 80)}`); }
  }
  console.log(`${made.length} values js-host encrypted: ${made.length - refused} opened by Node's cryptr, ${refused} not`);
  process.exit(refused > 0 ? 1 : 0);
}

let seed = 20261220;
const next = n => (seed = seed * 48271 % 2147483647) % n, pick = all => all[next(all.length)];
const bytes = n => Buffer.from(Array.from({ length: n }, () => next(256)));
const b = buf => ({ b: buf.toString('hex') }), u = { u: 1 }, n = t => ({ n: t });
const text = len => Array.from({ length: len }, () => pick(['a', 'Z', '0', ' ', '\u00e9', '\u00ff', '\u20ac', '\ud83d\ude00', '\n', '"', '\\', '\u0000'])).join('');
const cases = [];
// through JSON first, so that both sides are given the same
const add = given => { const steps = JSON.parse(JSON.stringify(given)); cases.push([steps, run(steps)]); };
const flip = buf => { const x = Buffer.from(buf); x[next(x.length)] ^= 1 << next(8); return x; };
const parts = buf => { const cut = [0, next(buf.length + 1), next(buf.length + 1), buf.length].sort((x, y) => x - y); return [0, 1, 2].map(i => buf.subarray(cut[i], cut[i + 1])).filter((p, i) => i === 0 || p.length || next(2)); };

// What was encrypted, and opening it again: whole, in parts, with something more to authenticate, the tag set before or
// after the data, and each of tag, data and the rest changed by one bit.
const algorithms = [['aes-128-gcm', 16], ['aes-192-gcm', 24], ['aes-256-gcm', 32], ['AES-256-GCM', 32], ['id-aes128-GCM', 16]];
for (let i = 0; i < 600; i++) {
  const [name, keyLength] = pick(algorithms), ivLength = pick([16, 16, 16, 12, 12, 1, 8, 13, 32]), key = bytes(keyLength), iv = bytes(ivLength);
  const message = bytes(pick([0, 1, 5, 15, 16, 17, 31, 32, 33, 64, 100, 257])), aad = Array.from({ length: pick([0, 0, 1, 2]) }, () => bytes(pick([0, 1, 13, 16, 40, 70])));
  const options = pick([undefined, undefined, { authTagLength: 16 }, null]), out = pick([undefined, undefined, 'buffer', 'hex', 'latin1', 'binary', 'base64', 'utf8']);
  const made = [['createCipheriv', name, b(key), b(iv), options === undefined ? u : { o: options }], ...aad.map(a => ['setAAD', b(a)]), ...parts(message).map(p => ['update', b(p), u, out || u]), ['final', out || u], ['getAuthTag'], ['getAuthTag'], ['update', b(bytes(1))], ['final']];
  add(made);
  if (ivLength !== 12 && ivLength !== 16) continue;
  const e = c.createCipheriv(name, key, iv); aad.forEach(a => e.setAAD(a));
  let sealed = Buffer.concat([e.update(message), e.final()]), tag = e.getAuthTag(), extra = aad;
  const change = pick(['none', 'none', 'tag', 'data', 'aad', 'no tag']);
  if (change === 'tag') tag = flip(tag); if (change === 'data' && sealed.length) sealed = flip(sealed); if (change === 'aad' && aad.length && aad[0].length) extra = [flip(aad[0]), ...aad.slice(1)];
  const early = next(2), withTag = change === 'no tag' ? [] : [['setAuthTag', b(tag)]];
  add([['createDecipheriv', name, b(key), b(iv), options === undefined ? u : { o: options }], ...extra.map(a => ['setAAD', b(a)]), ...(early ? withTag : []), ...parts(sealed).map(p => ['update', b(p)]), ...(early ? [] : withTag), ['final', pick([u, 'utf8', 'hex'])], ['update', b(bytes(1))], ['final'], ['setAuthTag', b(tag)]]);
}

// Text in, in each encoding Node takes, and the ways in that Node refuses.
const k32 = b(bytes(32)), iv16 = b(bytes(16)), iv12 = b(bytes(12));
for (let i = 0; i < 80; i++) {
  const t = text(next(12)), enc = pick([u, 'utf8', 'utf-8', 'UTF8', 'hex', 'HEX', 'base64', 'base64url', 'latin1', 'binary', 'ascii', 'ucs2', 'utf16le', '', 5, null, 'nope', 'buffer']);
  const data = enc === 'hex' || enc === 'HEX' ? pick([bytes(next(6)).toString('hex'), 'abc', '6g61', '0']) : enc === 'base64' || enc === 'base64url' ? pick([bytes(next(9)).toString('base64'), 'YW Jj', '=', 'a']) : t;
  add([['createCipheriv', 'aes-256-gcm', k32, pick([iv16, iv12]), u], ['update', data, enc], ['update', bytes(next(4)).toString('latin1'), 'latin1', 'hex'], ['final', 'hex'], ['getAuthTag']]);
}
// Making one, and what Node says of each wrong part, alone and two at a time.
const pem = c.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' });
const keys = [k32, b(bytes(31)), b(bytes(16)), b(bytes(0)), 'k'.repeat(32), '\u00e9'.repeat(16), 5, u, null, { secret: bytes(32).toString('hex') }, { secret: bytes(16).toString('hex') }, { pub: pem }, { o: {} }];
const ivs = [iv16, iv12, b(bytes(0)), b(bytes(5)), 'x'.repeat(16), 'x'.repeat(12), '\u00e9'.repeat(8), null, u, 5, { o: [] }];
const names = ['aes-256-gcm', 'aes-128-gcm', 'aes-192-gcm', 5, u, 'nope-1', 'aes-256-cbc', 'Aes-128-Gcm'];
const optionsAll = [u, null, { o: { authTagLength: 16 } }, { o: { authTagLength: 17 } }, { o: { authTagLength: 0 } }, { o: { authTagLength: 12 } }, { o: { authTagLength: 1.5 } }, { o: { authTagLength: -1 } }, { o: { authTagLength: 2 ** 32 } }, { o: { authTagLength: '16' } }, { o: { encoding: 'hex' } }, { o: {} }, 'text'];
for (const f of ['createCipheriv', 'createDecipheriv']) {
  for (const key of keys) for (const iv of ivs) add([[f, 'aes-256-gcm', key, iv, u], ['update', 'ab'], ['final']]);
  for (const name of names) for (const key of [k32, b(bytes(16)), b(bytes(3))]) add([[f, name, key, iv16, u], ['update', 'ab']]);
  for (const options of optionsAll) for (const [key, iv] of [[k32, iv16], [b(bytes(3)), iv16], [k32, b(bytes(0))], [b(bytes(3)), b(bytes(0))]]) add([[f, 'aes-256-gcm', key, iv, options], ['update', 'ab']]);
}
// The order of calls, and what each gives when it is called out of turn.
const steps = [['update', 'ab'], ['update', b(bytes(0))], ['update', 5], ['update'], ['update', 'ab', u, 'nope'], ['update', 'ab', u, 'hex'], ['update', 'ab', u, 'latin1'], ['update', 'ab', u, 5], ['final'], ['final', 'hex'], ['final', 'utf8'], ['final', 'HEX'], ['final', 'nope'], ['final', 'buffer'], ['getAuthTag'], ['setAAD', b(bytes(3))], ['setAAD', 'z'], ['setAAD', 5], ['setAAD', b(bytes(2)), { o: { encoding: 'hex' } }], ['setAutoPadding'], ['setAutoPadding', false], ['setAuthTag', b(bytes(16))], ['setAuthTag', b(bytes(3))], ['setAuthTag', b(bytes(0))], ['setAuthTag', b(bytes(17))], ['setAuthTag', b(bytes(12))], ['setAuthTag', 'x'.repeat(16)], ['setAuthTag', '00'.repeat(16), 'hex'], ['setAuthTag', 'x'.repeat(16), 'buffer'], ['setAuthTag', 'x'.repeat(16), 'nope'], ['setAuthTag', 5]];
for (let i = 0; i < 700; i++) {
  const f = pick(['createCipheriv', 'createDecipheriv']), options = pick([u, u, { o: { authTagLength: 16 } }]);
  // a method that one of the two does not have is not called on it
  const own = steps.filter(s => s[0] !== (f === 'createCipheriv' ? 'setAuthTag' : 'getAuthTag'));
  add([[f, 'aes-256-gcm', k32, pick([iv16, iv12]), options], ...Array.from({ length: 1 + next(5) }, () => pick(own))]);
}
// What `cryptr` encrypted, opened as it opens it: the key from the secret and the salt, then the data and the tag.
const cross = [];
for (let i = 0; i < 40; i++) {
  const secret = pick(['myTotalySecretKey', text(1 + next(20)), 'a', '\u00e9t\u00e9']), plain = text(next(40)), options = pick([{}, {}, { encoding: 'base64' }, { encoding: 'latin1' }, { saltLength: 16 }, { pbkdf2Iterations: 1000 }, { saltLength: 1, pbkdf2Iterations: 3 }]);
  const saltLength = options.saltLength || 64, iterations = options.pbkdf2Iterations || 100000, value = Buffer.from(new Cryptr(secret, options).encrypt(plain), options.encoding || 'hex');
  const salt = value.subarray(0, saltLength), iv = value.subarray(saltLength, saltLength + 16), tag = value.subarray(saltLength + 16, saltLength + 32), sealed = value.subarray(saltLength + 32);
  const key = c.pbkdf2Sync(secret, salt, iterations, 32, 'sha512');
  add([['pbkdf2Sync', secret, b(salt), iterations, 32, 'sha512'], ['createDecipheriv', 'aes-256-gcm', b(key), b(iv)], ['setAuthTag', b(tag)], ['update', b(sealed)], ['final', 'utf8']]);
  if (cases[cases.length - 1][1][3] !== 'buffer ' + Buffer.from(String(plain)).toString('hex')) throw new Error('Node does not open what cryptr made');
  if (i < 25) cross.push([secret, plain, saltLength, iterations]);
}
// PBKDF2: known answers, and what Node refuses.
for (let i = 0; i < 120; i++) {
  const pw = next(2) ? text(next(30)) : b(bytes(next(30))), salt = next(2) ? text(next(30)) : b(bytes(next(30)));
  add([['pbkdf2Sync', pw, salt, pick([1, 2, 3, 1000, 4096, 100000, 1 + next(3000)]), pick([1, 16, 20, 32, 48, 64, 65, 100, 130, 1 + next(200)]), pick(['sha1', 'sha256', 'sha384', 'sha512', 'SHA512', 'Sha256', 'RSA-SHA256', 'rsa-sha1', 'sha-256', 'md5', 'nope'])]]);
}
for (const [pw, salt, it, len, digest] of [['p', 's', 0, 4, 'sha1'], ['p', 's', n('-0'), 4, 'sha1'], ['p', 's', 1.5, 4, 'sha1'], ['p', 's', n('NaN'), 4, 'sha1'], ['p', 's', n('Infinity'), 4, 'sha1'], ['p', 's', 2 ** 31, 4, 'sha1'], ['p', 's', 2 ** 33, 4, 'sha1'], ['p', 's', '1', 4, 'sha1'], ['p', 's', 1, -1, 'sha1'], ['p', 's', 1, 2 ** 33, 'sha1'], ['p', 's', 1, -(2 ** 33), 'sha1'], ['p', 's', 1, 0, 'sha1'], ['p', 's', 1, 0, 'nope'], ['p', 's', 1, 4, u], ['p', 's', 1, 4, 5], [5, 's', 1, 4, 'sha1'], ['p', 5, 1, 4, 'sha1'], [5, 5, 'x', -1, u], ['p', 5, 'x', -1, 'sha1'], [{ secret: '61' }, 's', 1, 4, 'sha1'], [null, 's', 1, 4, 'sha1'], ['', '', 1, 4, 'sha256'], ['p', 's', 1, 1.5, 'sha1'], ['p', 's', 1e21, 4, 'sha1'], ['p', 's', -1e21, 4, 'sha1']]) add([['pbkdf2Sync', pw, salt, it, len, digest]]);
// Random bytes: only how many.
for (const args of [[0], [1], [1.5], [32], [n('-0')], [-1], [n('NaN')], [n('Infinity')], [2 ** 31 - 1 + 1], [2 ** 40], ['3'], [], [null], [3, 5], [3, { fn: 1 }], [3, null]]) add([['randomBytes', ...args]]);

// one case to a line, after a line of what is about them all
fs.writeFileSync(process.argv[2], [JSON.stringify({ node: process.version, cross }), ...cases.map(x => JSON.stringify(x))].join('\n') + '\n');
console.log(`${cases.length} cases, ${cross.length} values for js-host to encrypt`);
