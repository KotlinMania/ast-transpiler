// Prints src/names.rs: every property name of JavaScript's own objects, read from a fresh context in Node, and the
// names Node adds to the global object. usage: node names.cjs > src/names.rs
const vm = require('vm');
const g = vm.runInNewContext('globalThis', {}), seen = new Set(), all = [];
const name = k => typeof k === 'symbol' ? '@@' + k.description.replace('Symbol.', '') : k;
const visit = (path, o) => { if (!seen.has(o)) { seen.add(o); all.push([path, Reflect.ownKeys(o).map(name)]); } };
const own = vm.runInNewContext('Object.getOwnPropertyNames(globalThis)');
const node = Object.getOwnPropertyNames(globalThis).filter(n => !['global', '__filename', '__dirname', 'module', 'exports', 'require'].includes(n));
all.push(['', [...new Set([...own, ...node])]]);
for (const n of own) {
    const v = vm.runInNewContext(n);
    if (!v || !/object|function/.test(typeof v) || /^(globalThis|Intl|WebAssembly|Temporal|console)$/.test(n)) continue;
    visit(n, v);
    if (v.prototype) visit(n + '.prototype', v.prototype);
}
const typed = vm.runInNewContext('Object.getPrototypeOf(Uint8Array)'); // which no global names
visit('%TypedArray%', typed); visit('%TypedArray%.prototype', typed.prototype);
const line = ([path, names]) => `    (${JSON.stringify(path)}, &[${names.map(n => JSON.stringify(path ? `${path}.${n}` : n)).join(', ')}]),`;
console.log(`//! The names JavaScript defines on its own objects, and those Node adds to the global object. Printed by \`names.cjs\`
//! from Node ${process.version}. \`realm\` puts in every one the crate does not have as missing.
pub const NAMES: &[(&str, &[&str])] = &[
${all.map(line).join('\n')}
];`);
