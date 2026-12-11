import { Transpiler } from './src/transpiler.js';
import * as fs from 'fs';
import * as path from 'path';
import { SyntaxKind } from 'typescript/ast';
import * as tsSync from 'typescript/sync';

const tsParseApi = new (tsSync as any).API({ cwd: process.cwd() });

function walkTs(dir: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkTs(p, out);
    } else if (ent.isFile() && ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts')) {
      out.push(p);
    }
  }
  return out;
}

const rawArgs = process.argv.slice(2);
const pkgSpecs: Array<{ npmPkg: string; crateName: string; srcDir: string }> = [];
const positional: string[] = [];
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--pkg' && i + 1 < rawArgs.length) {
    const val = rawArgs[++i];
    const eq = val.indexOf('=');
    const colon = eq > 0 ? val.indexOf(':', eq + 1) : -1;
    if (eq > 0 && colon > eq) {
      pkgSpecs.push({
        npmPkg: val.slice(0, eq),
        crateName: val.slice(eq + 1, colon),
        srcDir: val.slice(colon + 1),
      });
    }
  } else {
    positional.push(rawArgs[i]);
  }
}
const mode = positional[0] || 'probe';
const inputRoot = positional[1];
const outputRoot = positional[2];
const limit = positional[3] ? parseInt(positional[3], 10) : Infinity;

if (!inputRoot) {
  console.error('Usage: tsx run-batch.ts <probe|emit> <inputRoot> [outputRoot] [limit] [--pkg npm=crate:srcDir]');
  process.exit(2);
}

// Silence noisy TS warning spam to stderr/stdout unless debugging
const origWarn = console.warn;
const origLog = console.log;
const origErr = console.error;

const files = walkTs(inputRoot).sort().slice(0, limit);
const transpiler = new Transpiler({ rust: {} });

function toKotlinConstIdent(raw: string): string {
  const cleaned = raw.replace(/^r#/, '').trim();
  if (!cleaned || /^_+$/.test(cleaned)) return 'UNUSED_CONST';
  if (/^[A-Z][A-Z0-9_]*$/.test(cleaned)) return cleaned;
  const segments = cleaned.split('_').filter(Boolean);
  if (segments.length === 0) return 'UNUSED_CONST';
  return segments.map(seg => {
    if (/^[A-Z0-9]+$/.test(seg)) return seg;
    if (/^[a-z0-9]+$/.test(seg)) return seg.toUpperCase();
    let out = '';
    for (let i = 0; i < seg.length; i++) {
      const ch = seg[i];
      if (i > 0 && ch >= 'A' && ch <= 'Z') {
        const prev = seg[i - 1];
        const nextIsLower = i + 1 < seg.length && seg[i + 1] >= 'a' && seg[i + 1] <= 'z';
        if ((prev >= 'a' && prev <= 'z') || ((prev >= 'A' && prev <= 'Z') && nextIsLower)) {
          out += '_';
        }
      }
      out += ch.toUpperCase();
    }
    return out;
  }).join('_');
}

const RUST_MOD_KW = new Set(['type', 'match', 'in', 'ref', 'mod', 'fn', 'let', 'mut', 'pub', 'use', 'struct', 'enum', 'trait', 'impl', 'for', 'loop', 'while', 'if', 'else', 'return', 'break', 'continue', 'async', 'await', 'move', 'where', 'as', 'self', 'Self', 'super', 'crate', 'const', 'static', 'unsafe', 'extern', 'dyn', 'true', 'false']);

function relToModPath(cratePrefix: string, rel: string): string | undefined {
  const parts = rel.replace(/\.ts$/, '').split('/');
  const normalized = parts.map(p => p.replace(/[^A-Za-z0-9_]/g, '').toLowerCase());
  if (normalized.some(lp => !/^[a-z_][a-z0-9_]*$/.test(lp))) return undefined;
  return cratePrefix + '::' + normalized.map(lp => (RUST_MOD_KW.has(lp) ? `r#${lp}` : lp)).join('::');
}

function nsConstNameForRel(rel: string): string {
  const base = path.posix.basename(rel, '.ts');
  return `${toKotlinConstIdent(base)}_NS`;
}

interface PackageIndex {
  rootDir: string;
  cratePrefix: string;
  fileSet: Set<string>;
  declsByRel: Map<string, Set<string>>;
  classDeclsByRel: Map<string, Set<string>>;
  enumDeclsByRel: Map<string, Set<string>>;
  staticDeclsByRel: Map<string, Set<string>>;
  fnDeclsByRel: Map<string, Set<string>>;
  fnArityByRel: Map<string, Map<string, number>>;
  fnRestIndexByRel: Map<string, Map<string, number>>;
  methodArities: Map<string, Set<number>>;
  classParents: Map<string, string>;
  classStaticMembers: Map<string, Map<string, { kind: 'method' | 'getter' | 'mutField' | 'constField'; owner: string; arity?: number; restIndex?: number }>>;
  classStaticMembersByRel: Map<string, Map<string, Map<string, { kind: 'method' | 'getter' | 'mutField' | 'constField'; owner: string; arity?: number; restIndex?: number }>>>;
  reexportsByRel: Map<string, Array<{ spec: string; star: boolean; names: Array<{ orig: string; alias: string; ns?: boolean }> }>>;
  namespaceImportedRels: Set<string>;
}

const JS_BUILTIN_METHODS = new Set([
  'get', 'set', 'has', 'delete', 'clear', 'add', 'keys', 'values', 'entries',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'join', 'split',
  'filter', 'map', 'forEach', 'find', 'some', 'every', 'includes', 'indexOf', 'lastIndexOf',
  'replace', 'replaceAll', 'substring', 'substr', 'trim', 'toLowerCase', 'toUpperCase',
  'startsWith', 'endsWith', 'charAt', 'charCodeAt', 'padStart', 'padEnd', 'concat', 'reverse', 'sort',
  'toString', 'valueOf', 'hasOwnProperty', 'call', 'apply', 'bind', 'then', 'catch', 'finally',
  'info', 'verbose', 'warning', 'error', 'trace', 'debug', 'log',
  'infoPii', 'verbosePii', 'warningPii', 'errorPii', 'tracePii',
  'clone', 'test', 'exec', 'match', 'search', 'from', 'isArray', 'assign', 'freeze', 'stringify', 'parse',
  'resolve', 'reject', 'all', 'allSettled', 'race', 'constructor', 'if', 'for', 'while', 'switch', 'return', 'function',
]);

function parseClassMethodArities(src: string, into: Map<string, Set<number>>): void {
  const re = /^[ \t]+(?:(?:public|private|protected|static|async|override|readonly|abstract)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>\s*)?\(/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const name = m[1];
    if (JS_BUILTIN_METHODS.has(name)) continue;
    let i = m.index + m[0].length;
    let depthParen = 1, depthAngle = 0, depthBrace = 0, depthBracket = 0;
    let inStr: string | null = null;
    let commas = 0;
    let hasNonSpace = false;
    while (i < src.length && depthParen > 0) {
      const ch = src[i];
      if (inStr) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === inStr) inStr = null;
        i++; continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; hasNonSpace = true; i++; continue; }
      if (ch === '(') depthParen++;
      else if (ch === ')') { depthParen--; if (depthParen === 0) break; }
      else if (ch === '<') depthAngle++;
      else if (ch === '>' && depthAngle > 0) depthAngle--;
      else if (ch === '{') depthBrace++;
      else if (ch === '}' && depthBrace > 0) depthBrace--;
      else if (ch === '[') depthBracket++;
      else if (ch === ']' && depthBracket > 0) depthBracket--;
      else if (ch === ',' && depthParen === 1 && depthAngle === 0 && depthBrace === 0 && depthBracket === 0) commas++;
      else if (!/\s/.test(ch)) hasNonSpace = true;
      i++;
    }
    let k = i + 1;
    let isBody = false;
    let dP = 0, dA = 0;
    while (k < src.length && k < i + 600) {
      const c = src[k];
      if (c === '(') dP++;
      else if (c === ')') dP--;
      else if (c === '<') dA++;
      else if (c === '>' && dA > 0) dA--;
      else if (c === '{' && dP === 0 && dA === 0) { isBody = true; break; }
      else if (c === ';' && dP === 0 && dA === 0) break;
      k++;
    }
    if (isBody) {
      const count = hasNonSpace ? commas + 1 : 0;
      let set = into.get(name);
      if (!set) { set = new Set(); into.set(name, set); }
      set.add(count);
    }
  }
}

