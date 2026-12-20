// Run the official JavaScript conformance tests (https://github.com/tc39/test262) through src/jsRustTranspiler.ts and
// rust/js-value, and count what comes out.
//
// usage: tsx run-test262.ts <test262 folder> <work folder> [--strict] <folder or file under test/, or one of our own, ...>
//
// Every test runs in Node first, inside a function as a package's file does. A test that Node does not pass that way
// says nothing about the translation and is left out. Of the others, each is one of:
//   pass       the Rust does what the test asks for
//   refused    the translator has no rule for something in it, and said so
//   missing    it used something the value layer does not have, and stopped by name
//   WRONG      it ran and did something else
// Tests of syntax errors, of modules and of asynchronous code are not run.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { API } from 'typescript/sync';
import { JsRustTranspiler } from './src/jsRustTranspiler.js';

const argv = process.argv.slice(2), strict = argv.includes('--strict'), [suite, work, ...wanted] = argv.filter(a => a !== '--strict').map((a, i) => i < 2 ? path.resolve(a) : a);
const here = path.dirname(fileURLToPath(import.meta.url)), SIZE = 250;
interface Test { rel: string, text: string, includes: string[], fails?: string, strict: boolean, n: number, result: string }

const walk = (p: string): string[] => fs.statSync(p).isFile() ? [p] : fs.readdirSync(p).sort().flatMap(f => walk(path.join(p, f)));
const listOf = (meta: string, key: string): string[] => { const m = new RegExp(`^${key}:\\s*(?:\\[([^\\]]*)\\]|((?:\\n\\s+- .*)+))`, 'm').exec(meta); return m ? (m[1] !== undefined ? m[1].split(',') : m[2].split('\n').map(l => l.replace(/^\s*- /, ''))).map(x => x.trim()).filter(Boolean) : []; };
const tests: Test[] = [];
let left = 0;
const inSuite = (w: string): string => path.join(suite, 'test', w);
for (const w of wanted) for (const p of walk(fs.existsSync(inSuite(w)) ? inSuite(w) : path.resolve(w))) {
    if (!p.endsWith('.js') || p.includes('_FIXTURE')) continue;
    const text = fs.readFileSync(p, 'utf8'), meta = /\/\*---([\s\S]*?)---\*\//.exec(text)?.[1].replace(/\r\n?/g, '\n') ?? '', flags = listOf(meta, 'flags');
    const negative = /^negative:\n((?:\s+.*\n?)+)/m.exec(meta)?.[1];
    if (flags.some(f => ['module', 'async', 'raw', 'CanBlockIsFalse', 'CanBlockIsTrue'].includes(f)) || negative && !/phase:\s*runtime/.test(negative) || strict && flags.includes('noStrict')) { left++; continue; }
    const s = strict || flags.includes('onlyStrict');
    tests.push({ rel: path.relative(path.join(suite, 'test'), p), text: (s ? '"use strict";\n' : '') + text, includes: ['assert.js', 'sta.js', ...listOf(meta, 'includes').filter(i => i !== 'assert.js' && i !== 'sta.js')], fails: negative && /type:\s*(\w+)/.exec(negative)![1], strict: s, n: tests.length, result: '' });
}

// a helper file's own names are put on the global object, where a script's are
const helper = (name: string): string => { const t = fs.readFileSync(path.join(suite, 'harness', name), 'utf8'); return `${t}\n${[...new Set([...t.matchAll(/^(?:function|var|let|const|class)\s+([\w$]+)/gm)].map(m => m[1]))].map(n => `globalThis.${n} = ${n};`).join('\n')}\n`; };
const helpers = new Map<string, string>();
for (const t of tests) for (const i of t.includes) if (!helpers.has(i)) helpers.set(i, helper(i));

const wrap = (t: string) => `(function (module, exports) {${t}\n})`;
const compiled = new Map([...helpers].map(([k, v]) => [k, new vm.Script(wrap(v))]));
for (const t of tests) {
    const c = vm.createContext({}), run = (s: vm.Script) => { const m = vm.runInContext('({ exports: {} })', c); s.runInContext(c).call(m.exports, m, m.exports); };
    let thrown: any, threw = false;
    try { for (const i of t.includes) run(compiled.get(i)!); } catch { t.result = 'node'; continue; }
    try { const s = new vm.Script(wrap(t.text)), m = vm.runInContext('({ exports: {} })', c); s.runInContext(c, { timeout: 8000 }).call(m.exports, m, m.exports); } catch (e) { threw = true; thrown = e; }
    if (t.fails ? !(threw && thrown?.constructor?.name === t.fails) : threw) t.result = 'node';
}

