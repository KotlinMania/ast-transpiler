// Translate one JavaScript package to one Rust crate (src/jsRustTranspiler.ts). The crate stands on rust/js-value.
//
// usage: tsx run-js.ts <package folder> <crate folder> --name <crate> [--version <version>] [--license <SPDX>]
//        [--packages <folder>] where the packages it requires are, each as `<name>-<version>/<folder>`; their crates stand beside this one
//        [--also a.js,...] files to take in beside those the package's entry reaches
//        [--only] just the files in --also, for a package with no entry
//        [--without name,...] names of the language or of Node that the package does without, as it does in a host that has fewer
//        [--text] keep the source text of each function, for a package that asks for one (`f.toString()`)
//
// What the package asks of its host, `require('crypto')` or `Buffer`, goes to rust/js-host, which answers it from libraries
// that KotlinMania has ports of. A module of Node's that is not in HOST is refused.
//
// Every refusal is printed with its file and line. The exit code is 1 when anything was refused; nothing is written then.
import * as fs from 'fs';
import * as path from 'path';
import { builtinModules } from 'module';
import { fileURLToPath } from 'url';
import { API } from 'typescript/sync';
import { JsRustTranspiler } from './src/jsRustTranspiler.js';
import { Unsupported, moduleOf } from './src/typedRustTranspiler.js';

const argv = process.argv.slice(2), opt = new Map<string, string>(), pos: string[] = [];
for (let i = 0; i < argv.length; i++) if (argv[i] === '--only' || argv[i] === '--text') opt.set(argv[i].slice(2), 'yes'); else if (argv[i].startsWith('--')) opt.set(argv[i].slice(2), argv[++i]); else pos.push(argv[i]);
const [src, out] = pos.map(p => path.resolve(p)), name = opt.get('name')!;
if (!src || !out || !name) { console.error('usage: tsx run-js.ts <package folder> <crate folder> --name <crate> [--packages <folder>]'); process.exit(2); }
const list = (k: string): string[] => (opt.get(k) ?? '').split(',').filter(Boolean);
const rust = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rust');
const HOST = ['buffer', 'crypto', 'path', 'stream', 'util'], HOST_GLOBALS = ['Buffer', 'URL', 'process'];
let host = false;
const file = (p: string): string | undefined => [p, `${p}.js`, `${p}.json`, path.join(p, 'index.js')].find(c => fs.existsSync(c) && fs.statSync(c).isFile());
const crateOf = (pkg: string): string => pkg.replace(/^@/, '').replace(/[/.]/g, '-');
const manifest = (dir: string): any => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
const pick = (v: any): string | undefined => typeof v === 'string' ? v : Array.isArray(v) ? pick(v[0]) : v && typeof v === 'object' ? pick(v['.'] ?? v.node ?? v.require ?? v.default) : undefined;
const entry = (dir: string): string | undefined => { const m = manifest(dir); return file(path.join(dir, pick(m.exports) ?? (m.main || 'index.js'))) ?? file(path.join(dir, 'index.js')); };

/** The folder of a package that this one requires. */
const packages = opt.get('packages') && path.resolve(opt.get('packages')!);
const folder = (pkg: string): string | undefined => {
    if (!packages) return undefined;
    const want = pkg.replace(/^@/, '').replace('/', '-'), hit = fs.readdirSync(packages).find(d => d.replace(/-\d+\..*$/, '') === want);
    if (!hit) return undefined;
    const inner = path.join(packages, hit); return path.join(inner, fs.readdirSync(inner).find(x => fs.statSync(path.join(inner, x)).isDirectory())!);
};
const found = new Map<string, string>(), queue: string[] = [], deps = new Set<string>();
const resolve = (rel: string, ask: string): string | undefined => {
    if (ask.startsWith('.')) { const p = file(path.resolve(src, path.dirname(rel), ask)); if (!p) return undefined; const r = path.relative(src, p); take(r); return `crate::${place(r)}`; }
    const parts = ask.split('/'), pkg = parts.splice(0, ask.startsWith('@') ? 2 : 1).join('/'), inside = path.join(src, 'node_modules', pkg), own = fs.existsSync(inside);
    const node = ask.replace(/^node:/, '');
    if (!own && builtinModules.includes(node)) { if (!HOST.includes(node)) return undefined; host = true; return `js_host::${node}`; }
    const dir = own ? inside : folder(pkg);
    const p = dir && (parts.length ? file(path.join(dir, manifest(dir).exports?.[`./${parts.join('/')}`] ? pick(manifest(dir).exports[`./${parts.join('/')}`])! : parts.join('/'))) : entry(dir));
    if (!p) return undefined;
    // a package it brings along is part of the same crate
    if (own) { const r = path.relative(src, p); take(r); return `crate::${place(r)}`; }
    deps.add(pkg);
    return `${crateOf(pkg).replace(/-/g, '_')}::${parts.length ? place(path.relative(dir!, p), dir!) : place(path.relative(dir!, p), dir!)}`;
};
/** A file's place in the crate. `a.js` beside a folder `a` is `a_js`. */
const place = (rel: string, dir = src): string => { const m = moduleOf(rel.replace(/\.json$/, '_json.js')); return fs.existsSync(path.join(dir, rel.replace(/\.js$/, ''))) && rel.endsWith('.js') ? `${m.replace(/^r#|(?<=::)r#(?=\w+$)/, '')}_js` : m; };
function take(rel: string): void { if (!found.has(rel)) { found.set(rel, ''); queue.push(rel); } }