function parseTopLevelFnArities(src: string): Map<string, number> {
  const out = new Map<string, number>();
  const re = /\b(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>\s*)?\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const name = m[1];
    let i = m.index + m[0].length;
    let depthParen = 1;
    let depthAngle = 0;
    let depthBrace = 0;
    let depthBracket = 0;
    let inStr: string | null = null;
    let commas = 0;
    let hasNonSpace = false;
    while (i < src.length && depthParen > 0) {
      const ch = src[i];
      if (inStr) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === inStr) inStr = null;
        i++; continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; hasNonSpace = true; i++; continue; }
      if (ch === '(') depthParen++;
      else if (ch === ')') { depthParen--; if (depthParen === 0) break; }
      else if (ch === '<') depthAngle++;
      else if (ch === '>' && depthAngle > 0) depthAngle--;
      else if (ch === '{') depthBrace++;
      else if (ch === '}' && depthBrace > 0) depthBrace--;
      else if (ch === '[') depthBracket++;
      else if (ch === ']' && depthBracket > 0) depthBracket--;
      else if (ch === ',' && depthParen === 1 && depthAngle === 0 && depthBrace === 0 && depthBracket === 0) commas++;
      else if (!/\s/.test(ch)) hasNonSpace = true;
      i++;
    }
    // Check if followed by `{` (skip return type annotation) so we skip overload signatures
    let k = i + 1;
    let isBody = false;
    let dP = 0, dA = 0, dB = 0;
    while (k < src.length && k < i + 600) {
      const c = src[k];
      if (c === '(') dP++;
      else if (c === ')') dP--;
      else if (c === '<') dA++;
      else if (c === '>' && dA > 0) dA--;
      else if (c === '{' && dP === 0 && dA === 0) { isBody = true; break; }
      else if (c === ';' && dP === 0 && dA === 0 && dB === 0) break;
      k++;
    }
    if (isBody) {
      const count = hasNonSpace ? commas + 1 : 0;
      const prev = out.get(name) ?? 0;
      if (count > prev) out.set(name, count);
    }
  }
  return out;
}

function resolveRelativeInIndex(idx: PackageIndex, fromRel: string, spec: string): string | undefined {
  let rawSpec = spec;
  if (rawSpec.startsWith('#platform/')) {
    const sub = rawSpec.slice('#platform/'.length).replace(/\.(?:[cm]?js|[cm]?ts)$/, '');
    for (const cand of [`${sub}.ts`, `src/${sub}.ts`, `${sub}/index.ts`, `src/${sub}/index.ts`, `${sub}/index.node.ts`, `src/${sub}/index.node.ts`]) {
      if (idx.fileSet.has(cand)) return cand;
    }
    return undefined;
  }
  if (!rawSpec.startsWith('.')) return undefined;
  const baseDir = path.dirname(fromRel);
  const stripped = rawSpec.replace(/\.(?:[cm]?js|[cm]?ts)$/, '');
  const joined = path.posix.normalize(path.posix.join(baseDir, stripped));
  for (const cand of [`${joined}.ts`, `${joined}/index.ts`, `${joined}/index.node.ts`]) {
    if (idx.fileSet.has(cand)) return cand;
  }
  return undefined;
}