fs.rmSync(path.join(work, 'src'), { recursive: true, force: true });
fs.rmSync(path.join(work, 'results.txt'), { force: true });
fs.mkdirSync(path.join(work, 'src/bin'), { recursive: true }); fs.mkdirSync(path.join(work, 'js'), { recursive: true });
const write = (p: string, s: string) => fs.writeFileSync(path.join(work, p), s);
const why = new Map<string, number>(), api = new API({ cwd: path.join(work, 'js') });
function translate(files: { name: string, text: string }[], done: (name: string, code: string | undefined, said: string) => void): void {
    for (const f of files) write(`js/${f.name}.js`, f.text);
    const snapshot: any = api.createSnapshot({ createPrograms: [{ rootFiles: files.map(f => path.join(work, 'js', `${f.name}.js`)), compilerOptions: { target: 99, module: 1, moduleResolution: 100, allowJs: true, checkJs: false, noEmit: true, noResolve: true, noLib: true, types: [], moduleDetection: 3 } }] } as any);
    const program = snapshot.operation.createdPrograms[0];
    for (const f of files) {
        const t = new JsRustTranspiler(() => undefined, true);
        let code: string | undefined, said = '';
        const wrong = program.getSyntacticDiagnostics(path.join(work, 'js', `${f.name}.js`))[0];
        if (wrong) { done(f.name, undefined, `TypeScript cannot read it, ${wrong.text ?? wrong.messageText}`); continue; }
        try { code = t.print(f.name, program.getSourceFile(path.join(work, 'js', `${f.name}.js`))); said = t.refused[0]?.what ?? ''; } catch (e: any) { said = `the translator stopped: ${e.stack?.split('\n').slice(0, 3).join(' ')}`; }
        done(f.name, code, said);
    }
    for (const f of files) fs.rmSync(path.join(work, `js/${f.name}.js`));
}
const spelled = (h: string): string => `h_${h.replace(/\W/g, '_')}`, usable = new Set<string>();
translate([...helpers].map(([k, v]) => ({ name: spelled(k), text: v })), (name, code, said) => { const h = [...helpers.keys()].find(k => spelled(k) === name)!; if (code) { usable.add(h); write(`src/${name}.rs`, code); } else { console.log(`helper ${h}: refused, ${said}`); } });
const run = tests.filter(t => !t.result);
for (const t of run) if (t.includes.some(i => !usable.has(i))) t.result = `refused: the helper ${t.includes.find(i => !usable.has(i))}`;
const todo = run.filter(t => !t.result);
for (let i = 0; i < todo.length; i += 500) translate(todo.slice(i, i + 500).map(t => ({ name: `t${t.n}`, text: t.text })), (name, code, said) => { const t = tests[Number(name.slice(1))]; if (code) write(`src/${name}.rs`, code); else t.result = `refused: ${said}`; });
api.close();

