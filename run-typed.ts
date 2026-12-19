// Translate one TypeScript package to one Rust crate, keeping its types (src/typedRustTranspiler.ts).
//
// usage: tsx run-typed.ts <source folder> <crate folder> --name <crate> --version <version> --license <SPDX> [--types <node_modules folder>]
//        [--use a.ts=b.ts,...] take b.ts in the place of a.ts, as the package's own browser build does
//        [--skip file.ts,...] leave a file out, such as a command-line program
//        [--absent name,...] host functions with no Rust source, which the package tests for before it calls them
//
// Every refusal is printed with its file and line. The exit code is 1 when anything was refused.
import * as fs from 'fs';
import * as path from 'path';
import { API } from 'typescript/sync';
import { TypedRustTranspiler, moduleOf } from './src/typedRustTranspiler.js';

const argv = process.argv.slice(2), opt = new Map<string, string>(), pos: string[] = [];
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt.set(argv[i].slice(2), argv[++i]); else pos.push(argv[i]);
const [src, out] = pos.map(p => path.resolve(p)), crate = opt.get('name');
if (!src || !out || !crate) { console.error('usage: tsx run-typed.ts <source folder> <crate folder> --name <crate> --version <v> --license <id> [--types <node_modules>]'); process.exit(2); }

const list = (k: string): string[] => (opt.get(k) ?? '').split(',').filter(Boolean);
const use = new Map(list('use').map(x => x.split('=') as [string, string])), skip = new Set([...list('skip'), ...use.values()]);
const rels = (fs.readdirSync(src, { recursive: true }) as string[]).map(f => f.split(path.sep).join('/'))
    .filter(f => !skip.has(f) && /\.[cm]?ts$/.test(f) && !/\.d\.[cm]?ts$/.test(f) && !/(^|\/)(tests?|__tests__|node_modules)\//.test(f) && !/\.(test|spec)\.ts$/.test(f)).sort();
const api = new API({ cwd: src });
const types = opt.get('types') && path.resolve(opt.get('types')!);
const snapshot = api.createSnapshot({
    fileSystem: { kind: 'layer', files: Object.fromEntries([...use].map(([a, b]) => [path.join(src, a), fs.readFileSync(path.join(src, b), 'utf8')])) },
    createPrograms: [{
        rootFiles: rels.map(r => path.join(src, r)),
        // the strictness the types need; a caught value stays `any`, as it was when these packages were written
        compilerOptions: { target: 99, module: 99, moduleResolution: 100, strict: true, useUnknownInCatchVariables: false, allowImportingTsExtensions: true, noEmit: true, lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'], types: types ? ['node'] : [], ...(types ? { typeRoots: [path.join(types, '@types')] } : {}) },
    }],
} as any);
const program: any = snapshot.operation.createdPrograms[0], checker: any = snapshot.getProjects().find((p: any) => p.program === program)!.checker;
const files = rels.map(rel => ({ rel, sf: program.getSourceFile(path.join(src, rel)) }));
const unresolved = [...new Set((program.getSemanticDiagnostics() as any[]).map(d => String(d.text ?? d.messageText)).filter(t => /^Cannot find (module|name|type)/.test(t)))];

const t = new TypedRustTranspiler(checker, files, new Map(files.map(f => [String(f.sf.path ?? path.join(src, f.rel)).toLowerCase(), f.rel])), new Set(list('absent')));
const write = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
fs.rmSync(path.join(out, 'src'), { recursive: true, force: true });
for (const { rel } of files) write(path.join(out, 'src', moduleOf(rel).replace(/r#/g, '').split('::').join('/') + '.rs'), t.print(rel));
const shapes = t.shapes();
if (shapes) write(path.join(out, 'src/shapes.rs'), shapes);

// the crates the code names, each pinned
const text = files.map(f => fs.readFileSync(path.join(out, 'src', moduleOf(f.rel).replace(/r#/g, '').split('::').join('/') + '.rs'), 'utf8')).join('\n') + shapes;
const crates = ([['futures', '0.3.32'], ['getrandom', '0.3.4'], ['regress', '0.12.0'], ['ryu-js', '1.0.4']] as const).filter(([n]) => text.includes(`${n.replace('-', '_')}::`) || n === 'futures');

// the module tree, one file for each source file
type Tree = Map<string, Tree>;
const tree: Tree = new Map();
for (const m of [...rels.map(moduleOf), ...(shapes ? ['shapes'] : [])]) m.split('::').reduce((at, p) => { if (!at.has(p)) at.set(p, new Map()); return at.get(p)!; }, tree);
const mods = (x: Tree): string => [...x].map(([k, v]) => v.size ? `pub mod ${k} {\n${mods(v)}}\n` : `pub mod ${k};\n`).join('');
write(path.join(out, 'src/lib.rs'), `#![allow(non_snake_case, non_upper_case_globals, non_camel_case_types, unused_mut, unused_variables, unused_assignments, unused_parens, unused_braces, dead_code)]\n\n${mods(tree)}${tree.has('index') ? '\npub use index::*;\n' : ''}`);
write(path.join(out, 'Cargo.toml'), `[package]\nname = "${crate}"\nversion = "${opt.get('version') ?? '0.0.0'}"\nedition = "2021"\nlicense = "${opt.get('license') ?? ''}"\n\n[dependencies]\n${crates.map(([n, v]) => `${n} = "=${v}"`).join('\n')}\n`);
for (const u of unresolved) console.log(`unresolved  ${u}`);
for (const r of t.refused) console.log(`refused  ${r.message}`);
console.log(`${crate}: ${files.length} files, ${t.refused.length} refused, ${unresolved.length} unresolved`);
api.close();
process.exit(t.refused.length ? 1 : 0);