function indexTsPackage(rootDir: string, cratePrefix: string): PackageIndex {
  const allFiles = walkTs(rootDir).sort();
  const idx: PackageIndex = {
    rootDir,
    cratePrefix,
    fileSet: new Set(allFiles.map(f => path.relative(rootDir, f).replace(/\\/g, '/'))),
    declsByRel: new Map(),
    classDeclsByRel: new Map(),
    enumDeclsByRel: new Map(),
    staticDeclsByRel: new Map(),
    fnDeclsByRel: new Map(),
    fnArityByRel: new Map(),
    fnRestIndexByRel: new Map(),
    methodArities: new Map(),
    classParents: new Map(),
    classStaticMembers: new Map(),
    classStaticMembersByRel: new Map(),
    reexportsByRel: new Map(),
    namespaceImportedRels: new Set(),
  };
  for (const f of allFiles) {
    const rel = path.relative(rootDir, f).replace(/\\/g, '/');
    const src = fs.readFileSync(f, 'utf8');
    const decls = new Set<string>();
    const classDecls = new Set<string>();
    const enumDecls = new Set<string>();
    const staticDecls = new Set<string>();
    const fnDecls = new Set<string>();
    const fnArities = new Map<string, number>();
    const fnRestIndices = new Map<string, number>();
    const relClassStaticMembers = new Map<string, Map<string, { kind: 'method' | 'getter' | 'mutField' | 'constField'; owner: string; arity?: number; restIndex?: number }>>();
    // AST pass for exact declarations, parameter arities, static class members, and inheritance
    try {
      const parsed = tsParseApi.createSourceFile(rel, src);
      const sf = parsed?.sourceFile ?? parsed;
      const countParams = (params: any[] | undefined): number =>
        (params ?? []).filter((p: any) => !p.dotDotDotToken && !(p.name?.kind === SyntaxKind.Identifier && p.name.text === 'this')).length;
      const restParamIndex = (params: any[] | undefined): number | undefined => {
        const clean = (params ?? []).filter((p: any) => !(p.name?.kind === SyntaxKind.Identifier && p.name.text === 'this'));
        const idx = clean.findIndex((p: any) => !!p.dotDotDotToken);
        return idx >= 0 ? idx : undefined;
      };
      const unwrapInit = (e: any): any => {
        let cur = e;
        while (cur && (cur.kind === SyntaxKind.ParenthesizedExpression || cur.kind === SyntaxKind.AsExpression || cur.kind === SyntaxKind.TypeAssertionExpression || cur.kind === SyntaxKind.SatisfiesExpression)) {
          cur = cur.expression;
        }
        return cur;
      };
      for (const stmt of sf?.statements ?? []) {
        const isExported = (stmt.modifiers ?? []).some((mod: any) => mod.kind === SyntaxKind.ExportKeyword);
        if (stmt.kind === SyntaxKind.FunctionDeclaration && stmt.name?.text) {
          const fnName = stmt.name.text;
          if (stmt.body) {
            const ar = countParams(stmt.parameters);
            const prev = fnArities.get(fnName);
            if (prev === undefined || ar > prev) fnArities.set(fnName, ar);
            const rIdx = restParamIndex(stmt.parameters);
            if (rIdx !== undefined) fnRestIndices.set(fnName, rIdx);
          }
          if (isExported) { decls.add(fnName); fnDecls.add(fnName); }
        } else if (stmt.kind === SyntaxKind.EnumDeclaration && stmt.name?.text) {
          staticDecls.add(stmt.name.text);
          enumDecls.add(stmt.name.text);
          if (isExported) decls.add(stmt.name.text);
        } else if (stmt.kind === SyntaxKind.ModuleDeclaration && stmt.name?.text && stmt.body?.kind === SyntaxKind.ModuleBlock) {
          const nsName = stmt.name.text;
          const pascalNs = nsName.charAt(0).toUpperCase() + nsName.slice(1);
          classDecls.add(nsName);
          classDecls.add(pascalNs);
          if (isExported) decls.add(nsName);
          let nsMap = relClassStaticMembers.get(nsName);
          if (!nsMap) { nsMap = new Map(); relClassStaticMembers.set(nsName, nsMap); }
          let globalNsMap = idx.classStaticMembers.get(nsName);
          if (!globalNsMap) { globalNsMap = new Map(); idx.classStaticMembers.set(nsName, globalNsMap); }
          for (const nsStmt of stmt.body.statements ?? []) {
            if (nsStmt.kind === SyntaxKind.FunctionDeclaration && nsStmt.body && nsStmt.name?.text) {
              const ar = countParams(nsStmt.parameters);
              const rIdx = restParamIndex(nsStmt.parameters);
              const meta = { kind: 'method' as const, owner: pascalNs, arity: ar, ...(rIdx !== undefined ? { restIndex: rIdx } : {}) };
              nsMap.set(nsStmt.name.text, meta);
              globalNsMap.set(nsStmt.name.text, meta);
            }
          }
        } else if (stmt.kind === SyntaxKind.VariableStatement) {
          for (const d of stmt.declarationList?.declarations ?? []) {
            if (d.name?.kind !== SyntaxKind.Identifier || !d.name.text) continue;
            const vName = d.name.text;
            const init = unwrapInit(d.initializer);
            const isFnConst = init && (init.kind === SyntaxKind.ArrowFunction || init.kind === SyntaxKind.FunctionExpression);
            if (isFnConst) {
              fnArities.set(vName, countParams(init.parameters));
              const rIdx = restParamIndex(init.parameters);
              if (rIdx !== undefined) fnRestIndices.set(vName, rIdx);
              if (isExported) { decls.add(vName); fnDecls.add(vName); }
            } else if (isExported) {
              decls.add(vName);
              staticDecls.add(vName);
            }
          }
        } else if (stmt.kind === SyntaxKind.ClassDeclaration && stmt.name?.text) {
          const clsName = stmt.name.text;
          classDecls.add(clsName);
          if (isExported) decls.add(clsName);
          const ext = (stmt.heritageClauses ?? []).find((h: any) => h.token === SyntaxKind.ExtendsKeyword);
          const parentExpr = ext?.types?.[0]?.expression;
          if (parentExpr && parentExpr.kind === SyntaxKind.Identifier && parentExpr.text) {
            idx.classParents.set(clsName, parentExpr.text);
          }
          let mMap = idx.classStaticMembers.get(clsName);
          if (!mMap) { mMap = new Map(); idx.classStaticMembers.set(clsName, mMap); }
          let relMMap = relClassStaticMembers.get(clsName);
          if (!relMMap) { relMMap = new Map(); relClassStaticMembers.set(clsName, relMMap); }
          for (const mem of stmt.members ?? []) {
            const mods = mem.modifiers ?? [];
            const isStatic = mods.some((mod: any) => mod.kind === SyntaxKind.StaticKeyword);
            const rawName = (mem.name as any)?.text;
            if (!rawName) continue;
            if (mem.kind === SyntaxKind.MethodDeclaration && mem.body && !JS_BUILTIN_METHODS.has(rawName)) {
              const ar = countParams(mem.parameters);
              let set = idx.methodArities.get(rawName);
              if (!set) { set = new Set(); idx.methodArities.set(rawName, set); }
              set.add(ar);
            }
            if (!isStatic) continue;
            if (mem.kind === SyntaxKind.GetAccessor) {
              const meta = { kind: 'getter' as const, owner: clsName };
              mMap.set(rawName, meta);
              relMMap.set(rawName, meta);
            } else if (mem.kind === SyntaxKind.MethodDeclaration && mem.body) {
              const rIdx = restParamIndex(mem.parameters);
              const meta = { kind: 'method' as const, owner: clsName, arity: countParams(mem.parameters), ...(rIdx !== undefined ? { restIndex: rIdx } : {}) };
              mMap.set(rawName, meta);
              relMMap.set(rawName, meta);
            } else if (mem.kind === SyntaxKind.PropertyDeclaration) {
              const init = unwrapInit(mem.initializer);
              if (init && (init.kind === SyntaxKind.ArrowFunction || init.kind === SyntaxKind.FunctionExpression)) {
                const rIdx = restParamIndex(init.parameters);
                const meta = { kind: 'method' as const, owner: clsName, arity: countParams(init.parameters), ...(rIdx !== undefined ? { restIndex: rIdx } : {}) };
                mMap.set(rawName, meta);
                relMMap.set(rawName, meta);
              } else {
                const isReadonly = mods.some((mod: any) => mod.kind === SyntaxKind.ReadonlyKeyword);
                if (!isReadonly || !mem.initializer) {
                  const meta = { kind: 'mutField' as const, owner: clsName };
                  mMap.set(rawName, meta);
                  relMMap.set(rawName, meta);
                } else {
                  const meta = { kind: 'constField' as const, owner: clsName };
                  mMap.set(rawName, meta);
                  relMMap.set(rawName, meta);
                }
              }
            }
          }
        }
      }
      parsed?.dispose?.();
    } catch (e: any) {
      origErr(`[indexTsPackage AST warn] ${rel}: ${e?.message ?? e}`);
    }
    const reexports: Array<{ spec: string; star: boolean; names: Array<{ orig: string; alias: string; ns?: boolean }> }> = [];
    const localNsImports = new Map<string, string>();
    for (const m of src.matchAll(/\bimport\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["']([^"']+)["']/g)) {
      const targetRel = resolveRelativeInIndex(idx, rel, m[2]);
      if (targetRel) {
        idx.namespaceImportedRels.add(targetRel);
        localNsImports.set(m[1], m[2]);
      }
    }
    for (const m of src.matchAll(/\bexport\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["']([^"']+)["']/g)) {
      const targetRel = resolveRelativeInIndex(idx, rel, m[2]);
      if (targetRel) {
        idx.namespaceImportedRels.add(targetRel);
        reexports.push({ spec: m[2], star: false, names: [{ orig: '*', alias: m[1], ns: true }] });
      }
    }
    for (const m of src.matchAll(/\bexport\s+\*\s+from\s+["']([^"']+)["']/g)) {
      reexports.push({ spec: m[1], star: true, names: [] });
    }
    for (const m of src.matchAll(/\bexport\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']([^"']+)["']/g)) {
      const names = m[1].split(',').map(s => s.trim()).filter(Boolean).map(part => {
        const cleaned = part.replace(/^type\s+/, '').trim();
        const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
        if (asMatch) return { orig: asMatch[1], alias: asMatch[2] };
        return { orig: cleaned, alias: cleaned };
      }).filter(x => /^[A-Za-z_][A-Za-z0-9_]*$/.test(x.orig) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(x.alias));
      reexports.push({ spec: m[2], star: false, names });
    }
    // Re-exporting a local `import * as Alias from "..."` via `export { Alias }`
    for (const m of src.matchAll(/\bexport\s+\{([^}]+)\}(?!\s*from\b)/g)) {
      for (const rawPart of m[1].split(',')) {
        const cleaned = rawPart.trim();
        const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
        const orig = asMatch ? asMatch[1] : cleaned;
        const alias = asMatch ? asMatch[2] : cleaned;
        const nsSpec = localNsImports.get(orig);
        if (nsSpec) {
          reexports.push({ spec: nsSpec, star: false, names: [{ orig: '*', alias, ns: true }] });
        }
      }
    }
    idx.declsByRel.set(rel, decls);
    idx.classDeclsByRel.set(rel, classDecls);
    idx.enumDeclsByRel.set(rel, enumDecls);
    idx.staticDeclsByRel.set(rel, staticDecls);
    idx.fnDeclsByRel.set(rel, fnDecls);
    idx.fnArityByRel.set(rel, fnArities);
    idx.fnRestIndexByRel.set(rel, fnRestIndices);
    idx.classStaticMembersByRel.set(rel, relClassStaticMembers);
    idx.reexportsByRel.set(rel, reexports);
  }
  return idx;
}