write('Cargo.toml', `[package]\nname = "conformance"\nversion = "0.0.0"\nedition = "2021"\n\n[dependencies]\njs-value = { path = "${path.join(here, 'rust/js-value')}" }\n\n[profile.dev]\ndebug = false\nincremental = false\n[workspace]\n`);
write('src/common.rs', `use js_value as js;
pub type Run = fn() -> js::Completion;
pub fn all(tests: &'static [(usize, &'static [Run], Run, &'static str, bool)]) {
    std::panic::set_hook(Box::new(|_| {}));
    for &(n, helpers, test, fails, whole) in tests {
        let (tx, rx) = std::sync::mpsc::channel();
        // each thread has its own JavaScript world
        let t = std::thread::Builder::new().stack_size(1 << 28).spawn(move || {
            let said = std::panic::catch_unwind(|| {
                let text = |e: &js::Value| match js::to_string(e) { Ok(s) => s.to_string(), Err(_) => "something that cannot be shown".to_string() };
                for h in helpers { if let Err(e) = h() { return format!("WRONG: the helper threw {}", text(&e)); } }
                match (test(), fails) {
                    (Ok(_), "") => "pass".to_string(),
                    (Ok(_), f) => format!("WRONG: no {f}"),
                    (Err(e), "") => format!("WRONG: {}", text(&e)),
                    (Err(e), f) => { let name = js::get(&e, "constructor").and_then(|c| js::get(&c, "name")).map(|n| text(&n)).unwrap_or_default(); if name == f { "pass".into() } else { format!("WRONG: threw {}", text(&e)) } }
                }
            }).unwrap_or_else(|p| { let m = p.downcast_ref::<String>().cloned().or(p.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default(); if m.starts_with("js-value has no") { format!("missing: {m}") } else { format!("WRONG: stopped, {m}") } });
            let _ = tx.send(said);
        }).unwrap();
        let said = rx.recv_timeout(std::time::Duration::from_secs(20)).unwrap_or("WRONG: did not finish".into());
        println!("{n}\\t{}", said.replace('\\n', " "));
        drop(t);
    }
    std::process::exit(0);
}
`);
const cargo = (...a: string[]) => spawnSync('cargo', a, { cwd: work, encoding: 'utf8', maxBuffer: 1 << 30, env: { ...process.env, CARGO_TARGET_DIR: path.join(work, 'target') } });
for (let round = 0; ; round++) {
    const ready = todo.filter(t => !t.result), bins: string[] = [];
    fs.rmSync(path.join(work, 'src/bin'), { recursive: true }); fs.mkdirSync(path.join(work, 'src/bin'));
    for (let i = 0; i < ready.length; i += SIZE) {
        const part = ready.slice(i, i + SIZE), used = [...new Set(part.flatMap(t => t.includes))];
        bins.push(`s${i / SIZE}`);
        write(`src/bin/s${i / SIZE}.rs`, `#![allow(warnings)]\n#[path = "../common.rs"] mod common;\n${[...used.map(spelled), ...part.map(t => `t${t.n}`)].map(m => `#[path = "../${m}.rs"] mod ${m};\n`).join('')}fn main() { common::all(&[\n${part.map(t => `(${t.n}, &[${t.includes.map(h => `${spelled(h)}::exports as common::Run`).join(', ')}], t${t.n}::exports, "${t.fails ?? ''}", ${t.text.includes('Uint8Array')}),\n`).join('')}]); }\n`);
    }
    const b = cargo('build', '--quiet', '--message-format', 'short', '-j', process.env.JOBS ?? '6', '--keep-going');
    if (b.status === 0) {
        for (const s of bins) {
            const r = spawnSync(path.join(work, 'target/debug', s), { encoding: 'utf8', maxBuffer: 1 << 28 });
            for (const l of r.stdout.split('\n')) { const [n, said] = l.split('\t'); if (said) tests[Number(n)].result = said; }
        }
        for (const t of ready) t.result ||= 'WRONG: the program died';
        break;
    }
    const bad = new Map<number, string>();
    for (const m of b.stderr.matchAll(/src\/(?:bin\/\.\.\/)?t(\d+)\.rs:\d+:\d+: (error.*)/g)) if (!bad.has(Number(m[1]))) bad.set(Number(m[1]), m[2]);
    if (!bad.size || round > 8) { console.log(b.stderr.slice(0, 4000)); process.exit(1); }
    for (const [n, e] of bad) tests[n].result = `WRONG: does not compile, ${e}`;
}
const kind = (t: Test) => t.result.split(':')[0], count = (k: string) => tests.filter(t => kind(t) === k).length;
write('results.txt', tests.map(t => `${t.rel}\t${t.result}`).join('\n') + '\n');
for (const t of tests) if (kind(t) === 'refused' || kind(t) === 'missing') { const w = t.result.replace(/(refused: [^:]*).*/, '$1'); why.set(w, (why.get(w) ?? 0) + 1); }
for (const [w, n] of [...why].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`${n}  ${w}`);
console.log(`${tests.length - count('node')} tests that Node passes${strict ? ', strict' : ''}: ${count('pass')} pass, ${count('refused')} refused, ${count('missing')} missing, ${count('WRONG')} WRONG (${count('node')} Node does not pass inside a function, ${left} not of this kind)`);
