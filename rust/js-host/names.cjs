// Prints src/names.rs: the names that Node's modules, `Buffer`, `URL` and `process` have. Only the names are read, so that
// the crate can stop on each one it does not answer. usage: node names.cjs > src/names.rs
const all = [], own = o => Reflect.ownKeys(o).filter(k => typeof k === 'string' && k !== 'default');
const visit = (path, ...os) => all.push([path, [...new Set(os.flatMap(own))]]);
const buffer = require('buffer'), crypto = require('crypto'), Stream = require('stream'), { KeyObject } = crypto;
visit('buffer', buffer); visit('Buffer', Buffer); visit('Buffer.prototype', Buffer.prototype);
visit('crypto', crypto); visit('crypto.constants', crypto.constants);
const secret = crypto.createSecretKey(Buffer.from('a')), pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }), up = Object.getPrototypeOf;
visit('KeyObject', KeyObject); visit('KeyObject.prototype', KeyObject.prototype); visit('SecretKeyObject.prototype', up(secret)); visit('AsymmetricKeyObject.prototype', up(up(pair.publicKey)));
visit('PublicKeyObject.prototype', up(pair.publicKey)); visit('PrivateKeyObject.prototype', up(pair.privateKey));
for (const [n, o] of [['Hmac', crypto.createHmac('sha256', 'a')], ['Sign', crypto.createSign('sha256')], ['Verify', crypto.createVerify('sha256')], ['Cipheriv', crypto.createCipheriv('aes-256-gcm', Buffer.alloc(32), Buffer.alloc(12))], ['Decipheriv', crypto.createDecipheriv('aes-256-gcm', Buffer.alloc(32), Buffer.alloc(12))]]) { const os = []; for (let p = up(o); p && p !== Object.prototype; p = up(p)) os.push(p); visit(`${n}.prototype`, ...os); }
visit('path', require('path')); visit('util', require('util'));
visit('stream', Stream); visit('stream.prototype', Stream.prototype, require('events').prototype);
visit('process', process, up(process), require('events').prototype); visit('URL', URL); visit('URL.prototype', URL.prototype);
const line = ([path, names]) => `    (${JSON.stringify(path)}, &[${names.map(n => JSON.stringify(`${path}.${n}`)).join(', ')}]),`;
console.log(`//! The names Node's modules and globals have. Printed by \`names.cjs\`.
/// The release the names are from, and the one whose answers this crate is held against.
pub const NODE: &str = ${JSON.stringify(process.version)};
pub const NAMES: &[(&str, &[&str])] = &[
${all.map(line).join('\n')}
];`);