function resolveExternalSpec(spec: string): { idx: PackageIndex; cratePrefix: string; targetRel: string } | undefined {
  const ext = externalIndexes.find(e => spec === e.npmPkg || spec.startsWith(e.npmPkg + '/'));
  if (!ext) return undefined;
  let targetRel: string | undefined;
  if (spec === ext.npmPkg) {
    targetRel = ext.idx.fileSet.has('index.ts') ? 'index.ts' : (ext.idx.fileSet.has('index-node.ts') ? 'index-node.ts' : (ext.idx.fileSet.has('index.node.ts') ? 'index.node.ts' : undefined));
  } else {
    const sub = spec.slice(ext.npmPkg.length + 1).replace(/\.(?:[cm]?js|[cm]?ts)$/, '');
    for (const cand of [`${sub}.ts`, `${sub}/index.ts`, `index-${sub}.ts`, `index.${sub}.ts`, `${sub}/index-node.ts`, `${sub}/index.node.ts`]) {
      if (ext.idx.fileSet.has(cand)) { targetRel = cand; break; }
    }
  }
  return targetRel ? { idx: ext.idx, cratePrefix: ext.crateName, targetRel } : undefined;
}

function findDeclaringInIndex(
  idx: PackageIndex,
  targetRel: string,
  sym: string,
  visited = new Set<string>()
): { idx: PackageIndex; cratePrefix: string; rel: string; orig: string; isStatic: boolean; isNs?: boolean } | undefined {
  const visitKey = `${idx.cratePrefix}:${targetRel}`;
  if (visited.has(visitKey)) return undefined;
  visited.add(visitKey);
  if (idx.declsByRel.get(targetRel)?.has(sym)) {
    return { idx, cratePrefix: idx.cratePrefix, rel: targetRel, orig: sym, isStatic: idx.staticDeclsByRel.get(targetRel)?.has(sym) ?? false };
  }
  for (const re of idx.reexportsByRel.get(targetRel) ?? []) {
    const nextRel = resolveRelativeInIndex(idx, targetRel, re.spec);
    let nextIdx = idx;
    let resolvedRel = nextRel;
    if (!resolvedRel) {
      const extHit = resolveExternalSpec(re.spec);
      if (!extHit) continue;
      nextIdx = extHit.idx;
      resolvedRel = extHit.targetRel;
    }
    if (re.star) {
      const hit = findDeclaringInIndex(nextIdx, resolvedRel, sym, visited);
      if (hit) return hit;
    } else {
      for (const n of re.names) {
        if (n.alias === sym) {
          if (n.ns) {
            return { idx: nextIdx, cratePrefix: nextIdx.cratePrefix, rel: resolvedRel, orig: nsConstNameForRel(resolvedRel), isStatic: true, isNs: true };
          }
          const hit = findDeclaringInIndex(nextIdx, resolvedRel, n.orig, visited);
          if (hit) return hit;
        }
      }
    }
  }
  return undefined;
}

const mainIndex = indexTsPackage(inputRoot, 'crate');
const externalIndexes = pkgSpecs.map(spec => ({
  npmPkg: spec.npmPkg,
  crateName: spec.crateName,
  idx: indexTsPackage(spec.srcDir, spec.crateName),
}));

const unambiguousMethodArities = new Map<string, number>();
{
  const merged = new Map<string, Set<number>>();
  for (const idx of [mainIndex, ...externalIndexes.map(e => e.idx)]) {
    for (const [mName, counts] of idx.methodArities) {
      let s = merged.get(mName);
      if (!s) { s = new Set(); merged.set(mName, s); }
      for (const c of counts) s.add(c);
    }
  }
  for (const [mName, counts] of merged) {
    if (counts.size === 1) {
      const only = [...counts][0];
      if (only > 0) unambiguousMethodArities.set(mName, only);
    }
  }
}

const allClassNames = new Set<string>(['Date', 'ServiceClient', 'AbortError', 'Headers', 'URLSearchParams', 'AbortController', 'X509Certificate']);
const allClassParents = new Map<string, string>();
const allClassStaticMembers = new Map<string, Map<string, { kind: 'method' | 'getter' | 'mutField' | 'constField'; owner: string; arity?: number; restIndex?: number }>>();
for (const idx of [mainIndex, ...externalIndexes.map(e => e.idx)]) {
  for (const classes of idx.classDeclsByRel.values()) {
    for (const c of classes) allClassNames.add(c);
  }
  for (const [c, p] of idx.classParents) allClassParents.set(c, p);
  for (const [c, mems] of idx.classStaticMembers) {
    let dst = allClassStaticMembers.get(c);
    if (!dst) { dst = new Map(); allClassStaticMembers.set(c, dst); }
    for (const [k, v] of mems) dst.set(k, v);
  }
}
// Propagate inherited static members down class extends chains (preserving declaring owner)
for (let pass = 0; pass < 8; pass++) {
  let changed = false;
  for (const [child, parent] of allClassParents) {
    const pMems = allClassStaticMembers.get(parent);
    if (!pMems) continue;
    let cMems = allClassStaticMembers.get(child);
    if (!cMems) { cMems = new Map(); allClassStaticMembers.set(child, cMems); }
    for (const [k, v] of pMems) {
      if (!cMems.has(k)) {
        cMems.set(k, v);
        changed = true;
      }
    }
  }
  if (!changed) break;
}