const first = opt.has('only') ? undefined : entry(src);
if (first) take(path.relative(src, first));
// what else the package lets others ask for by name
if (!opt.has('only')) for (const v of Object.values(typeof manifest(src).exports === 'object' ? manifest(src).exports : {})) { const p = file(path.join(src, pick(v) ?? '')); if (p?.endsWith('.js')) take(path.relative(src, p)); }
for (const f of list('also')) take(f);
const api = new API({ cwd: src }), t = new JsRustTranspiler(resolve, opt.has('text'));
let lines = 0;
const spelled = (rel: string): string => place(rel).replace(/r#/g, '').split('::').join('/');
const extra = new Map<string, string>();
while (queue.length) {
    const some = queue.splice(0), js = some.filter(r => !r.endsWith('.json'));
    for (const r of some) if (r.endsWith('.json')) {
        extra.set(`${spelled(r)}.json`, fs.readFileSync(path.join(src, r), 'utf8').replace(/^\uFEFF/, ''));
        found.set(r, `use js_value as js;\n\nthread_local! { static MODULE: js::Module = const { js::Module::new() }; }\n/// What \`require\` of this file gives.\npub fn exports() -> js::Completion { MODULE.with(|m| m.load("${r}", body)) }\n\nfn body(module: &js::Value, _: &js::Value) -> Result<(), js::Value> { js::put(module, "exports", js::json(include_str!("${path.basename(spelled(r))}.json"))?) }\n`);
    }
    if (!js.length) continue;
    const snapshot: any = api.createSnapshot({ createPrograms: [{ rootFiles: js.map(r => path.join(src, r)), compilerOptions: { target: 99, module: 1, moduleResolution: 100, allowJs: true, checkJs: false, noEmit: true, noResolve: true, noLib: true, types: [], moduleDetection: 3 } }] } as any);
    const program = snapshot.operation.createdPrograms[0];
    for (const r of js) { const sf = program.getSourceFile(path.join(src, r)); if (!sf) throw new Error(`${r} was not read`); lines += sf.text.split('\n').length;
        for (const d of program.getSyntacticDiagnostics(path.join(src, r))) t.refused.push(new Unsupported(`TypeScript cannot read this: ${d.text ?? d.messageText}`, `${r}:${sf.text.slice(0, d.pos ?? d.start ?? 0).split('\n').length}`));
        found.set(r, t.print(r, sf) ?? ''); }
}
api.close();

const without = list('without'), installs = HOST_GLOBALS.some(n => t.globals.has(n) && !without.includes(n));
for (const r of t.refused) console.log(`refused  ${r.message}`);
console.log(`${name}: ${found.size} files, ${lines} lines, ${t.refused.length} refused, requires ${[...deps].join(' ') || 'nothing'}, uses ${[...t.globals.keys()].sort().join(' ')}`);
if (t.refused.length) process.exit(1);

const write = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
fs.rmSync(path.join(out, 'src'), { recursive: true, force: true });
for (const [r, code] of found) {
    const before = (installs && !r.endsWith('.json') ? 'js_host::install();\n' : '') + (without.length && r === (first ? path.relative(src, first) : list('also')[0]) ? `js::realm::without(&[${without.map(n => `"${n}"`).join(', ')}]);\n` : '');
    write(path.join(out, 'src', `${spelled(r)}.rs`), before ? code.replace(/(fn body\(.*\n)/, `$1${before}`) : code);
}
for (const [p, text] of extra) write(path.join(out, 'src', p), text);
type Tree = Map<string, Tree>;
const tree: Tree = new Map();
for (const r of [...found.keys()].sort()) place(r).split('::').reduce((at, p) => { if (!at.has(p)) at.set(p, new Map()); return at.get(p)!; }, tree);
const mods = (x: Tree): string => [...x].map(([k, v]) => v.size ? `pub mod ${k} {\n${mods(v)}}\n` : `pub mod ${k};\n`).join('');
write(path.join(out, 'src/lib.rs'), `#![allow(non_snake_case, non_upper_case_globals, unused, clippy::all)]\n\n${mods(tree)}${first ? `\n/// What \`require("${name}")\` gives.\npub fn exports() -> js_value::Completion { ${place(path.relative(src, first))}::exports() }\n` : ''}`);
const at = path.relative(out, rust), stands = ['js-value', ...(host || installs ? ['js-host'] : [])];
write(path.join(out, 'Cargo.toml'), `[package]\nname = "${crateOf(name)}"\nversion = "${opt.get('version') ?? '0.0.0'}"\nedition = "2021"\nlicense = "${opt.get('license') ?? ''}"\n\n[dependencies]\n${stands.map(c => `${c} = { path = "${at}/${c}" }\n`).join('')}${[...deps].sort().map(d => `${crateOf(d)} = { path = "../${d.replace(/^@/, '').replace('/', '-')}" }\n`).join('')}`);