function buildUseLines(fromRel: string, tsSrc: string, ownDecls: Set<string>): { useLines: string; jsonStatics: string; renames: Map<string, string>; nsFnCalls: Map<string, Map<string, string>>; externalNsFnCalls: Map<string, Map<string, { target: string; arity?: number }>>; visibleFnArities: Map<string, number>; visibleFnRestIndices: Map<string, number>; visibleClassStaticMembers: Map<string, Map<string, { kind: 'method' | 'getter' | 'mutField' | 'constField'; owner: string; arity?: number; restIndex?: number }>>; extNsMemberRewrites: Map<string, Map<string, string>>; nonClassLocals: Set<string> } {
  const lines: string[] = [];
  const jsonStaticLines: string[] = [];
  const renames = new Map<string, string>();
  const nonClassLocals = new Set<string>();
  for (const s of mainIndex.staticDeclsByRel.get(fromRel) ?? []) {
    nonClassLocals.add(s);
    const kn = toKotlinConstIdent(s);
    if (kn !== s && /^[A-Z]/.test(s) && /[a-z]/.test(s)) {
      renames.set(s, kn);
    }
  }
  for (const c of mainIndex.classDeclsByRel.get(fromRel) ?? []) {
    if (/^[a-z]/.test(c)) {
      renames.set(c, c.charAt(0).toUpperCase() + c.slice(1));
    }
  }
  for (const e of mainIndex.enumDeclsByRel.get(fromRel) ?? []) {
    const kn = toKotlinConstIdent(e);
    if (kn !== e) {
      renames.set(e, kn);
    }
  }
  const nsFnCalls = new Map<string, Map<string, string>>();
  const externalNsFnCalls = new Map<string, Map<string, { target: string; arity?: number }>>();
  const visibleFnArities = new Map<string, number>(mainIndex.fnArityByRel.get(fromRel) ?? []);
  const visibleFnRestIndices = new Map<string, number>(mainIndex.fnRestIndexByRel.get(fromRel) ?? []);
  const visibleClassStaticMembers = new Map<string, Map<string, { kind: 'method' | 'getter' | 'mutField' | 'constField'; owner: string; arity?: number; restIndex?: number }>>();
  for (const [c, m] of allClassStaticMembers) visibleClassStaticMembers.set(c, m);
  for (const [c, m] of mainIndex.classStaticMembersByRel.get(fromRel) ?? []) {
    const merged = new Map(visibleClassStaticMembers.get(c) ?? []);
    for (const [k, v] of m) merged.set(k, v);
    visibleClassStaticMembers.set(c, merged);
  }
  const boundNames = new Set<string>(['Value', 'Error', 'Object', 'JSON', 'Math', 'Promise', 'Number', 'Buffer', 'URLSearchParams', 'Headers', 'AbortController', 'Date', 'ServiceClient', 'AbortError', 'X509Certificate', 'FormData', 'AdmZip', 'SpecParser', 'SpecParserError', 'Ajv', 'TeamsManifestWrapper', 'AppManifestUtils', 'TeamsManifestConverter', 'DeclarativeAgentManifestConverter', 'ManifestUtil', 'ManifestType', 'DeclarativeCopilotCapabilityName', 'AdaptiveCardUpdateStrategy', 'ValidationStatus', 'REGISTRATION_ID_POSTFIX', 'getSafeRegistrationIdEnvName', 'isOAuthWithAuthCodeFlow', 'isBearerTokenAuth', 'isAPIKeyAuthButNotInCookie', 'expandEnvironmentVariable', 'getEnvironmentVariables', 'pki', 'asn1', 'md', 'kiota', 'Handlebars', 'axiosRetry', 'maxSatisfying', 'assign', 'isAxiosError', 'posix', 'Infinity', 'eol', 'escape', 'M365SpecParserUtils', 'M365SpecParserConstantString', 'cp', 'nodeFs', 'dirname', 'extname', 'basename', 'pathExistsSync', 'pathToFileURL', 'ensureSymlink', 'mkdirs', 'promisify', 'structuredClone', 'BigInt', 'Symbol', 'https', 'URL', 'Uint32Array', 'SyntaxError', 'TextDecoder', 'AsyncLocalStorage', 'Proxy', 'stream', 'finished', 'isCancel', 'getUri', 'cancelToken', 'valid', 'lt', 'intersects', 'v4', 'uuidv4', 'uuidValidate', 'load', 'updateFirstLetter', 'checkServerUrl', 'getAuthArray', 'parseYaml', 'OpenApiSpecVersion', 'ApiSpecErrorType', 'ALL_OPERATION_METHODS', 'MISSING_OPERATION_ID', 'OPERATION_ID_CONTAINS_SPECIAL_CHARACTERS', 'AUTH_TYPE_IS_NOT_SUPPORTED', 'CONVERT_SWAGGER_TO_OPEN_API', 'OPEN_API31CONVERT_TO30', 'AdaptiveCardGenerator', 'DeclarativeAgentManifestWrapper', 'fromJSON', 'ManifestUnsupportedFileFormatError', 'ManifestInvalidFunctionError', 'ManifestInvalidFunctionParameterError', 'ManifestReadFileError', 'ManifestFileNotFoundError', 'ManifestFileReferenceOutsideManifestDirectoryError', 'ManifestMissingEnvironmentVariablesError', 'expandFileFunctionMacros', 'resolveManifest', 'setKiotaConfig', 'getKiotaTree', 'resolveEnv', 'consumerOperation', 'dotenv', 'tmp', 'xml2js', 'extract', 'ResourceManagementClient', 'WebSiteManagementClient', 'SubscriptionClient', 'StorageManagementClient', 'BlobServiceClient', 'RestError', 'Cryptr', 'HttpsProxyAgent', 'StreamableHTTPClientTransport', 'SSEClientTransport', 'Client', 'TunnelManagementHttpClient', 'ManagementApiVersions', 'glob', 'ignore', 'iconv', 'deepDiff', 'parseHTML', 'deflateSync', 'shellQuote', 'rpj', 'detectPort', 'klaw', 'draft6MetaSchema', 'Base64', 'mime', 'Project', 'IndentationText', 'VariableDeclarationKind', 'SyntaxKind', 'privateKeyFromPem', 'writeToPath', 'officeAddinProject', 'jsonPermissionList', 'storageConfigArgs', 'appService', 'computeArtifactDigest', 'axiosModule', 'lodash', 'set', 'combine', 'TeamsAppManifest', 'post', 'url', 'csv', 'bind_method', 'includes', 'is_string', 'childProcessExec', ...ownDecls]);

  // 00. Default imports of lodash (`_`), axios (`axios`), and child_process (`exec`)
  if (/\bimport\s+(?:\*\s+as\s+)?_(?:\s*,\s*\{[^}]*\})?\s+from\s+["']lodash["']/.test(tsSrc)) {
    renames.set('_', 'lodash');
    boundNames.add('_');
  }
  if (/\bimport\s+(?:axios\b|\{[^}]*\bdefault\s+as\s+axios\b[^}]*\})[\s\S]*?\bfrom\s+["']axios["']/.test(tsSrc)) {
    renames.set('axios', 'axiosModule');
    boundNames.add('axios');
  }
  if (/\bimport\s+\{[^}]*\bexec\b[^}]*\}\s+from\s+["'](?:node:)?child_process["']/.test(tsSrc)) {
    renames.set('exec', 'childProcessExec');
    boundNames.add('exec');
  }

  // 0a. Disambiguate @microsoft/m365-spec-parser imports whose names collide with local Utils/ConstantString
  for (const spm of tsSrc.matchAll(/\bimport\s+\{([^}]+)\}\s+from\s+["']@microsoft\/m365-spec-parser["']/g)) {
    for (const rawPart of spm[1].split(',')) {
      const cleaned = rawPart.trim();
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      const imp = asMatch ? asMatch[1] : cleaned;
      const loc = asMatch ? asMatch[2] : cleaned;
      if (imp === 'Utils') {
        renames.set(loc, 'M365SpecParserUtils');
        boundNames.add(loc);
      } else if (imp === 'ConstantString') {
        renames.set(loc, 'M365SpecParserConstantString');
        boundNames.add(loc);
      } else if (imp === 'ErrorType') {
        renames.set(loc, 'ApiSpecErrorType');
        boundNames.add(loc);
      }
    }
  }

  // 0. Relative JSON imports: `import foo from "../path/data.json"`
  for (const jm of tsSrc.matchAll(/\bimport\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["'](\.[^"']+\.json)["']/g)) {
    const localName = jm[1];
    const relSpec = jm[2];
    if (boundNames.has(localName) || RUST_MOD_KW.has(localName)) continue;
    const jsonDiskPath = path.resolve(path.dirname(path.join(mainIndex.rootDir, fromRel)), relSpec);
    if (fs.existsSync(jsonDiskPath) && fs.statSync(jsonDiskPath).isFile()) {
      try {
        const rawJson = JSON.stringify(JSON.parse(fs.readFileSync(jsonDiskPath, 'utf8')));
        const constName = toKotlinConstIdent(localName);
        const escaped = JSON.stringify(rawJson);
        jsonStaticLines.push(`pub static ${constName}: Value = json_parse(Value::Str(${escaped}.into()));`);
        boundNames.add(localName);
        if (constName !== localName) renames.set(localName, constName);
      } catch { /* skip malformed json */ }
    }
  }

  // 1. Namespace imports: `import * as Alias from "./rel.js"` OR external `--pkg`
  const extNsMemberRewrites = new Map<string, Map<string, string>>();
  for (const m of tsSrc.matchAll(/\bimport\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["']([^"']+)["']/g)) {
    const alias = m[1];
    const spec = m[2];
    if (boundNames.has(alias) || RUST_MOD_KW.has(alias)) continue;
    const targetRel = resolveRelativeInIndex(mainIndex, fromRel, spec);
    if (!targetRel) {
      const extHit = resolveExternalSpec(spec);
      if (extHit) {
        boundNames.add(alias);
        const memberRewrites = new Map<string, string>();
        const extFnMap = new Map<string, { target: string; arity?: number }>();
        const memberRe = new RegExp(`\\b${alias}\\.([A-Za-z_$][A-Za-z0-9_$]*)`, 'g');
        for (const mm of tsSrc.matchAll(memberRe)) {
          const mem = mm[1];
          if (memberRewrites.has(mem)) continue;
          const found = findDeclaringInIndex(extHit.idx, extHit.targetRel, mem);
          if (!found) continue;
          const modPath = relToModPath(found.cratePrefix, found.rel);
          if (!modPath) continue;
          const exportedSym = found.isNs ? found.orig : (found.isStatic ? toKotlinConstIdent(found.orig) : found.orig);
          if (!boundNames.has(exportedSym)) {
            boundNames.add(exportedSym);
            lines.push(`#[allow(unused_imports)]\nuse ${modPath}::${exportedSym};`);
          }
          memberRewrites.set(mem, exportedSym);
          const ar = found.idx.fnArityByRel.get(found.rel)?.get(found.orig);
          if (ar !== undefined) {
            extFnMap.set(mem, { target: exportedSym, arity: ar });
            visibleFnArities.set(exportedSym, ar);
          }
        }
        if (memberRewrites.size > 0) extNsMemberRewrites.set(alias, memberRewrites);
        if (extFnMap.size > 0) externalNsFnCalls.set(alias, extFnMap);
      }
      continue;
    }
    if (targetRel === fromRel) continue;
    const modPath = relToModPath('crate', targetRel);
    if (!modPath) continue;
    const nsName = nsConstNameForRel(targetRel);
    boundNames.add(alias);
    lines.push(`#[allow(unused_imports)]\nuse ${modPath}::${nsName};`);
    if (nsName !== alias) {
      renames.set(alias, nsName);
    }
    const targetFns = mainIndex.fnDeclsByRel.get(targetRel);
    if (targetFns && targetFns.size > 0) {
      const fnMap = new Map<string, string>();
      const extFnMap = new Map<string, { target: string; arity?: number }>();
      for (const fn of targetFns) {
        if (!boundNames.has(fn) && !RUST_MOD_KW.has(fn)) {
          boundNames.add(fn);
          lines.push(`#[allow(unused_imports)]\nuse ${modPath}::${fn};`);
          fnMap.set(fn, fn);
          const ar = mainIndex.fnArityByRel.get(targetRel)?.get(fn);
          extFnMap.set(fn, { target: fn, arity: ar });
          if (ar !== undefined) visibleFnArities.set(fn, ar);
        }
      }
      if (fnMap.size > 0) {
        nsFnCalls.set(nsName, fnMap);
        externalNsFnCalls.set(alias, extFnMap);
      }
    }
  }

  // 2. Named imports (relative AND mapped external `--pkg` packages)
  for (const m of tsSrc.matchAll(/\bimport\s+(type\s+)?\{([^}]+)\}\s+from\s+["']([^"']+)["']/g)) {
    if (m[1]) continue; // skip `import type { ... }`
    const spec = m[3];
    let targetIdx: PackageIndex | undefined;
    let targetRel: string | undefined;
    let cratePrefix = 'crate';
    const relHit = resolveRelativeInIndex(mainIndex, fromRel, spec);
    if (relHit) {
      targetIdx = mainIndex;
      targetRel = relHit;
    } else {
      const extHit = resolveExternalSpec(spec);
      if (extHit) {
        targetIdx = extHit.idx;
        cratePrefix = extHit.cratePrefix;
        targetRel = extHit.targetRel;
      }
    }
    if (!targetIdx || !targetRel) continue;
    for (const rawPart of m[2].split(',')) {
      const cleaned = rawPart.trim();
      if (!cleaned || cleaned.startsWith('type ')) continue;
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      const importedName = asMatch ? asMatch[1] : cleaned;
      const localName = asMatch ? asMatch[2] : cleaned;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(importedName) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(localName)) continue;
      if (boundNames.has(localName) || RUST_MOD_KW.has(importedName) || RUST_MOD_KW.has(localName)) continue;
      const found = findDeclaringInIndex(targetIdx, targetRel, importedName);
      if (!found || (found.idx === mainIndex && found.rel === fromRel)) continue;
      const modPath = relToModPath(found.cratePrefix, found.rel);
      if (!modPath) continue;
      boundNames.add(localName);
      if (found.isStatic) {
        nonClassLocals.add(localName);
      }
      const isLowerNs = !found.isNs && !found.isStatic && /^[a-z]/.test(found.orig) && (found.idx.classDeclsByRel.get(found.rel)?.has(found.orig) ?? false);
      const exportedSym = found.isNs ? found.orig : (found.isStatic ? toKotlinConstIdent(found.orig) : (isLowerNs ? found.orig.charAt(0).toUpperCase() + found.orig.slice(1) : found.orig));
      lines.push(`#[allow(unused_imports)]\nuse ${modPath}::${exportedSym};`);
      if (exportedSym !== localName) {
        renames.set(localName, exportedSym);
      }
      if (found.isNs) {
        const targetFns = found.idx.fnDeclsByRel.get(found.rel);
        if (targetFns && targetFns.size > 0) {
          const extFnMap = new Map<string, { target: string; arity?: number }>();
          const fnMap = new Map<string, string>();
          const memberRe = new RegExp(`\\b${localName}\\.([A-Za-z_$][A-Za-z0-9_$]*)`, 'g');
          for (const mm of tsSrc.matchAll(memberRe)) {
            const mem = mm[1];
            if (extFnMap.has(mem) || !targetFns.has(mem) || RUST_MOD_KW.has(mem)) continue;
            const ar = found.idx.fnArityByRel.get(found.rel)?.get(mem);
            if (!boundNames.has(mem)) {
              boundNames.add(mem);
              lines.push(`#[allow(unused_imports)]\nuse ${modPath}::${mem};`);
              fnMap.set(mem, mem);
              extFnMap.set(mem, { target: mem, arity: ar });
              if (ar !== undefined) visibleFnArities.set(mem, ar);
            } else {
              const aliasFn = `${localName}_${mem}`;
              if (!boundNames.has(aliasFn)) {
                boundNames.add(aliasFn);
                lines.push(`#[allow(unused_imports)]\nuse ${modPath}::${mem} as ${aliasFn};`);
                fnMap.set(mem, aliasFn);
                extFnMap.set(mem, { target: aliasFn, arity: ar });
                if (ar !== undefined) visibleFnArities.set(aliasFn, ar);
              }
            }
          }
          if (fnMap.size > 0) {
            nsFnCalls.set(exportedSym, fnMap);
            externalNsFnCalls.set(localName, extFnMap);
          }
        }
      }
      const ar = found.idx.fnArityByRel.get(found.rel)?.get(found.orig);
      if (ar !== undefined) visibleFnArities.set(localName, ar);
      const rIdx = found.idx.fnRestIndexByRel.get(found.rel)?.get(found.orig);
      if (rIdx !== undefined) visibleFnRestIndices.set(localName, rIdx);
      const clsStatics = found.idx.classStaticMembersByRel.get(found.rel)?.get(found.orig);
      if (clsStatics) {
        const merged = new Map(visibleClassStaticMembers.get(found.orig) ?? []);
        for (const [k, v] of clsStatics) merged.set(k, v);
        visibleClassStaticMembers.set(localName, merged);
      }
    }
  }
  return { useLines: lines.length > 0 ? lines.join('\n') + '\n' : '', jsonStatics: jsonStaticLines.length > 0 ? jsonStaticLines.join('\n') + '\n' : '', renames, nsFnCalls, externalNsFnCalls, visibleFnArities, visibleFnRestIndices, visibleClassStaticMembers, extNsMemberRewrites, nonClassLocals };
}

function rewriteStandaloneIdents(src: string, renames: Map<string, string>): string {
  if (renames.size === 0) return src;
  let out = '';
  let i = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let prevToken = '';
  while (i < src.length) {
    const c = src[i];
    const n = i + 1 < src.length ? src[i + 1] : '';
    if (inLineComment) {
      out += c;
      if (c === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (c === '*' && n === '/') { out += '*/'; inBlockComment = false; i += 2; continue; }
      out += c; i++; continue;
    }
    if (inString) {
      out += c;
      if (c === '\\' && n) { out += n; i += 2; continue; }
      if (c === '"') inString = false;
      i++; continue;
    }
    if (c === '"') { inString = true; out += c; prevToken = '"'; i++; continue; }
    if (c === '/' && n === '/') { inLineComment = true; out += '//'; i += 2; continue; }
    if (c === '/' && n === '*') { inBlockComment = true; out += '/*'; i += 2; continue; }
    if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === '_') {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      const ident = src.slice(i, j);
      let k = j;
      while (k < src.length && (src[k] === ' ' || src[k] === '\t')) k++;
      const nextChar = src[k] || '';
      const nextTwo = src.slice(k, k + 2);
      const isDeclOrField = prevToken === '.' || prevToken === '::' || prevToken === 'fn' || prevToken === 'struct' || prevToken === 'enum' || prevToken === 'trait' || prevToken === 'type' || prevToken === 'let' || prevToken === 'mut' || prevToken === 'pub' || (nextChar === ':' && nextTwo !== '::');
      const mapped = !isDeclOrField ? renames.get(ident) : undefined;
      out += mapped ?? ident;
      prevToken = ident;
      i = j;
      continue;
    }
    if (c === ':' && n === ':') { out += '::'; prevToken = '::'; i += 2; continue; }
    if (c === '.') { out += '.'; prevToken = '.'; i++; continue; }
    if (!/\s/.test(c)) prevToken = c;
    out += c;
    i++;
  }
  return out;
}

let ok = 0;
let err = 0;
let totalLines = 0;
const errCounts = new Map<string, { count: number; sampleFile: string; stack: string }>();

function sanitizeRustBlockComments(src: string): string {
  // Rust nests /* ... */ block comments, whereas JS/TS JSDoc comments like `/** Recurse `content/**` ... */` do not.
  // Replace any `/*` that appears inside an already-open block comment with `/ *`.
  let out = '';
  let i = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  while (i < src.length) {
    const c = src[i];
    const n = i + 1 < src.length ? src[i + 1] : '';
    if (inLineComment) {
      out += c;
      if (c === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (c === '*' && n === '/') {
        out += '*/';
        inBlockComment = false;
        i += 2;
        continue;
      }
      if (c === '/' && n === '*') {
        out += '/ *';
        i += 2;
        continue;
      }
      out += c;
      i++;
      continue;
    }
    if (inString) {
      out += c;
      if (c === '\\' && n) {
        out += n;
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i++;
      continue;
    }
    if (c === '/' && n === '/') {
      inLineComment = true;
      out += '//';
      i += 2;
      continue;
    }
    if (c === '/' && n === '*') {
      inBlockComment = true;
      out += '/*';
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

for (const file of files) {
  const rel = path.relative(inputRoot, file);
  console.warn = () => {};
  console.log = () => {};
  console.error = () => {};
  try {
    const relPosix = rel.replace(/\\/g, '/');
    const tsSrc = fs.readFileSync(file, 'utf8');
    const { useLines: relUses, jsonStatics, renames, nsFnCalls, externalNsFnCalls, visibleFnArities, visibleFnRestIndices, visibleClassStaticMembers, extNsMemberRewrites, nonClassLocals } = buildUseLines(relPosix, tsSrc, mainIndex.declsByRel.get(relPosix) ?? new Set());
    const fileClassNames = new Set(allClassNames);
    for (const nc of nonClassLocals) fileClassNames.delete(nc);
    (transpiler as any).rustTranspiler.externalFnArity = visibleFnArities;
    (transpiler as any).rustTranspiler.externalFnRestIndex = visibleFnRestIndices;
    (transpiler as any).rustTranspiler.externalMethodArity = unambiguousMethodArities;
    (transpiler as any).rustTranspiler.externalClassNames = fileClassNames;
    (transpiler as any).rustTranspiler.externalClassStaticMembers = visibleClassStaticMembers;
    (transpiler as any).rustTranspiler.externalNsFnCalls = externalNsFnCalls;
    const res = transpiler.transpileRustByPath(file);
    let content = sanitizeRustBlockComments(res?.content ?? '');
    const hasCode = content.split('\n').some(l => {
      const t = l.trim();
      return t.length > 0 && !t.startsWith('//') && !t.startsWith('/*') && !t.startsWith('*');
    });
    if (hasCode) {
      let rewritten = rewriteStandaloneIdents(content, renames);
      for (const [nsConst, fnMap] of nsFnCalls) {
        for (const [fnName, targetFn] of fnMap) {
          rewritten = rewritten.replace(new RegExp(`\\b${nsConst}\\.${fnName}\\(`, 'g'), `${targetFn}(`);
        }
      }
      if (mainIndex.namespaceImportedRels.has(relPosix)) {
        const nsName = nsConstNameForRel(relPosix);
        const statics = [...(mainIndex.staticDeclsByRel.get(relPosix) ?? [])];
        const entries = statics.map(s => {
          const rustName = toKotlinConstIdent(s);
          return `    set_value(&mut __m, &Value::Str("${s}".into()), Value::from(${rustName}.clone()));`;
        }).join('\n');
        rewritten += `\npub static ${nsName}: Value = {\n    let mut __m = Value::map_new();\n${entries}\n    __m\n};\n`;
      }
      for (const [alias, memMap] of extNsMemberRewrites) {
        for (const [mem, targetSym] of memMap) {
          rewritten = rewritten.replace(new RegExp(`construct\\(${alias}\\.${mem},\\s*`, 'g'), `${targetSym}::new(`);
          rewritten = rewritten.replace(new RegExp(`construct\\(get_value\\(&${alias},\\s*&Value::Str\\("${mem}"\\.into\\(\\)\\)\\),\\s*`, 'g'), `${targetSym}::new(`);
          rewritten = rewritten.replace(new RegExp(`\\b${alias}\\.${mem}\\b`, 'g'), targetSym);
          rewritten = rewritten.replace(new RegExp(`get_value\\(&${alias},\\s*&Value::Str\\("${mem}"\\.into\\(\\)\\)\\)`, 'g'), targetSym);
        }
      }
      for (const jm of tsSrc.matchAll(/\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["']jsonwebtoken["']/g)) {
        const jAlias = jm[1];
        if (jAlias !== 'jsonwebtoken') {
          rewritten = rewritten.replace(new RegExp(`invoke_method\\(&\\(${jAlias}\\),`, 'g'), `invoke_method(&(jsonwebtoken),`);
        }
      }
      const ownNorm = new Set([...(mainIndex.declsByRel.get(relPosix) ?? [])].map(s => s.replace(/_/g, '').toLowerCase()));
      const tsRuntimeSyms = ['Value', 'Error', 'Object', 'JSON', 'Math', 'Promise', 'Number', 'Buffer', 'URLSearchParams', 'Headers', 'AbortController', 'Date', 'ServiceClient', 'AbortError', 'X509Certificate', 'WeakSet', 'WeakMap', 'FormData', 'AdmZip', 'SpecParser', 'SpecParserError', 'Ajv', 'TeamsManifestWrapper', 'AppManifestUtils', 'TeamsManifestConverter', 'DeclarativeAgentManifestConverter', 'ManifestUtil', 'ManifestType', 'DeclarativeCopilotCapabilityName', 'AdaptiveCardUpdateStrategy', 'ValidationStatus', 'REGISTRATION_ID_POSTFIX', 'getSafeRegistrationIdEnvName', 'isOAuthWithAuthCodeFlow', 'isBearerTokenAuth', 'isAPIKeyAuthButNotInCookie', 'expandEnvironmentVariable', 'getEnvironmentVariables', 'pki', 'asn1', 'md', 'kiota', 'Handlebars', 'axiosRetry', 'maxSatisfying', 'assign', 'isAxiosError', 'posix', 'Infinity', 'js_string', 'ts_require', 'eol', 'escape', 'M365SpecParserUtils', 'M365SpecParserConstantString', 'cp', 'nodeFs', 'dirname', 'extname', 'basename', 'pathExistsSync', 'pathToFileURL', 'ensureSymlink', 'mkdirs', 'promisify', 'structuredClone', 'BigInt', 'Symbol', 'https', 'URL', 'Uint32Array', 'SyntaxError', 'TextDecoder', 'AsyncLocalStorage', 'Proxy', 'stream', 'finished', 'isCancel', 'getUri', 'cancelToken', 'valid', 'lt', 'intersects', 'v4', 'uuidv4', 'uuidValidate', 'load', 'updateFirstLetter', 'checkServerUrl', 'getAuthArray', 'parseYaml', 'OpenApiSpecVersion', 'ApiSpecErrorType', 'ALL_OPERATION_METHODS', 'MISSING_OPERATION_ID', 'OPERATION_ID_CONTAINS_SPECIAL_CHARACTERS', 'AUTH_TYPE_IS_NOT_SUPPORTED', 'CONVERT_SWAGGER_TO_OPEN_API', 'OPEN_API31CONVERT_TO30', 'AdaptiveCardGenerator', 'DeclarativeAgentManifestWrapper', 'fromJSON', 'ManifestUnsupportedFileFormatError', 'ManifestInvalidFunctionError', 'ManifestInvalidFunctionParameterError', 'ManifestReadFileError', 'ManifestFileNotFoundError', 'ManifestFileReferenceOutsideManifestDirectoryError', 'ManifestMissingEnvironmentVariablesError', 'expandFileFunctionMacros', 'resolveManifest', 'setKiotaConfig', 'getKiotaTree', 'resolveEnv', 'consumerOperation', 'dotenv', 'tmp', 'xml2js', 'extract', 'ResourceManagementClient', 'WebSiteManagementClient', 'SubscriptionClient', 'StorageManagementClient', 'BlobServiceClient', 'RestError', 'Cryptr', 'HttpsProxyAgent', 'StreamableHTTPClientTransport', 'SSEClientTransport', 'Client', 'TunnelManagementHttpClient', 'ManagementApiVersions', 'glob', 'ignore', 'iconv', 'deepDiff', 'parseHTML', 'deflateSync', 'shellQuote', 'rpj', 'detectPort', 'klaw', 'draft6MetaSchema', 'Base64', 'mime', 'Project', 'IndentationText', 'VariableDeclarationKind', 'SyntaxKind', 'privateKeyFromPem', 'writeToPath', 'officeAddinProject', 'jsonPermissionList', 'storageConfigArgs', 'computeArtifactDigest', 'axiosModule', 'lodash', 'set', 'combine', 'TeamsAppManifest', 'post', 'url', 'csv', 'bind_method', 'includes', 'is_string', 'childProcessExec'].filter(s => !ownNorm.has(s.replace(/_/g, '').toLowerCase()));
      content = `#[allow(unused_imports)]\nuse ts_runtime::{${tsRuntimeSyms.join(', ')}};\n#[allow(unused_imports)]\nuse ts_runtime::*;\n${relUses}${jsonStatics}\n${rewritten}`;
    }
    ok++;
    totalLines += content.split('\n').length;
    if (mode === 'emit' && outputRoot) {
      const outPath = path.join(outputRoot, rel.replace(/\.ts$/, '.rs'));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, content, 'utf8');
    }
  } catch (e: any) {
    err++;
    const msg = String(e?.message || e);
    // Extract concise error signature
    const idx = msg.indexOf(' at ');
    const shortMsg = (idx > 0 ? msg.slice(0, idx) : msg).replace(/^(Lang: Rust Error:\s*)+/, '').slice(0, 140);
    const stackLines = String(e?.stack || '').split('\n').slice(0, 4).join(' | ');
    const cur = errCounts.get(shortMsg);
    if (cur) cur.count++;
    else errCounts.set(shortMsg, { count: 1, sampleFile: rel, stack: stackLines });
  } finally {
    console.warn = origWarn;
    console.log = origLog;
    console.error = origErr;
  }
}

console.log(`SUMMARY [${path.basename(path.dirname(path.dirname(inputRoot)))}]: total=${files.length} ok=${ok} err=${err} rs_lines=${totalLines}`);
const sorted = [...errCounts.entries()].sort((a, b) => b[1].count - a[1].count);
for (const [sig, info] of sorted.slice(0, 20)) {
  console.log(`  [${info.count}] ${sig}  (e.g. ${info.sampleFile})`);
}
