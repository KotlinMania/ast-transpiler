// TypeScript to Rust, keeping the types.
//
// `rustTranspiler.ts` prints every TypeScript type as one dynamic `Value`. This printer asks the TypeScript checker
// for each type and prints the Rust type it corresponds to, so the Rust it writes stands on `std` and the `futures`
// crate alone and can be checked by `cargo`.
//
// It never writes a body it does not understand. A construct with no rule here throws `Unsupported`, naming the file
// and line; the driver reports it and leaves the declaration out.
//
// How TypeScript is read into Rust:
//   string, number, boolean     String, f64, bool
//   undefined, null, void       () alone; Option<T> in a union
//   any, unknown                Rc<dyn Any>
//   T[]                         Rc<RefCell<Vec<T>>>, because a JavaScript array is shared, not copied
//   (a: A) => R                 Rc<dyn Fn(A) -> Result<R, Rc<dyn Any>>>
//   Promise<T>, PromiseLike<T>  Shared<LocalBoxFuture<Result<T, Rc<dyn Any>>>>, which can be awaited many times
//   type X = A | B (classes)    enum X { A(A), B(B) }, with the methods the members share
//   A | B with no name          futures::future::Either<A, B>
//   { a: A; b: B }              a struct generic over its field types, one for each list of field names
//   throw                       Err(value) out of the function; every function can throw, so every call is `?`
import { SyntaxKind as K, getLeadingCommentRanges } from 'typescript/ast';
import { TypeFlags as TF, SymbolFlags as SF } from 'typescript/sync';

type Node = any; type Type = any; type Sym = any; type Checker = any;

export class Unsupported extends Error {
    constructor(public what: string, public where: string) { super(`${where}: ${what}`); }
}

/** A Rust type, before it is printed. */
export type RT =
    | { k: 'str' | 'num' | 'bool' | 'unit' | 'any' | 'never' | 'hole' }
    | { k: 'param', id: number, name: string }
    | { k: 'opt' | 'arr' | 'promise', t: RT }
    | { k: 'fn', params: RT[], ret: RT, rest: boolean }
    | { k: 'class', key: string, args: RT[] }          // a class, an interface or an object shape
    | { k: 'enum', key: string, args: RT[] }           // a named union of classes
    | { k: 'either', a: RT, b: RT }                    // a union without a name
    | { k: 'typed', e: string }                        // Uint8Array and its family
    | { k: 'regex' };

const STR: RT = { k: 'str' }, NUM: RT = { k: 'num' }, BOOL: RT = { k: 'bool' }, UNIT: RT = { k: 'unit' };
const ANY: RT = { k: 'any' }, NEVER: RT = { k: 'never' }, HOLE: RT = { k: 'hole' };

const COMPOUND = new Map<number, number>([[K.PlusEqualsToken, K.PlusToken], [K.MinusEqualsToken, K.MinusToken], [K.AsteriskEqualsToken, K.AsteriskToken], [K.SlashEqualsToken, K.SlashToken],
    [K.PercentEqualsToken, K.PercentToken], [K.AmpersandEqualsToken, K.AmpersandToken], [K.BarEqualsToken, K.BarToken], [K.CaretEqualsToken, K.CaretToken],
    [K.LessThanLessThanEqualsToken, K.LessThanLessThanToken], [K.GreaterThanGreaterThanEqualsToken, K.GreaterThanGreaterThanToken], [K.GreaterThanGreaterThanGreaterThanEqualsToken, K.GreaterThanGreaterThanGreaterThanToken]]);

interface TypeParam { id: number, name: string, index?: number }
interface Field { name: string, rt: RT, mutable: boolean }
interface ClassInfo { key: string, name: string, module: string, tps: TypeParam[], kind: 'class' | 'interface' | 'shape', fields: Field[], node?: Node }
interface EnumInfo { key: string, name: string, module: string, tps: TypeParam[], members: { variant: string, rt: RT }[] }
interface Local { name: string, rt: RT, cell: boolean, declared: RT }
/** `int` is the same value as an `i32`, when the code has it at hand: JavaScript's bit operators work on that.
 *  `raw` is a read that may find nothing, as an Option, though its TypeScript type does not say so. */
interface Ex { code: string, rt: RT, place?: boolean, int?: string, raw?: Ex }
interface Item { key: string, rel: string, name: string, module: string, node: Node, kind: string }
/** Whether `n` is read through a `?.`, its own or one before it. */
const inChain = (n: Node): boolean => [K.PropertyAccessExpression, K.ElementAccessExpression, K.CallExpression].includes(n.kind) && (!!n.questionDotToken || inChain(n.expression));
interface Place { setup: string, rt: RT, get: string, set: (v: string) => string }
interface Loop { label: string, next: string }
interface Fn { returns?: RT[], ret: RT, isAsync: boolean, thisName: string, thisRt?: RT, ctor?: ClassInfo }

const KEYWORDS = new Set(['as', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let',
    'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'static', 'struct', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while',
    'async', 'await', 'dyn', 'abstract', 'become', 'box', 'do', 'final', 'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try', 'gen']);
const ident = (s: string): string => {
    const r = s.replace(/\$/g, '_d_');
    return /^(self|Self|super|crate)$/.test(r) ? r + '_' : KEYWORDS.has(r) ? `r#${r}` : r;
};
const pascal = (s: string): string => s.replace(/(^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_m, _s, c) => c.toUpperCase());
const TYPED: Record<string, string> = { Uint8Array: 'u8', Int8Array: 'i8', Uint16Array: 'u16', Int16Array: 'i16', Uint32Array: 'u32', Int32Array: 'i32', Float64Array: 'f64' };
const ERRORS = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError'];
const ERROR = 'lib#Error';
/** The same number as an `i32`, by JavaScript's ToInt32. */
const toInt = (e: Ex): string => e.int ?? (/^-?\d+\.0$/.test(e.code) && Math.abs(Number(e.code)) < 2 ** 31 ? `${Number(e.code)}_i32` : `((f64::trunc(${e.code}) % 4294967296.0) as i64 as i32)`);
export const moduleOf = (rel: string): string => rel.replace(/\.[cm]?[tj]s$/, '').split('/').map(p => ident(p.replace(/[^A-Za-z0-9_]/g, '_'))).join('::');
const str = (s: string): string => '"' + [...s].map(c => {
    const n = c.codePointAt(0)!;
    return c === '"' || c === '\\' ? '\\' + c : c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : n < 32 || n === 127 ? `\\u{${n.toString(16)}}` : c;
}).join('') + '"';
const num = (v: number): string => Number.isInteger(v) && Math.abs(v) < 1e21 ? `${v}.0` : `${v}`.includes('.') || `${v}`.includes('e') ? `${v}` : `${v}.0`;

/** The second overload of `f` is `f_2`. */
const overloadName = (name: string, i: number): string => i ? `${name}_${i + 1}` : name;

/** One package: every source file, translated against one TypeScript program. */
export class TypedRustTranspiler {
    classes = new Map<string, ClassInfo>();
    enums = new Map<string, EnumInfo>();
    items = new Map<string, Item>();
    private loops: Loop[] = [];
    private stopped = new Set<Node>();
    private valueTypes = new Map<string, RT>();
    private overloadTypes = new Map<string, RT>();
    private seen: number[] = [];
    mutatedFields = new Set<string>();
    overloads = new Map<string, Node[]>();
    refused: Unsupported[] = [];
    private file!: { rel: string, sf: Node, module: string };
    private uses = new Map<string, string>();
    private own = new Set<string>();
    private env = new Map<number, Local>();
    private fn: Fn[] = [];
    private tmp = 0;
    private resolving = new Set<string>();

    /** `absent`: names from the host that have no Rust source and that the package itself tests for before use. */
    constructor(private ck: Checker, private files: { rel: string, sf: Node }[], private pathOf: Map<string, string>, private absent = new Set<string>()) {
        for (const f of files) this.index(f.rel, f.sf);
        for (const f of files) this.findMutatedFields(f.sf);
    }

    // ---- errors ---------------------------------------------------------------------------------------------------

    private at(n: Node): string {
        const sf = this.file.sf, text: string = sf.text;
        let line = 1; for (let i = 0, e = n.getStart ? n.getStart(sf) : n.pos; i < e; i++) if (text.charCodeAt(i) === 10) line++;
        return `${this.file.rel}:${line}`;
    }
    private no(n: Node, what: string): never {
        throw new Unsupported(`${what}: ${String(n.getText ? n.getText(this.file.sf) : '').replace(/\s+/g, ' ').slice(0, 90)}`, this.at(n));
    }

    // ---- what the package declares --------------------------------------------------------------------------------

    private index(rel: string, sf: Node): void {
        const module = moduleOf(rel);
        for (const s of sf.statements) {
            const add = (name: string, node: Node, kind: string) => {
                const key = `${rel}#${name}`, old = this.items.get(key);
                // a namespace or an overload merged with another declaration of the same name keeps the first kind
                if (!old || (kind !== 'namespace' && old.kind === 'namespace')) this.items.set(key, { key, rel, name, module, node, kind });
            };
            if (s.kind === K.ClassDeclaration && s.name) add(s.name.text, s, 'class');
            else if (s.kind === K.InterfaceDeclaration) add(s.name.text, s, 'interface');
            else if (s.kind === K.TypeAliasDeclaration) add(s.name.text, s, 'alias');
            else if (s.kind === K.EnumDeclaration) add(s.name.text, s, 'enum');
            else if (s.kind === K.FunctionDeclaration && s.name && s.body) add(s.name.text, s, 'function');
            else if (s.kind === K.FunctionDeclaration && s.name) { const k = `${rel}#${s.name.text}`; this.overloads.set(k, [...(this.overloads.get(k) ?? []), s]); }
            else if (s.kind === K.ModuleDeclaration) add(s.name.text, s, 'namespace');
            else if (s.kind === K.ExportAssignment && !s.isExportEquals && s.expression.kind !== K.Identifier) add('default', s, 'value');
            else if (this.expando(s)) add(`${s.expression.left.expression.text}.${s.expression.left.name.text}`, s, 'value');
            else if (s.kind === K.VariableStatement) for (const d of s.declarationList.declarations) if (d.name.kind === K.Identifier) {
                add(d.name.text, d, d.initializer && this.isFn(d.initializer) ? 'function' : 'value');
            }
        }
    }

    private isFn(n: Node): boolean { return n.kind === K.ArrowFunction || n.kind === K.FunctionExpression; }

    /** `f.name = value` beside `function f`: TypeScript reads it as a member of `f`. */
    private expando(s: Node): boolean {
        const e = s.kind === K.ExpressionStatement && s.expression;
        return !!e && e.kind === K.BinaryExpression && e.operatorToken.kind === K.EqualsToken && e.left.kind === K.PropertyAccessExpression
            && e.left.expression.kind === K.Identifier && [...this.items.values()].some(i => i.kind === 'function' && i.name === e.left.expression.text);
    }
    private runs(rel: string): boolean {
        return this.files.find(f => f.rel === rel)!.sf.statements.some((x: Node) => this.isCode(x));
    }
    private isCode(x: Node): boolean {
        return [K.ForStatement, K.WhileStatement, K.ForOfStatement, K.IfStatement, K.TryStatement].includes(x.kind)
            || x.kind === K.ExpressionStatement && x.expression.kind !== K.StringLiteral && !this.expando(x);
    }
    /** Another file's declaration, read with that file's own names in scope. */
    private within<T>(rel: string, f: () => T): T {
        const was = [this.file, this.env, this.fn, this.loops, this.uses, this.own] as const;
        this.file = { rel, sf: this.files.find(x => x.rel === rel)!.sf, module: moduleOf(rel) };
        [this.env, this.fn, this.loops, this.uses, this.own] = [new Map(), [], [], new Map(), new Set()];
        try { return f(); } finally { [this.file, this.env, this.fn, this.loops, this.uses, this.own] = was; }
    }
    private name(p: string): string { return `${p}_${++this.tmp}`; }

    /** Fields assigned outside their own constructor are shared cells, so every copy of the object sees the change. */
    private findMutatedFields(sf: Node): void {
        const visit = (n: Node, ctor: boolean) => {
            const inCtor = n.kind === K.Constructor || (ctor && !(n.kind === K.FunctionExpression || n.kind === K.ArrowFunction || n.kind === K.FunctionDeclaration));
            const target = n.kind === K.BinaryExpression && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment ? n.left
                : (n.kind === K.PrefixUnaryExpression || n.kind === K.PostfixUnaryExpression) && (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken) ? n.operand : undefined;
            if (target?.kind === K.PropertyAccessExpression && !(inCtor && target.expression.kind === K.ThisKeyword)) {
                const key = this.typeKey(this.ck.getTypeAtLocation(target.expression));
                if (key) this.mutatedFields.add(`${key}.${target.name.text}`);
            }
            n.forEachChild((c: Node) => { visit(c, inCtor); });
        };
        visit(sf, false);
    }

    private keyOf(sym: Sym | undefined): string | undefined {
        if (!sym) return undefined;
        for (const d of sym.declarations ?? []) {
            const rel = this.pathOf.get(String(d.path).toLowerCase());
            if (rel !== undefined) return `${rel}#${sym.name === 'default' ? (d.resolve()?.name?.text ?? 'default') : sym.name}`;
        }
        return undefined;
    }

    /** What declares an object type: the alias, for `type State = { ... }`. */
    private typeKey(t: Type): string | undefined {
        if (!t) return undefined;
        if (t.isUnionType?.()) return t.getTypes().map((m: Type) => this.typeKey(m)).find(Boolean);
        const alias = this.keyOf(t.getAliasSymbol?.());
        return alias && this.items.get(alias)?.node.type?.kind === K.TypeLiteral ? alias : this.keyOf(t.getSymbol?.());
    }
    private inLib(sym: Sym | undefined): boolean { return !!sym && !this.keyOf(sym); }

    private typeParams(node: Node): TypeParam[] {
        // a parameter with a constraint is there for TypeScript to compute other types from: it is printed as the constraint
        return (node.typeParameters ?? []).map((p: Node, index: number) => ({ id: this.ck.getTypeAtLocation(p).id, name: p.name.text, index, node: p }))
            .filter((p: any) => !p.node.constraint).map(({ id, name, index }: any) => ({ id, name, index }));
    }

    private classInfo(key: string, at: Node): ClassInfo {
        const had = this.classes.get(key);
        if (had) return had;
        const item = this.items.get(key);
        if (!item) this.no(at, `no declaration for ${key}`);
        const { node } = item, kind = node.kind === K.ClassDeclaration ? 'class' : 'interface', members = node.type?.members ?? node.members;
        const info: ClassInfo = { key, name: item.name, module: item.module, tps: this.typeParams(node), kind, fields: [], node };
        this.classes.set(key, info);
        for (const h of node.heritageClauses ?? []) {
            if (h.token === K.ExtendsKeyword) this.no(h, 'extends');
        }
        const field = (name: string, t: Type, optional: boolean) => {
            const rt = this.rt(t, at);
            info.fields.push({ name, rt: optional && rt.k !== 'opt' ? { k: 'opt', t: rt } : rt, mutable: this.mutatedFields.has(`${key}.${name}`) });
        };
        for (const m of members) {
            const isStatic = (m.modifiers ?? []).some((x: Node) => x.kind === K.StaticKeyword);
            if (m.kind === K.PropertyDeclaration && !isStatic) field(this.memberName(m), this.ck.getTypeAtLocation(m), !!m.questionToken || !!m.postfixToken && m.postfixToken.kind === K.QuestionToken);
            else if (m.kind === K.PropertySignature) field(this.memberName(m), this.ck.getTypeAtLocation(m), !!(m.questionToken ?? (m.postfixToken?.kind === K.QuestionToken)));
            else if (m.kind === K.Constructor) for (const p of m.parameters) if ((p.modifiers ?? []).length) field(p.name.text, this.ck.getTypeAtLocation(p), !!p.questionToken);
            else if (kind === 'interface') this.no(m, 'interface member that is not a property');
        }
        return info;
    }

    private memberName(m: Node): string {
        if (m.name.kind === K.Identifier || m.name.kind === K.StringLiteral) return m.name.text;
        return this.no(m, 'member name');
    }

    private enumInfo(key: string, at: Node): EnumInfo | undefined {
        const had = this.enums.get(key);
        if (had) return had;
        const item = this.items.get(key);
        if (!item || item.kind !== 'alias' || this.resolving.has(key)) return undefined;
        const t = this.ck.getTypeAtLocation(item.node.name);
        if (!t.isUnionType()) return undefined;
        this.resolving.add(key);
        try {
            const parts = t.getTypes().map((m: Type) => this.rt(m, at));
            if (parts.length < 2 || !parts.every((p: RT) => p.k === 'class')) return undefined;
            const info: EnumInfo = {
                key, name: item.name, module: item.module, tps: this.typeParams(item.node),
                members: parts.map((rt: any) => ({ variant: this.classInfo(rt.key, at).name, rt })),
            };
            this.enums.set(key, info);
            return info;
        } finally { this.resolving.delete(key); }
    }

    // ---- types ----------------------------------------------------------------------------------------------------

    rt(t: Type, at: Node): RT {
        if (!t) return this.no(at, 'a type TypeScript does not give');
        const f: number = t.flags;
        if (f & (TF.Any | TF.Unknown)) return ANY;
        if (f & TF.Never) return NEVER;
        if (f & (TF.Undefined | TF.Null | TF.Void)) return UNIT;
        if (f & (TF.String | TF.StringLiteral | TF.TemplateLiteral | TF.StringMapping)) return STR;
        if (f & (TF.Number | TF.NumberLiteral)) return NUM;
        if (f & (TF.Boolean | TF.BooleanLiteral)) return BOOL;
        if (f & TF.TypeParameter) {
            const c = t.getConstraint();
            return c ? this.rt(c, at) : { k: 'param', id: t.id, name: t.getSymbol().name };
        }
        if (f & (TF.Conditional | TF.IndexedAccess | TF.Substitution)) {
            const c = this.ck.getBaseConstraintOfType(t);
            return c && c.id !== t.id ? this.rt(c, at) : ANY;
        }
        if (t.isUnionType()) return this.unionRt(t, at);
        if (f & TF.Object) return this.objectRt(t, at);
        return this.no(at, `type ${this.ck.typeToString(t)}`);
    }

    private unionRt(t: Type, at: Node): RT {
        const alias = t.getAliasSymbol?.();
        const key = this.keyOf(alias);
        if (key && this.enumInfo(key, at)) {
            const all = t.getAliasTypeArguments();
            return { k: 'enum', key, args: this.enums.get(key)!.tps.map(p => this.rt(all[p.index!], at)) };
        }
        let parts: RT[] = [], optional = false;
        for (const m of t.getTypes()) {
            const r = this.rt(m, at);
            if (r.k === 'unit') optional = true;
            else if (!parts.some(p => this.same(p, r))) parts.push(r);
        }
        // a named union whose members are all here, though TypeScript no longer carries its name
        for (const [ekey, item] of this.items) {
            if (item.kind !== 'alias' || parts.length < 2) continue;
            const info = this.enumInfo(ekey, at);
            if (!info) continue;
            const m = new Map<number, RT>(), used: RT[] = [];
            const all = info.members.every(v => { const hit = parts.find(p => p.k === 'class' && p.key === (v.rt as any).key && this.unify(v.rt, p, m)); if (hit) used.push(hit); return !!hit; });
            if (all && info.tps.every(p => m.has(p.id))) parts = [{ k: 'enum', key: ekey, args: info.tps.map(p => m.get(p.id)!) }, ...parts.filter(p => !used.includes(p))];
        }
        if (parts.length === 0) return UNIT;
        const r = this.eitherOf(parts);
        return optional ? { k: 'opt', t: r } : r;
    }
    private eitherOf(parts: RT[]): RT { return parts.reduceRight((b, a) => ({ k: 'either', a, b })); }

    private objectRt(t: Type, at: Node): RT {
        // a type made of itself without a name cannot be written down
        if (this.seen.filter(x => x === t.id).length > 1 || this.seen.length > 60) return this.no(at, `type that contains itself: ${this.ck.typeToString(t).slice(0, 60)}`);
        this.seen.push(t.id);
        try { return this.objectType(t, at); } finally { this.seen.pop(); }
    }

    private objectType(t: Type, at: Node): RT {
        const sym = t.getSymbol?.(), name = sym?.name, key = this.keyOf(sym);
        const args = (): RT[] => this.ck.getTypeArguments(t).map((a: Type) => this.rt(a, at));
        if (!key && sym && t.isTypeReference()) {
            if (name === 'Array' || name === 'ReadonlyArray') return { k: 'arr', t: args()[0] };
            if (name === 'Promise' || name === 'PromiseLike') return { k: 'promise', t: args()[0] };
        }
        if (!key && name && TYPED[name]) return { k: 'typed', e: TYPED[name] };
        if (!key && name === 'RegExp') return { k: 'regex' };
        if (!key && name && ERRORS.includes(name)) return this.errorRt();
        const alias = this.typeKey(t);
        if (alias && alias !== key) {
            const info = this.classInfo(alias, at), all = t.getAliasTypeArguments() ?? [];
            return { k: 'class', key: alias, args: info.tps.map(p => this.rt(all[p.index!], at)) };
        }
        if (key && this.items.has(key) && (t.isClassOrInterface() || t.isTypeReference())) {
            const info = this.classInfo(key, at), all = info.tps.length ? args() : [];
            return { k: 'class', key, args: info.tps.map(p => all[p.index!]) };
        }
        const calls = t.getCallSignatures();
        if (calls.length === 1 && t.getProperties().length === 0) return this.fnRt(calls[0], at);
        if (calls.length === 0 && !t.getConstructSignatures().length && !t.getIndexInfos().length && (!sym || !this.inLib(sym) || name === '__type' || name === '__object')) {
            const props = t.getProperties();
            return this.shape(props.map((p: Sym) => p.name), props.map((p: Sym) => {
                const r = this.rt(this.ck.getTypeOfSymbol(p), at);
                return (p.flags & SF.Optional) && r.k !== 'opt' ? { k: 'opt', t: r } as RT : r;
            }), at);
        }
        return this.no(at, `type ${this.ck.typeToString(t)}`);
    }
    /** TypeScript's own `interface Error`, which every error class of the language shares. */
    private errorRt(): RT {
        if (!this.classes.has(ERROR)) {
            this.classes.set(ERROR, { key: ERROR, name: 'Error', module: 'shapes', kind: 'interface', tps: [], fields: [
                { name: 'name', rt: STR, mutable: false }, { name: 'message', rt: STR, mutable: false }, { name: 'stack', rt: { k: 'opt', t: STR }, mutable: false }] });
        }
        return { k: 'class', key: ERROR, args: [] };
    }
    private error(name: string, message: string): string {
        this.errorRt();
        return `${this.item('Error', 'shapes')} { name: ${str(name)}.to_string(), message: ${message}, stack: Some(std::backtrace::Backtrace::force_capture().to_string()) }`;
    }

    private fnRt(sig: any, at: Node): RT {
        const ps = sig.getParameters();
        if (sig.getTypeParameters().length) this.no(at, 'generic function type');
        return {
            k: 'fn', rest: sig.hasRestParameter, ret: this.rt(sig.getReturnType(), at), params: ps.map((p: Sym) => {
                const r = this.rt(this.ck.getTypeOfSymbol(p), at), d = p.valueDeclaration?.resolve();
                return d && (d.questionToken || d.initializer) && r.k !== 'opt' && r.k !== 'unit' ? { k: 'opt', t: r } as RT : r;
            }),
        };
    }

    private shape(names: string[], types: RT[], at: Node): RT {
        if (!names.length || names.some(n => !/^[A-Za-z_$][\w$]*$/.test(n))) this.no(at, 'object type');
        const name = names.map(pascal).join(''), key = `shapes#${names.join(',')}`;
        if (!this.classes.has(key)) {
            const tps = names.map((_n, i) => ({ id: -(this.classes.size * 100 + i + 1), name: `T${i}` }));
            this.classes.set(key, { key, name, module: 'shapes', kind: 'shape', tps, fields: names.map((n, i) => ({ name: n, rt: { k: 'param', ...tps[i] }, mutable: false })) });
        }
        return { k: 'class', key, args: types };
    }

    private same(a: RT, b: RT): boolean {
        if (a.k !== b.k) return false;
        const x = a as any, y = b as any;
        switch (a.k) {
        case 'param': return x.id === y.id;
        case 'opt': case 'arr': case 'promise': return this.same(x.t, y.t);
        case 'fn': return x.rest === y.rest && x.params.length === y.params.length && this.same(x.ret, y.ret) && x.params.every((p: RT, i: number) => this.same(p, y.params[i]));
        case 'class': case 'enum': return x.key === y.key && x.args.every((p: RT, i: number) => this.same(p, y.args[i]));
        case 'either': return this.same(x.a, y.a) && this.same(x.b, y.b);
        case 'typed': return x.e === y.e;
        default: return true;
        }
    }
    private hasHole(a: RT): boolean {
        const x = a as any;
        return a.k === 'hole' || !!(x.t && this.hasHole(x.t)) || !!(x.args?.some((p: RT) => this.hasHole(p))) || !!(x.params?.some((p: RT) => this.hasHole(p)))
            || !!(x.ret && this.hasHole(x.ret)) || !!(a.k === 'either' && (this.hasHole(x.a) || this.hasHole(x.b)));
    }
    private subst(a: RT, m: Map<number, RT>): RT {
        const s = (x: RT) => this.subst(x, m), x = a as any;
        switch (a.k) {
        case 'param': return m.get(a.id) ?? a;
        case 'opt': { const t = s(x.t); return t.k === 'opt' || t.k === 'unit' ? t : { k: 'opt', t }; }
        case 'arr': case 'promise': return { k: a.k, t: s(x.t) };
        case 'fn': return { k: 'fn', rest: a.rest, params: a.params.map(s), ret: s(a.ret) };
        case 'class': case 'enum': return { k: a.k, key: a.key, args: a.args.map(s) };
        case 'either': return { k: 'either', a: s(a.a), b: s(a.b) };
        default: return a;
        }
    }
    /** Every type parameter left over stands for something not known yet. */
    private holes(a: RT, ids: Set<number>): RT { return this.subst(a, new Map([...ids].map(i => [i, HOLE]))); }

    /** Read the type parameters of `d` off `a`. Keeps what is already known; false when the two cannot match. */
    private unify(d: RT, a: RT, m: Map<number, RT>): boolean {
        if (a.k === 'hole' || a.k === 'any' && d.k !== 'param' || a.k === 'never') return true;
        if (d.k === 'param') {
            const had = m.get(d.id);
            if (!had || this.hasHole(had)) { if (!this.hasHole(a) || !had) m.set(d.id, a); }
            return true;
        }
        const x = d as any, y = a as any;
        if (a.k === 'opt' && d.k !== 'opt') return this.unify(d, a.t, m);
        if (d.k === 'opt' && a.k !== 'opt') return this.unify(d.t, a, m);
        if (a.k === 'enum' && d.k === 'class') { const v = this.variants(a).find(v => (v.rt as any).key === d.key); return !!v && this.unify(d, v.rt, m); }
        if (d.k === 'enum' && a.k === 'class') { const v = this.variants(d).find(v => (v.rt as any).key === a.key); return !!v && this.unify(v.rt, a, m); }
        if (a.k === 'either' && d.k !== 'either') return [a.a, a.b].some(p => { const t = new Map(m); if (d.k === p.k && this.unify(d, p, t)) { for (const [k, v] of t) m.set(k, v); return true; } return false; });
        if (d.k === 'either' && a.k !== 'either') {
            // match the member of the same form first (Promise<A> against A | Promise<A>), and the bare parameter last
            const ms = [d.a, d.b].sort((p, q) => Number(p.k === 'param') - Number(q.k === 'param'));
            return ms.some(p => { if (p.k !== 'param' && p.k !== a.k) return false; return this.unify(p, a, m); });
        }
        if (d.k !== a.k) return false;
        switch (d.k) {
        case 'opt': case 'arr': case 'promise': return this.unify(x.t, y.t, m);
        case 'fn': return x.params.every((p: RT, i: number) => !y.params[i] || this.unify(p, y.params[i], m)) && this.unify(x.ret, y.ret, m);
        case 'class': case 'enum': return x.key === y.key && x.args.every((p: RT, i: number) => this.unify(p, y.args[i], m));
        case 'either': return this.unify(x.a, y.a, m) && this.unify(x.b, y.b, m);
        default: return true;
        }
    }

    private variants(e: RT): { code: string, rt: RT }[] {
        if (e.k === 'either') return [{ code: 'futures::future::Either::Left', rt: e.a }, { code: 'futures::future::Either::Right', rt: e.b }];
        if (e.k !== 'enum') return [];
        const info = this.enums.get(e.key)!, m = new Map(info.tps.map((p, i) => [p.id, e.args[i]]));
        return info.members.map(v => ({ code: `${this.item(info.name, info.module)}::${ident(v.variant)}`, rt: this.subst(v.rt, m) }));
    }

    // ---- printing types -------------------------------------------------------------------------------------------

    /** The name to write for something another module declares, importing it unless this file already uses that name. */
    private item(name: string, module: string): string {
        const full = `crate::${module}::${ident(name)}`;
        if (module === this.file.module) return ident(name);
        if (name === 'default' || this.own.has(name) || (this.uses.has(name) && this.uses.get(name) !== full)) return full;
        this.uses.set(name, full);
        return ident(name);
    }
    private fallible(t: string): string { return `std::result::Result<${t}, Rc<dyn Any>>`; }
    private p(t: RT): string {
        switch (t.k) {
        case 'str': return 'String';
        case 'num': return 'f64';
        case 'bool': return 'bool';
        case 'unit': return '()';
        case 'never': return 'std::convert::Infallible';
        case 'any': return 'Rc<dyn Any>';
        case 'hole': return '_';
        case 'param': return t.name;
        case 'opt': return `Option<${this.p(t.t)}>`;
        case 'arr': return `Rc<RefCell<Vec<${this.p(t.t)}>>>`;
        case 'typed': return `Rc<RefCell<Vec<${t.e}>>>`;
        case 'regex': return 'Rc<regress::Regex>';
        case 'promise': return `futures::future::Shared<futures::future::LocalBoxFuture<'static, ${this.fallible(this.p(t.t))}>>`;
        case 'fn': return `Rc<dyn Fn(${t.params.map(x => this.p(x)).join(', ')}) -> ${this.fallible(this.p(t.ret))}>`;
        case 'either': return `futures::future::Either<${this.p(t.a)}, ${this.p(t.b)}>`;
        case 'class': case 'enum': {
            const i = t.k === 'class' ? this.classes.get(t.key)! : this.enums.get(t.key)!;
            return this.item(i.name, i.module) + (t.args.length ? `<${t.args.map(x => this.p(x)).join(', ')}>` : '');
        }
        }
    }
    private generics(tps: TypeParam[], bounds = true): string { return tps.length ? `<${tps.map(p => p.name + (bounds ? ": Clone + 'static" : '')).join(', ')}>` : ''; }
    private turbofish(args: RT[]): string { return args.length && !args.some(a => this.hasHole(a)) ? `::<${args.map(a => this.p(a)).join(', ')}>` : ''; }

    // ---- conversions ----------------------------------------------------------------------------------------------

    /** `code`, of type `from`, as a `to`. */
    private to(e: Ex, to: RT, at: Node): string {
        const { code } = e, from = e.rt;
        if (this.same(from, to) || to.k === 'hole') return code;
        if (from.k === 'never') return `match ${code} {}`;
        if (to.k === 'any') {
            const v = (rt: RT): string => this.to({ code: 'v', rt }, ANY, at);
            if (from.k === 'opt') return `match ${code} { Some(v) => ${v(from.t)}, None => Rc::new(()) as Rc<dyn Any> }`;
            if (from.k === 'either' || from.k === 'enum') return `match ${code} { ${this.variants(from).map(x => `${x.code}(v) => ${v(x.rt)}`).join(', ')} }`;
            if (from.k === 'param') { const t = this.name('v'); return `{ let ${t} = ${code}; match (&${t} as &dyn Any).downcast_ref::<Rc<dyn Any>>() { Some(v) => v.clone(), None => Rc::new(${t}) as Rc<dyn Any> } }`; }
            return `(Rc::new(${code}) as Rc<dyn Any>)`;
        }
        if (from.k === 'any') {
            if (to.k === 'unit') return `{ let _ = ${code}; }`;
            const t = this.name('v');
            if (to.k === 'opt') return `{ let ${t} = ${code}; if ${t}.is::<()>() { None } else { Some(${this.to({ code: t, rt: ANY }, to.t, at)}) } }`;
            if (to.k === 'either' || to.k === 'enum') {
                const vs = this.variants(to);
                return `{ let ${t} = ${code}; ${vs.map((v, i) => i === vs.length - 1 ? `{ ${v.code}(${this.to({ code: t, rt: ANY }, v.rt, at)}) }` : `if ${t}.is::<${this.p(v.rt)}>() { ${v.code}(${this.to({ code: t, rt: ANY }, v.rt, at)}) }`).join(' else ')} }`;
            }
            if (to.k === 'param') return `{ let ${t} = ${code}; match (&${t} as &dyn Any).downcast_ref::<${to.name}>() { Some(v) => v.clone(), None => (*${t}.downcast::<${to.name}>()?).clone() } }`;
            return `(*${code}.downcast::<${this.p(to)}>()?).clone()`;
        }
        if (to.k === 'unit') return `{ let _ = ${code}; }`;
        if (to.k === 'opt') {
            if (from.k === 'unit') return 'None';
            if (from.k !== 'opt') return `Some(${this.to(e, to.t, at)})`;
            return `${code}.map(|v| -> ${this.fallible(this.p(to.t))} { std::result::Result::Ok(${this.to({ code: 'v', rt: from.t }, to.t, at)}) }).transpose()?`;
        }
        if (from.k === 'either' || from.k === 'enum') {
            // from one union to another, member by member
            if (to.k === 'enum' || to.k === 'either' || this.variants(from).every(v => this.fits(v.rt, to))) {
                return `match ${code} { ${this.variants(from).map(v => `${v.code}(v) => ${this.to({ code: 'v', rt: v.rt }, to, at)}`).join(', ')} }`;
            }
        }
        if (to.k === 'enum' || to.k === 'either') {
            const vs = this.variants(to), hit = vs.find(v => this.same(v.rt, from)) ?? vs.find(v => this.fits(from, v.rt));
            if (hit) return `${hit.code}(${this.to(e, hit.rt, at)})`;
        }
        if (from.k === 'arr' && to.k === 'arr') {
            const inner = this.to({ code: 'v', rt: from.t }, to.t, at);
            return `Rc::new(RefCell::new(${code}.borrow().iter().cloned().map(|v| -> ${this.fallible(this.p(to.t))} { std::result::Result::Ok(${inner}) }).collect::<std::result::Result<Vec<_>, _>>()?))`;
        }
        if (from.k === 'fn' && to.k === 'fn' && from.params.length <= to.params.length) {
            const ps = to.params.map((x, i) => `a${i}: ${this.p(x)}`).join(', ');
            const call = `f(${from.params.map((x, i) => this.to({ code: `a${i}`, rt: to.params[i] }, x, at)).join(', ')})?`;
            return `{ let f = ${code}; Rc::new(move |${ps}| -> ${this.fallible(this.p(to.ret))} { std::result::Result::Ok(${this.to({ code: call, rt: from.ret }, to.ret, at)}) }) as ${this.p(to)} }`;
        }
        return this.no(at, `no conversion from ${this.p(from)} to ${this.p(to)}`);
    }
    private fits(from: RT, to: RT): boolean {
        if (this.same(from, to) || from.k === 'never') return true;
        if (to.k === 'opt') return from.k === 'unit' || this.fits(from.k === 'opt' ? from.t : from, to.t);
        if (from.k === 'enum' || from.k === 'either') return this.variants(from).every(v => this.fits(v.rt, to));
        if (to.k === 'enum' || to.k === 'either') return this.variants(to).some(v => this.fits(from, v.rt));
        if (from.k === 'fn' && to.k === 'fn') return from.params.length <= to.params.length && this.fits(from.ret, to.ret);
        return false;
    }

    /** A value TypeScript has narrowed: take the member out of the union it is stored as. */
    private narrow(e: Ex, t: Type, at: Node): Ex {
        const { rt } = e;
        if (rt.k === 'any') {
            if (t.flags & (TF.Any | TF.Unknown | TF.Never | TF.Undefined | TF.Null | TF.Void)) return e;
            let to: RT;
            try { to = this.rt(t, at); } catch { return e; }
            return to.k === 'any' ? e : { code: this.to(this.val(e), to, at), rt: to };
        }
        const parts: Type[] = t.isUnionType() ? t.getTypes() : [t];
        if (rt.k === 'opt') {
            if (parts.some(p => p.flags & (TF.Undefined | TF.Null | TF.Void | TF.Any | TF.Unknown))) return e;
            return this.narrow({ code: `${this.owned(e)}.unwrap()`, rt: rt.t }, t, at);
        }
        if (rt.k === 'enum' || rt.k === 'either') {
            if (t.flags & (TF.Any | TF.Unknown | TF.Never)) return e;
            let heads: string[];
            try { heads = parts.map(p => this.head(this.rt(p, at))); } catch { return e; }
            const vs = this.variants(rt), kept = vs.filter(v => this.heads(v.rt).some(h => heads.includes(h)));
            if (kept.length !== 1 || vs.length === 1) return e;
            const only = { code: `match ${this.owned(e)} { ${kept[0].code}(v) => v, _ => unreachable!() }`, rt: kept[0].rt };
            return this.narrow(only, t, at);
        }
        return e;
    }
    private head(t: RT): string { return t.k === 'class' || t.k === 'enum' ? t.key : t.k === 'param' ? `param:${t.name}` : t.k === 'typed' ? `typed:${t.e}` : t.k; }
    private heads(t: RT): string[] { return t.k === 'enum' || t.k === 'either' ? [this.head(t), ...this.variants(t).flatMap(v => this.heads(v.rt))] : [this.head(t)]; }
    private copy(t: RT): boolean { return t.k === 'num' || t.k === 'bool' || t.k === 'unit'; }
    private owned(e: Ex): string { return e.place && !this.copy(e.rt) ? `${e.code}.clone()` : e.code; }
    private val(e: Ex): Ex { return { code: this.owned(e), rt: e.rt, int: e.int, raw: e.raw }; }
    private raw(e: Ex): Ex { return e.raw ?? e; }

    // ---- expressions ----------------------------------------------------------------------------------------------

    /** The expression as an owned value of exactly the type `want`. */
    private want(n: Node, want: RT): string {
        const e = this.val(this.ex(n, want));
        return this.to(e, want, n);
    }

    private local(n: Node): Local | undefined {
        const s = n.parent?.kind === K.ShorthandPropertyAssignment ? this.ck.getShorthandAssignmentValueSymbol(n.parent) : this.ck.getSymbolAtLocation(n);
        return s && this.env.get(s.id);
    }

    private ex(n: Node, want: RT = HOLE): Ex {
        switch (n.kind) {
        case K.ParenthesizedExpression: { const e = this.ex(n.expression, want); return e.place ? e : { ...e, code: `(${e.code})` }; }
        case K.StringLiteral: case K.NoSubstitutionTemplateLiteral: return { code: `${str(n.text)}.to_string()`, rt: STR };
        case K.NumericLiteral: return { code: num(Number(n.text)), rt: NUM };
        case K.TrueKeyword: return { code: 'true', rt: BOOL };
        case K.FalseKeyword: return { code: 'false', rt: BOOL };
        case K.NullKeyword: return { code: '()', rt: UNIT };
        case K.ThisKeyword: {
            const f = this.fn.at(-1)!;
            if (!f.thisRt || f.ctor) this.no(n, 'this');
            return { code: f.thisName, rt: f.thisRt, place: true };
        }
        case K.Identifier: return this.identifier(n, want);
        case K.AsExpression: case K.TypeAssertionExpression: case K.SatisfiesExpression: {
            const t = this.rt(this.ck.getTypeAtLocation(n), n), e = this.sure(this.val(this.ex(n.expression, t)), t, n);
            return { code: this.to(e, t, n), rt: t };
        }
        case K.RegularExpressionLiteral: return this.regex(n);
        case K.OmittedExpression: return { code: '()', rt: UNIT };
        case K.NonNullExpression: { return this.sure(this.val(this.ex(n.expression)), NEVER, n); }
        case K.ArrowFunction: case K.FunctionExpression: return this.closure(n, want);
        case K.ConditionalExpression: {
            const t = this.settled(want) ? want : this.rt(this.ck.getTypeAtLocation(n), n);
            const c = this.cond(n.condition);
            if (c === 'true' || c === 'false') return this.ex(c === 'true' ? n.whenTrue : n.whenFalse, want);
            return { code: `if ${c} { ${this.want(n.whenTrue, t)} } else { ${this.want(n.whenFalse, t)} }`, rt: t };
        }
        case K.PropertyAccessExpression: return this.property(n);
        case K.ElementAccessExpression: return this.element(n);
        case K.CallExpression: return this.call(n, want);
        case K.NewExpression: return this.construct(n, want);
        case K.ObjectLiteralExpression: return this.objectLiteral(n, want);
        case K.ArrayLiteralExpression: {
            const ctx = want.k === 'arr' ? want : this.rt(this.ck.getTypeAtLocation(n), n);
            if (ctx.k !== 'arr') this.no(n, 'array literal');
            if (n.elements.some((x: Node) => x.kind === K.SpreadElement || x.kind === K.OmittedExpression)) this.no(n, 'array spread');
            const t = ctx.t.k === 'hole' || ctx.t.k === 'never' ? (n.elements.length ? this.val(this.ex(n.elements[0])).rt : ctx.t) : ctx.t;
            return { code: `Rc::new(RefCell::new(${n.elements.length ? `vec![${n.elements.map((x: Node) => this.want(x, t)).join(', ')}]` : `Vec::${this.hasHole(t) ? '' : `<${this.p(t)}>::`}new()`}))`, rt: { k: 'arr', t } };
        }
        case K.TemplateExpression: {
            let f = this.braces(n.head.text); const args: string[] = [];
            for (const s of n.templateSpans) { f += '{}' + this.braces(s.literal.text); args.push(this.text(s.expression)); }
            return { code: `format!(${str(f)}, ${args.join(', ')})`, rt: STR };
        }
        case K.PrefixUnaryExpression:
            if (n.operator === K.ExclamationToken) return { code: `!(${this.cond(n.operand)})`, rt: BOOL };
            if (n.operator === K.MinusToken) return { code: `-(${this.want(n.operand, NUM)})`, rt: NUM };
            if (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken) return this.step(n, true);
            if (n.operator === K.TildeToken) { const v = `(!${toInt(this.number(n.operand))})`; return { code: `f64::from(${v})`, rt: NUM, int: v }; }
            if (n.operator === K.PlusToken && this.ex(n.operand).rt.k === 'num') return this.number(n.operand);
            return this.no(n, 'unary operator');
        case K.PostfixUnaryExpression: return this.step(n, false);
        case K.BinaryExpression: return this.binary(n, want);
        case K.AwaitExpression: return this.awaited(this.val(this.ex(n.expression, want.k === 'hole' ? HOLE : { k: 'promise', t: want })), n);
        case K.TypeOfExpression: return this.no(n, 'typeof as a value');
        }
        return this.no(n, K[n.kind]);
    }

    private settled(t: RT): boolean { return !this.hasHole(t) && t.k !== 'any'; }

    /** `x!` and `x as T` say that a value is there without checking. Where it is not, this is the place that fails. */
    private sure(e: Ex, to: RT, n: Node): Ex {
        if (e.rt.k !== 'opt' || to.k === 'opt' || to.k === 'any') return e;
        return { code: `${e.code}.ok_or_else(|| Rc::new(${this.error('TypeError', `"${this.at(n)}: the value is undefined".to_string()`)}) as Rc<dyn Any>)?`, rt: e.rt.t };
    }
    private number(n: Node): Ex {
        const e = this.val(this.ex(n));
        return e.rt.k === 'num' ? e : { code: this.to(e, NUM, n), rt: NUM };
    }
    private regex(n: Node): Ex {
        const m = /^\/(.*)\/([a-z]*)$/s.exec(n.text)!;
        // a regular expression with `g` or `y` remembers where it stopped
        if (/[^imsu]/.test(m[2])) return this.no(n, 'regular expression flag');
        return { code: `Rc::new(regress::Regex::with_flags(${str(m[1])}, ${str(m[2])}).expect("TypeScript has checked this literal"))`, rt: { k: 'regex' } };
    }
    /** `++` and `--`: before the operand they give the new value, after it the old one. */
    private step(n: Node, before: boolean): Ex {
        const p = this.place(n.operand), opt = p.rt.k === 'opt', v = this.name('n');
        if ((opt ? (p.rt as any).t : p.rt).k !== 'num') return this.no(n, 'step on something that is not a number');
        const next = `${v} ${n.operator === K.PlusPlusToken ? '+' : '-'} 1.0`;
        return { code: `{ ${p.setup} let ${v}: f64 = ${p.get}${opt ? '.unwrap()' : ''}; ${p.set(opt ? `Some(${next})` : next)}; ${before ? next : v} }`, rt: NUM };
    }
    /** Something that can be assigned to. `setup` works out the object and the index once. */
    private place(n: Node): Place {
        if (n.kind === K.ParenthesizedExpression || n.kind === K.NonNullExpression) return this.place(n.expression);
        const cell = (setup: string, c: string, rt: RT): Place => ({ setup, rt, get: `${c}.borrow().clone()`, set: v => `*${c}.borrow_mut() = ${v}` });
        if (n.kind === K.Identifier) {
            const v = this.local(n), it = v ? undefined : this.global(n);
            if (v) return v.cell ? cell('', v.name, v.rt) : { setup: '', rt: v.rt, get: this.owned({ code: v.name, rt: v.rt, place: true }), set: x => `${v.name} = ${x}` };
            if (it?.kind === 'value' && this.isVariable(it)) { const c = this.name('c'); return cell(`let ${c} = ${this.load(it)};`, c, this.valueRt(it)); }
        }
        if (n.kind === K.PropertyAccessExpression) {
            const f = this.fn.at(-1)!, name = n.name.text;
            if (n.expression.kind === K.ThisKeyword && f.ctor) {
                const fl = f.ctor.fields.find(x => x.name === name);
                if (fl) return { setup: '', rt: fl.rt, get: `this_${name}.clone()`, set: v => `this_${name} = ${v}` };
            }
            const o = this.ex(n.expression), read = this.field(o, name, n), c = this.name('o');
            if (read && !read.place && o.rt.k === 'class') return cell(`let ${c} = ${this.owned(o)};`, `${c}.${ident(name)}`, read.rt);
        }
        if (n.kind === K.ElementAccessExpression) {
            const o = this.val(this.ex(n.expression)), [a, i, l] = [this.name('a'), this.name('i'), this.name('l')];
            const setup = `let ${a} = ${o.code}; let ${i}: f64 = ${this.number(n.argumentExpression).code};`, at = this.at(n).replace(/"/g, '');
            if (o.rt.k === 'typed') {
                // a byte array ignores an index it does not have
                const t = o.rt.e, w = t === 'f64' ? (v: string) => v : t === 'i32' ? (v: string) => toInt({ code: v, rt: NUM }) : (v: string) => `${toInt({ code: v, rt: NUM })} as ${t}`;
                return { setup, rt: NUM, get: this.at_(a, i, o.rt).code, set: v => `{ let mut ${l} = ${a}.borrow_mut(); if ${i} >= 0.0 && ${i}.fract() == 0.0 && (${i} as usize) < ${l}.len() { ${l}[${i} as usize] = ${w(v)}; } }` };
            }
            if (o.rt.k === 'arr') {
                const t = o.rt.t;
                return { setup, rt: t, get: this.at_(a, i, o.rt).code, set: v => `{ let v = ${v}; let mut ${l} = ${a}.borrow_mut(); if ${i} >= 0.0 && ${i} == ${l}.len() as f64 { ${l}.push(v); } else if ${i} >= 0.0 && ${i}.fract() == 0.0 && ${i} < ${l}.len() as f64 { ${l}[${i} as usize] = v; } else { return std::result::Result::Err(${this.to({ code: this.error('RangeError', `"${at}: this would leave a gap in the array".to_string()`), rt: this.errorRt() }, ANY, n)}); } }` };
            }
        }
        return this.no(n, 'assignment');
    }
    /** `list[index]`. Past the end JavaScript gives undefined: NaN where a number is expected, an error elsewhere. */
    private at_(list: string, index: string, rt: RT, at?: string): Ex {
        const whole = /^-?\d+\.0$/.test(index) && !index.startsWith('-');
        const x = this.name('x'), get = whole ? `${list}.borrow().get(${parseInt(index, 10)}_usize).cloned()` : `Some::<f64>(${index}).filter(|i| *i >= 0.0 && i.fract() == 0.0).and_then(|${x}| ${list}.borrow().get(${x} as usize).cloned())`;
        if (rt.k === 'typed') return rt.e === 'f64' ? { code: `${get}.unwrap_or(f64::NAN)`, rt: NUM } : { code: `${get}.map_or(f64::NAN, f64::from)`, rt: NUM, int: `${get}.map_or(0_i32, |x| x as i32)` };
        const t = (rt as any).t as RT;
        if (t.k === 'num') return { code: `${get}.unwrap_or(f64::NAN)`, rt: NUM };
        if (t.k === 'opt') return { code: `${get}.flatten()`, rt: t };
        return { code: `${get}.ok_or_else(|| Rc::new(${this.error('RangeError', `"${at ?? this.file.rel}: past the end of the array".to_string()`)}) as Rc<dyn Any>)?`, rt: t, raw: { code: get, rt: { k: 'opt', t } } };
    }
    private assignment(n: Node, used: boolean): Ex {
        const op: number = n.operatorToken.kind;
        if (n.left.kind === K.ArrayLiteralExpression || n.left.kind === K.ObjectLiteralExpression) return this.no(n, 'destructuring');
        const p = this.place(n.left), v = this.name('v');
        const done = (code: string, rt: RT): Ex => used ? { code: `{ ${p.setup} let ${v} = ${code}; ${p.set(this.to({ code: this.copy(rt) ? v : `${v}.clone()`, rt }, p.rt, n))}; ${v} }`, rt }
            : { code: `{ ${p.setup} let ${v}: ${this.p(p.rt)} = ${this.to({ code, rt }, p.rt, n)}; ${p.set(v)}; }`, rt: UNIT };
        if (op === K.EqualsToken) {
            const e = this.val(this.ex(n.right, p.rt.k === 'opt' ? p.rt.t : p.rt));
            return done(this.same(e.rt, p.rt) || used ? e.code : this.to(e, p.rt, n), this.same(e.rt, p.rt) || used ? e.rt : p.rt);
        }
        if (op === K.QuestionQuestionEqualsToken) {
            if (p.rt.k !== 'opt') return done(p.get, p.rt);
            return done(`match ${p.get} { Some(v) => v, None => ${this.want(n.right, p.rt.t)} }`, p.rt.t);
        }
        const plain = COMPOUND.get(op);
        if (plain === undefined) return this.no(n, 'assignment operator');
        const base = p.rt.k === 'opt' ? p.rt.t : p.rt;
        const e = this.arith(plain, { code: p.rt.k === 'opt' ? `${p.get}.unwrap()` : p.get, rt: base }, this.val(this.ex(n.right)), n);
        return done(e.code, e.rt);
    }
    /** Arithmetic, comparison by size and bit operators. */
    private arith(op: number, a: Ex, b: Ex, n: Node): Ex {
        if (a.rt.k === 'num' && b.rt.k === 'num') {
            const sign = new Map<number, string>([[K.PlusToken, '+'], [K.MinusToken, '-'], [K.AsteriskToken, '*'], [K.SlashToken, '/'], [K.PercentToken, '%']]).get(op);
            if (sign) return { code: `(${a.code} ${sign} ${b.code})`, rt: NUM };
            const bits = new Map<number, string>([[K.AmpersandToken, '&'], [K.BarToken, '|'], [K.CaretToken, '^']]).get(op);
            const int = bits ? `(${toInt(a)} ${bits} ${toInt(b)})` : op === K.LessThanLessThanToken ? `${toInt(a)}.wrapping_shl(${toInt(b)} as u32)` : op === K.GreaterThanGreaterThanToken ? `${toInt(a)}.wrapping_shr(${toInt(b)} as u32)` : undefined;
            if (int) return { code: `f64::from(${int})`, rt: NUM, int };
            if (op === K.GreaterThanGreaterThanGreaterThanToken) { const u = `(${toInt(a)} as u32).wrapping_shr(${toInt(b)} as u32)`; return { code: `f64::from(${u})`, rt: NUM, int: `(${u} as i32)` }; }
        }
        const order = new Map<number, string>([[K.LessThanToken, '<'], [K.LessThanEqualsToken, '<='], [K.GreaterThanToken, '>'], [K.GreaterThanEqualsToken, '>=']]).get(op);
        if (order && a.rt.k === 'num' && b.rt.k === 'num') return { code: `(${a.code} ${order} ${b.code})`, rt: BOOL };
        // strings are ordered by their UTF-16 units
        if (order && a.rt.k === 'str' && b.rt.k === 'str') return { code: `${a.code}.encode_utf16().${({ '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge' } as any)[order]}(${b.code}.encode_utf16())`, rt: BOOL };
        if (op === K.PlusToken && (a.rt.k === 'str' || b.rt.k === 'str')) return { code: `format!("{}{}", ${this.textOf(a, n)}, ${this.textOf(b, n)})`, rt: STR };
        return this.no(n, `operator on ${this.p(a.rt)} and ${this.p(b.rt)}`);
    }
    private textOf(e: Ex, n: Node): string {
        if (e.raw) return `match ${e.raw.code} { Some(v) => ${this.textOf({ code: 'v', rt: e.rt }, n)}.to_string(), None => "undefined".to_string() }`;
        if (e.rt.k === 'str' || e.rt.k === 'bool') return e.code;
        // ryu-js writes a number the way ECMAScript says to
        if (e.rt.k === 'num') return /^\d+\.0$/.test(e.code) ? `"${parseInt(e.code, 10)}"` : `ryu_js::Buffer::new().format(${e.code})`;
        return this.no(n, `${this.p(e.rt)} as text`);
    }
    /** Whether a number is certainly a whole one: built from whole numbers by operators that keep it so. */
    private whole(n: Node): boolean {
        if (n.kind === K.ParenthesizedExpression || n.kind === K.AsExpression) return this.whole(n.expression);
        if (n.kind === K.NumericLiteral) return Number.isSafeInteger(Number(n.text));
        if (n.kind === K.PropertyAccessExpression) return n.name.text === 'length';
        if (n.kind === K.BinaryExpression) {
            const op = n.operatorToken.kind;
            return [K.AmpersandToken, K.BarToken, K.CaretToken, K.LessThanLessThanToken, K.GreaterThanGreaterThanToken, K.GreaterThanGreaterThanGreaterThanToken].includes(op)
                || [K.PlusToken, K.MinusToken, K.AsteriskToken].includes(op) && this.whole(n.left) && this.whole(n.right);
        }
        if (n.kind !== K.Identifier) return false;
        const sym = this.ck.getSymbolAtLocation(n), d = sym?.valueDeclaration?.resolve();
        if (d?.kind !== K.VariableDeclaration || !d.initializer || !this.whole(d.initializer)) return false;
        let scope = d; while (scope.parent && scope.kind !== K.SourceFile && !this.isFn(scope) && scope.kind !== K.FunctionDeclaration && scope.kind !== K.MethodDeclaration) scope = scope.parent;
        let ok = true;
        const visit = (x: Node) => {
            if (x.kind === K.BinaryExpression && x.operatorToken.kind >= K.FirstAssignment && x.operatorToken.kind <= K.LastAssignment && x.left.kind === K.Identifier && this.ck.getSymbolAtLocation(x.left)?.id === sym.id) ok = false;
            x.forEachChild(visit);
        };
        visit(scope);
        return ok;
    }
    private braces(s: string): string { return s.replace(/[{}]/g, c => c + c); }

    private identifier(n: Node, want: RT): Ex {
        if (n.text === 'undefined') return { code: '()', rt: UNIT };
        if (n.text === 'Infinity') return { code: 'f64::INFINITY', rt: NUM };
        if (n.text === 'NaN') return { code: 'f64::NAN', rt: NUM };
        const l = this.local(n);
        if (l) {
            const e: Ex = l.cell ? { code: `${l.name}.borrow().clone()`, rt: l.rt } : { code: l.name, rt: l.rt, place: true };
            return this.narrow(e, this.ck.getTypeAtLocation(n), n);
        }
        const it = this.global(n);
        if (it?.kind === 'value') return this.isVariable(it) ? this.narrow({ code: `${this.load(it)}.borrow().clone()`, rt: this.valueRt(it) }, this.ck.getTypeAtLocation(n), n) : { code: this.load(it), rt: this.valueRt(it) };
        if (it?.kind === 'function') return this.functionValue(it, n, want);
        if (this.absent.has(n.text) && !it) return { code: '()', rt: UNIT };
        return this.no(n, 'name');
    }

    private global(n: Node): Item | undefined {
        let s = this.ck.getSymbolAtLocation(n);
        if (s && (s.flags & SF.Alias)) s = this.ck.getAliasedSymbol(s);
        const key = this.keyOf(s);
        return key ? this.items.get(key) : undefined;
    }
    private valueRt(it: Item): RT {
        const had = this.valueTypes.get(it.key), d = it.node;
        if (had) return had;
        const value = d.kind === K.VariableDeclaration ? d.initializer : d.kind === K.ExportAssignment ? d.expression : d.expression.right;
        // an object literal is what it was built as, which may hold less than its type allows
        const rt = d.type || !value || value.kind !== K.ObjectLiteralExpression ? this.within(it.rel, () => this.rt(this.ck.getTypeAtLocation(d.kind === K.VariableDeclaration ? d : value), d)) : this.within(it.rel, () => this.ex(value).rt);
        this.valueTypes.set(it.key, rt);
        return rt;
    }
    private isVariable(it: Item): boolean { return it.node.kind === K.VariableDeclaration && !(it.node.parent.flags & 2); }
    /** A module's value. Code at the top of its file runs first, once, as it does when JavaScript loads the module. */
    private load(it: Item): string {
        const v = `${this.item(it.name.replace('.', '_'), it.module)}.with(|v| v.clone())`;
        return this.runs(it.rel) && this.fn.length && !this.loading ? `{ ${it.module === this.file.module ? '' : `crate::${it.module}::`}module_code(); ${v} }` : v;
    }
    private loading = false;

    /** A declared function used as a value: wrapped so its type parameters and arguments match what is wanted. */
    private functionValue(it: Item, n: Node, want: RT): Ex {
        const sig = this.signature(it.node, n), m = new Map<number, RT>();
        const w = want.k === 'fn' ? want : undefined;
        if (w) { sig.params.forEach((p, i) => w.params[i] && this.unify(p, w.params[i], m)); this.unify(sig.ret, w.ret, m); }
        const seen = this.ck.getTypeAtLocation(n), got = seen.getCallSignatures().some((s: any) => s.getTypeParameters().length) ? HOLE : this.rt(seen, n);
        if (got.k === 'fn') sig.params.forEach((p, i) => got.params[i] && this.unify(p, got.params[i], m));
        for (const p of sig.tps) if (!m.has(p.id)) this.no(n, `type parameter ${p.name} of ${it.name}`);
        const ps = sig.params.map(p => this.subst(p, m)), ret = this.subst(sig.ret, m);
        const t: RT = { k: 'fn', params: ps, ret, rest: sig.rest };
        const args = ps.map((x, i) => `a${i}: ${this.p(x)}`).join(', ');
        return { code: `(Rc::new(|${args}| ${this.item(it.name, it.module)}${this.turbofish(sig.tps.map(p => m.get(p.id)!))}(${ps.map((_x, i) => `a${i}`).join(', ')})) as ${this.p(t)})`, rt: t };
    }

    private property(n: Node): Ex {
        const name: string = n.name.text;
        const f = this.fn.at(-1);
        if (n.expression.kind === K.ThisKeyword && f?.ctor) {
            const fl = f.ctor.fields.find(x => x.name === name);
            if (fl) return this.narrow({ code: `this_${name}`, rt: fl.rt, place: true }, this.ck.getTypeAtLocation(n), n);
        }
        const path = n.getText(this.file.sf);
        if (/^process\.env\.\w+$/.test(path) && this.inLib(this.ck.getSymbolAtLocation(n.expression.expression))) return { code: `std::env::var(${str(name)}).ok()`, rt: { k: 'opt', t: STR } };
        if (n.expression.kind === K.Identifier && !this.local(n.expression)) {
            const it = this.global(n.expression), x = it && this.items.get(`${it.rel}#${it.name}.${name}`);
            if (x) return { code: this.load(x), rt: this.valueRt(x) };
            if (it?.kind === 'enum') {
                const m = it.node.members.find((y: Node) => y.name.text === name);
                if (m?.initializer?.kind === K.StringLiteral) return { code: `${this.item(it.name, it.module)}::${ident(name)}.to_string()`, rt: STR };
                return this.no(n, 'enum member');
            }
        }
        const o = this.ex(n.expression), t = this.ck.getTypeAtLocation(n);
        if (o.rt.k === 'opt' && inChain(n)) {
            const r = this.val(this.member({ code: 'v', rt: o.rt.t, place: true }, name, n));
            return { code: `match ${this.owned(o)} { Some(v) => ${r.rt.k === 'opt' ? r.code : `Some(${r.code})`}, None => None }`, rt: r.rt.k === 'opt' ? r.rt : { k: 'opt', t: r.rt } };
        }
        return this.narrow(this.member(o, name, n), t, n);
    }

    private member(o: Ex, name: string, n: Node): Ex {
        const read = this.field(o, name, n);
        if (read) return read;
        if (name === 'length' && (o.rt.k === 'arr' || o.rt.k === 'typed')) return { code: `(${o.code}.borrow().len() as f64)`, rt: NUM };
        if (name === 'length' && o.rt.k === 'str') return { code: `(${o.code}.encode_utf16().count() as f64)`, rt: NUM };
        return this.no(n, `property of ${this.p(o.rt)}`);
    }

    private field(o: Ex, name: string, at: Node): Ex | undefined {
        if (o.rt.k === 'class') {
            const info = this.classes.get(o.rt.key)!, fl = info.fields.find(x => x.name === name);
            if (!fl) return undefined;
            const rt = this.subst(fl.rt, new Map(info.tps.map((p, i) => [p.id, (o.rt as any).args[i]])));
            return fl.mutable ? { code: `${o.code}.${ident(name)}.borrow().clone()`, rt } : { code: `${o.code}.${ident(name)}`, rt, place: true };
        }
        if (o.rt.k === 'enum' || o.rt.k === 'either') {
            const arms = this.variants(o.rt).map(v => ({ v, f: this.field({ code: 'v', rt: v.rt, place: true }, name, at) }));
            if (arms.some(a => !a.f)) return undefined;
            const rt = arms[0].f!.rt;
            return { code: `match ${this.owned(o)} { ${arms.map(a => `${a.v.code}(v) => ${this.to(this.val(a.f!), rt, at)}`).join(', ')} }`, rt };
        }
        return undefined;
    }

    private element(n: Node): Ex {
        const o = this.ex(n.expression);
        if (n.questionDotToken || o.rt.k !== 'arr' && o.rt.k !== 'typed') return this.no(n, `index into ${this.p(o.rt)}`);
        const i = this.number(n.argumentExpression);
        return this.narrow(this.at_(o.code, i.code, o.rt, this.at(n)), this.ck.getTypeAtLocation(n), n);
    }

    private objectLiteral(n: Node, want: RT): Ex {
        const spread = n.properties.filter((p: Node) => p.kind === K.SpreadAssignment), own: Node[] = n.properties.filter((p: Node) => p.kind !== K.SpreadAssignment);
        const names: string[] = own.map((p: Node) => p.kind === K.PropertyAssignment || p.kind === K.ShorthandPropertyAssignment ? this.memberName(p) : this.no(p, 'object literal member'));
        const value = (p: Node): Node => p.kind === K.ShorthandPropertyAssignment ? p.name : p.initializer;
        const optional = (t: RT & { k: 'class' }, fl: Field): boolean => { const c = this.classes.get(t.key)!; return fl.rt.k === 'opt' || c.kind === 'shape' && t.args[c.fields.indexOf(fl)].k === 'opt'; };
        const fit = (t: RT): t is RT & { k: 'class' } => {
            const c = t.k === 'class' ? this.classes.get(t.key)! : undefined;
            return !!c && t.k === 'class' && c.kind !== 'class' && names.every(x => c.fields.some(fl => fl.name === x)) && (spread.length > 0 || c.fields.every(fl => names.includes(fl.name) || optional(t, fl)));
        };
        let t = want.k === 'opt' ? want.t : want;
        const types = (): RT[] => own.map((p: Node) => {
            const v = value(p), l = v.kind === K.Identifier && this.local(v);
            if (l) return this.narrow({ code: '', rt: l.rt }, this.ck.getTypeAtLocation(v), p).rt;
            return v.kind === K.Identifier && this.absent.has(v.text) ? UNIT : this.rt(this.ck.getTypeAtLocation(v), p);
        });
        if (t.k === 'either') {
            const built = this.shape(names, types(), n), vs = this.variants(t).map(v => v.rt);
            t = vs.find(v => this.same(v, built)) ?? vs.find(fit) ?? t;
        }
        if (!fit(t)) t = spread.length ? this.rt(this.ck.getTypeAtLocation(n), n) : this.shape(names, types(), n);
        if (t.k !== 'class') return this.no(n, 'object literal');
        const info = this.classes.get(t.key)!, m = new Map(info.tps.map((p, i) => [p.id, (t as any).args[i]]));
        // spread objects are read first to last, and a later property wins over an earlier one
        const from = spread.map((p: Node) => {
            const e = this.val(this.ex(p.expression)), c = this.name('s'), o = e.rt.k === 'opt' ? e.rt.t : e.rt;
            if (o.k !== 'class' || this.classes.get(o.key)!.kind === 'class' || own.some(x => x.pos < p.pos)) return this.no(p, 'spread');
            return { c, e, o, opt: e.rt.k === 'opt' };
        });
        const fs = info.fields.map(fl => {
            const rt = this.subst(fl.rt, m), p = own[names.indexOf(fl.name)];
            let code = p ? this.want(value(p), rt) : optional(t as any, fl) ? 'None' : '';
            if (!p) for (const x of from) {
                const f = this.field({ code: x.opt ? 'v' : x.c, rt: x.o, place: true }, fl.name, n);
                if (!f) continue;
                const v = this.val(f);
                if (x.opt) { if (f.rt.k !== 'opt' || !code) return this.no(n, 'spread of something that may be missing'); code = `${x.c}.as_ref().and_then(|v| ${v.code}).or_else(|| ${code})`; }
                else code = f.rt.k === 'opt' && code && code !== 'None' ? `${v.code}.or_else(|| ${code})` : this.to(v, rt, n);
            }
            if (!code) return this.no(n, `object literal without ${fl.name}`);
            return `${ident(fl.name)}: ${fl.mutable ? `Rc::new(RefCell::new(${code}))` : code}`;
        });
        const made = `${this.item(info.name, info.module)} { ${fs.join(', ')} }`;
        return { code: from.length ? `{ ${from.map((x: any) => `let ${x.c} = ${x.e.code};`).join(' ')} ${made} }` : made, rt: t };
    }

    private text(n: Node): string {
        const e = this.val(this.ex(n)), t = this.ck.getTypeAtLocation(n), parts: Type[] = t.isUnionType() ? t.getTypes() : [t];
        // a missing value is written as the word for it, and here only `undefined` can be missing
        if ((e.rt.k === 'opt' || e.rt.k === 'unit') && !parts.some(p => p.flags & TF.Null)) {
            if (e.rt.k === 'unit') return '"undefined"';
            return `match ${e.code} { Some(v) => ${this.textOf({ code: 'v', rt: e.rt.t }, n)}.to_string(), None => "undefined".to_string() }`;
        }
        return this.textOf(e, n);
    }

    /** JavaScript truth of an expression. */
    private cond(n: Node): string {
        if (n.kind === K.ParenthesizedExpression) { const c = this.cond(n.expression); return c === 'true' || c === 'false' ? c : `(${c})`; }
        if (n.kind === K.BinaryExpression && (n.operatorToken.kind === K.AmpersandAmpersandToken || n.operatorToken.kind === K.BarBarToken)) {
            const or = n.operatorToken.kind === K.BarBarToken, l = this.cond(n.left);
            // a side the types already decide is not translated further: the other side may not even type-check
            if (l === String(or)) return l;
            const r = this.cond(n.right);
            return l === String(!or) ? r : r === String(!or) ? l : `(${l} ${or ? '||' : '&&'} ${r})`;
        }
        if (n.kind === K.PrefixUnaryExpression && n.operator === K.ExclamationToken) { const c = this.cond(n.operand); return c === 'true' ? 'false' : c === 'false' ? 'true' : `!(${c})`; }
        return this.truthy(this.raw(this.ex(n)), n);
    }
    private truthy(e: Ex, n: Node): string {
        switch (e.rt.k) {
        case 'bool': return e.code;
        case 'num': return `Some::<f64>(${e.code.startsWith('v') && e.code.length === 1 ? '*v' : e.code}).is_some_and(|n| n != 0.0 && !n.is_nan())`;
        case 'str': return `!${e.code}.is_empty()`;
        case 'unit': return 'false';
        case 'fn': case 'arr': case 'class': case 'enum': case 'promise': case 'typed': case 'regex': return 'true';
        case 'opt': return ['fn', 'arr', 'class', 'enum', 'promise', 'typed', 'regex'].includes(e.rt.t.k) ? `${e.code}.is_some()` : `${e.code}.as_ref().is_some_and(|v| ${this.truthy({ code: 'v', rt: e.rt.t }, n)})`;
        }
        if (e.rt.k === 'either') return `match &${e.code} { ${this.variants(e.rt).map(v => `${v.code}(v) => ${this.truthy({ code: 'v', rt: v.rt }, n)}`).join(', ')} }`;
        return this.no(n, `truth of ${this.p(e.rt)}`);
    }

    private binary(n: Node, want: RT): Ex {
        const op = n.operatorToken.kind, [l, r] = [n.left, n.right];
        if (op >= K.FirstAssignment && op <= K.LastAssignment) return this.assignment(n, true);
        if (op === K.AmpersandAmpersandToken || op === K.BarBarToken) return this.either(n, want);
        if (op === K.QuestionQuestionToken) {
            const a = this.raw(this.val(this.ex(l)));
            if (a.rt.k === 'unit') return this.ex(r, want);
            if (a.rt.k !== 'opt') return a;
            const b = this.val(this.ex(r, a.rt.t));
            if (b.rt.k === 'opt') return { code: `match ${a.code} { Some(v) => Some(v), None => ${this.to(b, a.rt, n)} }`, rt: a.rt };
            return { code: `match ${a.code} { Some(v) => v, None => ${this.to(b, a.rt.t, n)} }`, rt: a.rt.t };
        }
        if (op === K.CommaToken) { const a = this.ex(l), b = this.val(this.ex(r, want)); return { code: `{ let _ = ${a.code}; ${b.code} }`, rt: b.rt }; }
        if (op === K.InstanceOfKeyword) return { code: this.instanceOf(n), rt: BOOL };
        if ([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken].includes(op)) {
            const not = op === K.ExclamationEqualsEqualsToken || op === K.ExclamationEqualsToken, strict = op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken;
            return { code: this.equal(l, r, not ? '!=' : '==', strict, n), rt: BOOL };
        }
        return this.arith(op, this.val(this.ex(l)), this.val(this.ex(r)), n);
    }
    /** `a || b` and `a && b` give one of the two values, not a boolean. */
    private either(n: Node, want: RT): Ex {
        const or = n.operatorToken.kind === K.BarBarToken, a = this.raw(this.val(this.ex(n.left)));
        const c = this.truthy(a, n.left);
        if (c === 'true' || c === 'false') return (c === 'true') === or ? a : this.ex(n.right, want);
        if (a.rt.k === 'bool' && this.rt(this.ck.getTypeAtLocation(n), n).k === 'bool') return { code: this.cond(n), rt: BOOL };
        const v = this.name('v'), test = this.truthy({ code: v, rt: a.rt }, n.left), full = a.rt.k === 'opt' ? a.rt.t : a.rt;
        if (or) {
            const b = this.val(this.ex(n.right, full)), rt: RT = b.rt.k === 'unit' ? { k: 'opt', t: full } : b.rt.k === 'opt' ? b.rt : full;
            return { code: `{ let ${v} = ${a.code}; if ${test} { ${this.to({ code: a.rt.k === 'opt' ? `${v}.unwrap()` : v, rt: full }, rt, n)} } else { ${this.to(b, rt, n)} } }`, rt };
        }
        const b = this.val(this.ex(n.right, want));
        if (a.rt.k !== 'opt' || !['fn', 'arr', 'class', 'enum', 'promise', 'typed', 'regex'].includes(a.rt.t.k)) return this.no(n, 'value of &&');
        const rt: RT = b.rt.k === 'opt' ? b.rt : { k: 'opt', t: b.rt };
        return { code: `if ${this.truthy(a, n.left)} { ${this.to(b, rt, n)} } else { None }`, rt };
    }
    /** What `typeof` says about a value, as a test against one word. */
    private isTypeof(e: Ex, word: string, n: Node): string {
        const is: Record<string, string> = { str: 'string', num: 'number', bool: 'boolean', fn: 'function', unit: 'undefined', param: '' }, { rt } = e;
        if (rt.k === 'any') {
            const t = ({ string: 'String', number: 'f64', boolean: 'bool', undefined: '()' } as any)[word];
            return t ? `${e.code}.is::<${t}>()` : this.no(n, 'typeof on something unknown');
        }
        if (rt.k === 'param') return this.no(n, 'typeof');
        if (rt.k === 'opt') {
            if (word === 'undefined') return `${e.code}.is_none()`;
            const c = this.isTypeof({ code: 'v', rt: rt.t }, word, n);
            return c === 'false' ? c : c === 'true' ? `${e.code}.is_some()` : `${e.code}.as_ref().is_some_and(|v| ${c})`;
        }
        if (rt.k === 'either') {
            const cs = this.variants(rt).map(v => ({ v, c: this.isTypeof({ code: 'v', rt: v.rt }, word, n) }));
            if (cs.every(x => x.c === cs[0].c) && /^(true|false)$/.test(cs[0].c)) return cs[0].c;
            return `match &${e.code} { ${cs.map(x => `${x.v.code}(v) => ${x.c}`).join(', ')} }`;
        }
        return String((is[rt.k] ?? 'object') === word);
    }

    private equal(l: Node, r: Node, op: string, strict: boolean, n: Node): string {
        if (l.kind === K.TypeOfExpression && r.kind === K.StringLiteral) {
            const s = l.expression.kind === K.Identifier && this.ck.getSymbolAtLocation(l.expression);
            // the translated program plays the part of Node, where `process` is an object
            if (l.expression.text === 'process' && this.inLib(s)) return String((r.text === 'object') === (op === '=='));
            const c = this.isTypeof(this.ex(l.expression), r.text, n);
            return op === '==' ? c : c === 'true' ? 'false' : c === 'false' ? 'true' : `!(${c})`;
        }
        const a = this.raw(this.ex(l)), b = this.raw(this.ex(r));
        for (const [x, y] of [[a, b], [b, a]]) if (y.rt.k === 'unit' && x.rt.k === 'opt') return `${x.code}.is_${op === '==' ? 'none' : 'some'}()`;
        const plain = (t: RT): boolean => ['str', 'num', 'bool'].includes(t.k) || t.k === 'opt' && plain(t.t);
        const base = (t: RT): RT => t.k === 'opt' ? t.t : t;
        if (plain(a.rt) && plain(b.rt) && this.same(base(a.rt), base(b.rt))) {
            const t = a.rt.k === 'opt' ? a.rt : b.rt;
            return `(${this.to(this.val(a), t, n)} ${op} ${this.to(this.val(b), t, n)})`;
        }
        void strict;
        return this.no(n, `comparison of ${this.p(a.rt)} and ${this.p(b.rt)}`);
    }

    /** When every element of a list is a `C`, `list[0] instanceof C` is false only for an empty list. */
    private emptyIfNot(c: Node): Local | undefined {
        if (c.kind !== K.BinaryExpression || c.operatorToken.kind !== K.InstanceOfKeyword || c.left.kind !== K.ElementAccessExpression || c.left.argumentExpression.text !== '0') return undefined;
        return c.left.expression.kind === K.Identifier ? this.local(c.left.expression) : undefined;
    }
    private instanceOf(n: Node): string {
        const it = n.right.kind === K.Identifier && this.global(n.right);
        if (!it || it.kind !== 'class') return this.no(n, 'instanceof');
        const key = this.keyOf(this.ck.getTypeAtLocation(it.node.name)?.getSymbol?.() ?? this.ck.getSymbolAtLocation(it.node.name))!;
        if (n.left.kind === K.ElementAccessExpression) {
            const list = this.ex(n.left.expression), i = n.left.argumentExpression;
            if (list.rt.k !== 'arr' || i.kind !== K.NumericLiteral) return this.no(n, 'instanceof on an element');
            const t = this.heads(list.rt.t);
            if (!t.includes(key)) return 'false';
            return list.rt.t.k === 'class' ? `${list.code}.borrow().get(${i.text}).is_some()` : this.no(n, 'instanceof on an element');
        }
        const o = this.ex(n.left);
        if (o.rt.k === 'enum' || o.rt.k === 'either') {
            const hits = this.variants(o.rt).filter(v => this.heads(v.rt).includes(key));
            if (!hits.length) return 'false';
            if (hits.length > 1 || (hits[0].rt as any).key !== key) return this.no(n, 'instanceof');
            return `matches!(${o.code}, ${hits[0].code}(_))`;
        }
        if (o.rt.k === 'class') return String(o.rt.key === key);
        return this.no(n, `instanceof on ${this.p(o.rt)}`);
    }


    // ---- functions and calls --------------------------------------------------------------------------------------

    private signature(d: Node, at: Node, withReturn = true): { tps: TypeParam[], params: RT[], ret: RT, rest: boolean } {
        const f = d.kind === K.VariableDeclaration ? d.initializer : d;
        const sig = this.ck.getSignatureFromDeclaration(f);
        return { tps: this.typeParams(f), params: this.paramTypes(f), ret: withReturn ? this.rt(sig.getReturnType(), at) : HOLE, rest: f.parameters.some((p: Node) => p.dotDotDotToken) };
    }
    private paramTypes(f: Node): RT[] {
        return f.parameters.map((p: Node) => {
            const r = this.rt(this.ck.getTypeAtLocation(p), p);
            return (p.questionToken || p.initializer) && r.k !== 'opt' && r.k !== 'unit' ? { k: 'opt', t: r } as RT : r;
        });
    }
    /** One overload: its own parameters, and the type the shared body returns for them. */
    private overload(it: Item, i: number, at: Node): { tps: TypeParam[], params: RT[], ret: RT, rest: boolean } {
        const key = `${it.key}/${i}`, o = this.overloads.get(it.key)![i];
        return this.within(it.rel, () => {
            const sig = this.signature(o, at, false);
            if (!this.overloadTypes.has(key)) {
                this.overloadTypes.set(key, HOLE);
                const seen: RT[] = [];
                this.fn.push({ ret: HOLE, isAsync: false, thisName: 'self', returns: seen });
                try { this.params(it.node, sig.params); this.body(it.node); } catch (e) { this.overloadTypes.delete(key); throw e; } finally { this.fn.pop(); }
                const kinds = seen.filter((r, j) => seen.findIndex(x => this.same(x, r)) === j);
                this.overloadTypes.set(key, kinds.length ? this.eitherOf(kinds) : UNIT);
            }
            return { ...sig, ret: this.overloadTypes.get(key)! };
        });
    }

    /** Work out the type parameters of a call, then print its arguments against the parameter types they give. */
    private args(sig: { tps: TypeParam[], params: RT[], ret: RT, rest: boolean }, n: Node, want: RT, m: Map<number, RT>): { args: string[], targs: RT[], ret: RT } {
        const given: Node[] = n.arguments ?? [], ids = new Set(sig.tps.map(p => p.id));
        for (const p of sig.tps) { const a = n.typeArguments?.[p.index!]; if (a) m.set(p.id, this.rt(this.ck.getTypeFromTypeNode(a), a)); }
        if (want.k !== 'any') this.unify(sig.ret, want, m);
        const open = (p: RT): boolean => { const x = p as any; return p.k === 'param' ? ids.has(p.id) && (!m.has(p.id) || this.hasHole(m.get(p.id)!)) : !!(x.t && open(x.t) || x.args?.some(open) || x.params?.some(open) || x.ret && open(x.ret) || p.k === 'either' && (open(x.a) || open(x.b))); };
        sig.params.forEach((p, i) => {
            if (given[i] && given[i].kind !== K.SpreadElement && !this.isFn(given[i]) && open(p)) this.unify(p, this.val(this.ex(given[i], this.holes(this.subst(p, m), ids))).rt, m);
        });
        if (sig.tps.some(p => !m.has(p.id) || this.hasHole(m.get(p.id)!))) {
            const got = this.ck.getTypeArgumentsForResolvedSignature(this.ck.getResolvedSignature(n)) ?? [];
            for (const p of sig.tps) if ((!m.has(p.id) || this.hasHole(m.get(p.id)!)) && got[p.index!]) m.set(p.id, this.rt(got[p.index!], n));
        }
        for (const p of sig.tps) if (!m.has(p.id)) this.no(n, `type parameter ${p.name}`);
        const ps = sig.params.map(p => this.subst(p, m));
        const args = ps.map((p, i) => {
            if (sig.rest && i === ps.length - 1) {
                const more = given.slice(i);
                if (more.length === 1 && more[0].kind === K.SpreadElement) { const s = this.val(this.ex(more[0].expression, p)); return this.to({ code: `Rc::new(RefCell::new(${s.code}.borrow().clone()))`, rt: s.rt }, p, n); }
                if (more.some(x => x.kind === K.SpreadElement) || p.k !== 'arr') this.no(n, 'spread argument');
                return `Rc::new(RefCell::new(vec![${more.map(x => this.want(x, p.t)).join(', ')}]))`;
            }
            if (!given[i]) return p.k === 'opt' ? 'None' : p.k === 'unit' ? '()' : this.no(n, 'missing argument');
            return this.want(given[i], p);
        });
        if (!sig.rest && given.length > ps.length) this.no(n, 'extra argument');
        return { args, targs: sig.tps.map(p => m.get(p.id)!), ret: this.subst(sig.ret, m) };
    }

    private call(n: Node, want: RT): Ex {
        const c = n.expression.kind === K.ParenthesizedExpression ? n.expression.expression : n.expression;
        if (n.questionDotToken) {
            const f = this.ex(c);
            if (f.rt.k !== 'opt' || f.rt.t.k !== 'fn') return this.no(n, 'optional call');
            const r = this.args({ tps: [], params: f.rt.t.params, ret: f.rt.t.ret, rest: f.rt.t.rest }, n, want, new Map()), g = this.name('f');
            return { code: `match ${this.owned(f)} { Some(${g}) => Some(${g}(${r.args.join(', ')})?), None => None }`, rt: { k: 'opt', t: r.ret } };
        }
        if (c.kind === K.Identifier && !this.local(c)) {
            const it = this.global(c);
            if (it?.kind === 'function') {
                const os = this.overloads.get(it.key);
                if (os) {
                    const d = this.ck.getResolvedSignature(n).declaration?.resolve(), i = os.findIndex(o => o.pos === d?.pos);
                    if (i < 0) return this.no(n, 'call of an overloaded function');
                    const r = this.args(this.overload(it, i, n), n, want, new Map());
                    const e = { code: `${this.item(overloadName(it.name, i), it.module)}${this.turbofish(r.targs)}(${r.args.join(', ')})?`, rt: r.ret };
                    // a body that returns `any` was never checked against the overload, so what the body returns is the truth
                    return it.node.type?.kind === K.AnyKeyword ? e : this.narrow(e, this.ck.getTypeAtLocation(n), n);
                }
                const r = this.args(this.signature(it.node, n), n, want, new Map());
                return { code: `${this.item(it.name, it.module)}${this.turbofish(r.targs)}(${r.args.join(', ')})?`, rt: r.ret };
            }
        }
        if (c.kind === K.Identifier && !this.local(c) && !this.global(c)) { const r = this.libCall(n, c.text); if (r) return r; }
        if (c.kind === K.PropertyAccessExpression) return this.methodCall(n, c, want);
        const f = this.ex(c);
        if (f.rt.k === 'fn') {
            const r = this.args({ tps: [], params: f.rt.params, ret: f.rt.ret, rest: f.rt.rest }, n, want, new Map());
            return { code: `(${f.code})(${r.args.join(', ')})?`, rt: r.ret };
        }
        return this.no(n, 'call');
    }

    private methodNode(info: ClassInfo, name: string, isStatic: boolean): Node | undefined {
        return info.node?.members.find((m: Node) => m.kind === K.MethodDeclaration && m.body && m.name.text === name && isStatic === (m.modifiers ?? []).some((x: Node) => x.kind === K.StaticKeyword));
    }

    private methodCall(n: Node, c: Node, want: RT): Ex {
        const name: string = c.name.text, o = c.expression;
        if (c.questionDotToken) this.no(n, 'optional call');
        if (o.kind === K.Identifier && !this.local(o)) {
            const it = this.global(o);
            if (it && (it.kind === 'class' || it.kind === 'namespace' || it.kind === 'alias')) {
                const { key } = it;
                const info = it.kind === 'class' ? this.classInfo(key, n) : undefined, d = info && this.methodNode(info, name, true);
                if (!info || !d) return this.no(n, 'static call');
                const r = this.args(this.signature(d, n), n, want, new Map());
                return { code: `${this.item(it.name, it.module)}${info.tps.length ? `::<${info.tps.map(() => '()').join(', ')}>` : ''}::${ident(name)}${this.turbofish(r.targs)}(${r.args.join(', ')})?`, rt: r.ret };
            }
            const lib = !it && this.libStatic(n, o.text, name, want);
            if (lib) return lib;
        }
        // a method whose result carries the receiver's own type parameters tells the receiver what it should be
        const probe = this.ex(o);
        if (probe.rt.k === 'class' || probe.rt.k === 'enum') {
            const hit = this.method(probe.rt, name, n);
            if (!hit) { const f = this.field(probe, name, n); if (f?.rt.k === 'fn') { const r = this.args({ tps: [], params: f.rt.params, ret: f.rt.ret, rest: f.rt.rest }, n, want, new Map()); return { code: `(${f.code})(${r.args.join(', ')})?`, rt: r.ret }; } return this.no(n, `method of ${this.p(probe.rt)}`); }
            const m = new Map<number, RT>();
            let recv = probe;
            if (o.kind === K.CallExpression || o.kind === K.NewExpression) {
                this.unify(hit.sig.ret, want, m);
                const ids = new Set([...hit.tps, ...hit.sig.tps].map(p => p.id));
                const hoped = this.holes(this.subst({ ...probe.rt, args: hit.tps.map(p => ({ k: 'param', ...p })) } as RT, new Map([...m].filter(([k, v]) => hit.tps.some(p => p.id === k) && v.k !== 'any'))), ids);
                recv = this.ex(o, hoped);
                m.clear();
            }
            hit.tps.forEach((p, i) => m.set(p.id, (recv.rt as any).args[i]));
            const r = this.args(hit.sig, n, want, m);
            return { code: `${recv.code}.${ident(name)}${this.turbofish(r.targs)}(${r.args.join(', ')})?`, rt: r.ret };
        }
        const lib = this.libMethod(n, probe, name, want);
        return lib ?? this.no(n, `method of ${this.p(probe.rt)}`);
    }

    /** A method of a class, or one every member of a named union has with the same types. */
    private method(t: RT, name: string, at: Node): { tps: TypeParam[], sig: { tps: TypeParam[], params: RT[], ret: RT, rest: boolean }, node: Node } | undefined {
        if (t.k === 'class') {
            const info = this.classes.get(t.key)!, node = this.methodNode(info, name, false);
            return node && { tps: info.tps, sig: this.signature(node, at), node };
        }
        if (t.k !== 'enum') return undefined;
        const info = this.enums.get(t.key)!;
        const each = info.members.map(v => {
            const c = this.classes.get((v.rt as any).key)!, node = this.methodNode(c, name, false);
            if (!node) return undefined;
            const m = new Map<number, RT>(c.tps.map((p, i) => [p.id, (v.rt as any).args[i]])), s = this.signature(node, at);
            return { node, s, m };
        });
        const first = each[0];
        if (!first || each.some(e => !e)) return undefined;
        const sig = { tps: first.s.tps, params: first.s.params.map(p => this.subst(p, first.m)), ret: this.subst(first.s.ret, first.m), rest: first.s.rest };
        for (const e of each.slice(1)) {
            const m = new Map(e!.m); e!.s.tps.forEach((p, i) => sig.tps[i] && m.set(p.id, { k: 'param', ...sig.tps[i] }));
            const ok = e!.s.tps.length === sig.tps.length && e!.s.params.length === sig.params.length && this.same(this.subst(e!.s.ret, m), sig.ret) && e!.s.params.every((p, i) => this.same(this.subst(p, m), sig.params[i]));
            if (!ok) return undefined;
        }
        return { tps: info.tps, sig, node: first.node };
    }

    private construct(n: Node, want: RT): Ex {
        const it = n.expression.kind === K.Identifier && this.global(n.expression);
        if (!it && n.expression.kind === K.Identifier) { const r = this.libNew(n, n.expression.text, want); if (r) return r; }
        if (!it || it.kind !== 'class') return this.no(n, 'new');
        const { key } = it, info = this.classInfo(key, n);
        const ctor = info.node.members.find((m: Node) => m.kind === K.Constructor && m.body);
        const ret: RT = { k: 'class', key, args: info.tps.map(p => ({ k: 'param', ...p })) };
        const params = ctor ? this.paramTypes(ctor) : [];
        const r = this.args({ tps: info.tps, params, ret, rest: false }, n, want, new Map());
        return { code: `${this.item(info.name, info.module)}${this.turbofish(r.targs)}::new(${r.args.join(', ')})?`, rt: r.ret };
    }

    /** Names from outside a function that it uses, which its closure has to own. */
    private captures(f: Node): Local[] {
        const out = new Map<string, Local>();
        const visit = (n: Node) => {
            if (n.kind === K.Identifier && !(n.parent?.kind === K.PropertyAccessExpression && n.parent.name === n)) { const l = this.local(n); if (l) out.set(l.name, l); }
            n.forEachChild(visit);
        };
        visit(f.body); for (const p of f.parameters) if (p.initializer) visit(p.initializer);
        return [...out.values()];
    }
    private usesThis(n: Node): boolean {
        if (n.kind === K.ThisKeyword) return true;
        if (n.kind === K.FunctionExpression || n.kind === K.FunctionDeclaration || n.kind === K.ClassExpression) return false;
        let hit = false; n.forEachChild((c: Node) => { if (!hit) hit = this.usesThis(c); }); return hit;
    }

    private closure(n: Node, want: RT): Ex {
        if (n.typeParameters?.length) this.no(n, 'generic closure');
        const w = want.k === 'fn' ? want : want.k === 'opt' && want.t.k === 'fn' ? want.t : undefined;
        const got = this.rt(this.ck.getTypeAtLocation(n), n);
        if (got.k !== 'fn') this.no(n, 'closure type');
        const isAsync = (n.modifiers ?? []).some((m: Node) => m.kind === K.AsyncKeyword);
        const params = got.params.map((p, i) => !n.parameters[i]?.type && w?.params[i] && this.settled(w.params[i]) ? w.params[i] : p);
        let ret = !n.type && w && this.settled(w.ret) ? w.ret : got.ret;
        // an async function always gives a promise, whatever else the caller would accept
        if (isAsync && ret.k === 'either') ret = this.variants(ret).map(v => v.rt).find(v => v.k === 'promise') ?? got.ret;
        const t: RT = { k: 'fn', params, ret, rest: got.rest };
        const caps = this.captures(n), outer = this.fn.at(-1), self = this.usesThis(n.body) && n.kind === K.ArrowFunction;
        if (self && (!outer?.thisRt || outer.ctor)) this.no(n, 'this in a closure');
        const clones = caps.map(c => `let ${c.name} = ${c.name}.clone();`).concat(self ? [`let this = ${outer!.thisName}.clone();`] : []).join(' ');
        this.fn.push({ ret: isAsync ? (ret as any).t : ret, isAsync, thisName: 'this', thisRt: self ? outer!.thisRt : undefined });
        try {
            const { names, setup } = this.params(n, params);
            let body = `${setup}${this.body(n)}`;
            if (isAsync) body = `${clones} std::result::Result::Ok(${this.shared(`async move { ${body} }`, (ret as any).t)})`;
            return { code: `({ ${clones} Rc::new(move |${names.map((x, i) => `${x}: ${this.p(params[i])}`).join(', ')}| -> ${this.fallible(this.p(ret))} { ${body} }) as ${this.p(t)} })`, rt: t };
        } finally { this.fn.pop(); }
    }

    private shared(future: string, t: RT): string {
        return `futures::FutureExt::shared(Box::pin(${future}) as futures::future::LocalBoxFuture<'static, ${this.fallible(this.p(t))}>)`;
    }

    /** Bring a function's parameters into scope, with defaults filled in where the caller passed nothing. */
    private params(f: Node, rts: RT[]): { names: string[], setup: string } {
        let setup = '';
        const names = f.parameters.map((p: Node, i: number) => {
            if (p.name.kind !== K.Identifier) this.no(p, 'destructured parameter');
            const name = p.name.text === '_' ? `_p${i}` : ident(p.name.text), sym = this.ck.getSymbolAtLocation(p.name);
            let rt = rts[i];
            if (p.initializer) {
                rt = rt.k === 'opt' ? rt.t : rt;
                setup += `let ${name}: ${this.p(rt)} = match ${name} { Some(v) => v, None => ${this.want(p.initializer, rt)} };\n`;
            }
            const cell = this.isCell(sym, f);
            if (cell) setup += `let ${name} = Rc::new(RefCell::new(${name}));\n`;
            else if (this.reassigned(sym, f)) setup += `let mut ${name} = ${name};\n`;
            this.env.set(sym.id, { name, rt, cell, declared: rt });
            return name;
        });
        return { names, setup };
    }

    private refs(sym: Sym, scope: Node): { assigned: boolean, captured: boolean } {
        let assigned = false, captured = false;
        const visit = (n: Node, inner: boolean) => {
            if (n.kind === K.Identifier && n.text === sym.name && this.ck.getSymbolAtLocation(n)?.id === sym.id) {
                if (inner) captured = true;
                const p = n.parent;
                if (p?.kind === K.BinaryExpression && p.left === n && p.operatorToken.kind >= K.FirstAssignment && p.operatorToken.kind <= K.LastAssignment) assigned = true;
                if ((p?.kind === K.PrefixUnaryExpression || p?.kind === K.PostfixUnaryExpression) && (p.operator === K.PlusPlusToken || p.operator === K.MinusMinusToken)) assigned = true;
            }
            n.forEachChild((c: Node) => { visit(c, inner || n !== scope && (this.isFn(n) || n.kind === K.FunctionDeclaration || n.kind === K.MethodDeclaration)); });
        };
        visit(scope, false);
        return { assigned, captured };
    }
    private isCell(sym: Sym, scope: Node): boolean { const r = this.refs(sym, scope); return r.assigned && r.captured; }
    private reassigned(sym: Sym, scope: Node): boolean { return this.refs(sym, scope).assigned; }

    private body(f: Node): string {
        const fn = this.fn.at(-1)!;
        if (f.body.kind !== K.Block) {
            if (fn.ret.k === 'unit') { const e = this.val(this.ex(f.body)); return `${this.to(e, UNIT, f.body)}; std::result::Result::Ok(())`; }
            return `std::result::Result::Ok(${this.returned(f.body, fn)})`;
        }
        const last = f.body.statements.at(-1), code = this.block(f.body.statements, f);
        if (this.ends(f.body.statements)) return code;
        // TypeScript has made sure that the end is not reached where the function must give a value
        return code + (fn.ret.k === 'unit' ? '\nstd::result::Result::Ok(())' : fn.ret.k === 'opt' ? '\nstd::result::Result::Ok(None)' : fn.returns || !last ? '' : '\n#[allow(unreachable_code)] { unreachable!() }');
    }
    /** In an async function `return p` settles with the promise's value. */
    private returned(n: Node, fn: Fn): string {
        if (fn.returns) { const e = this.val(this.ex(n)); fn.returns.push(e.rt); return e.code; }
        if (!fn.isAsync) return this.want(n, fn.ret);
        const e = this.val(this.ex(n, fn.ret));
        if (this.fits(e.rt, fn.ret)) return this.to(e, fn.ret, n);
        return this.to(this.awaited(e, n, fn.ret), fn.ret, n);
    }
    private ends(ss: Node[]): boolean {
        const s = ss.at(-1);
        return !!s && (s.kind === K.ReturnStatement || s.kind === K.ThrowStatement || s.kind === K.Block && this.ends(s.statements)
            || s.kind === K.IfStatement && !!s.elseStatement && this.ends([s.thenStatement]) && this.ends([s.elseStatement])
            || s.kind === K.TryStatement && this.ends([s.tryBlock]) && (!s.catchClause || this.ends([s.catchClause.block])));
    }

    // ---- promises and the rest of the standard library -------------------------------------------------------------

    /** `await`: a promise gives its value or throws, anything else is itself. */
    private awaited(e: Ex, at: Node, want: RT = HOLE): Ex {
        if (e.rt.k === 'promise') return { code: `${e.code}.await?`, rt: e.rt.t };
        if (e.rt.k === 'either' || e.rt.k === 'enum') {
            if (!this.heads(e.rt).some(h => h === 'promise' || this.thenable(h))) return e;
            const arms = this.variants(e.rt).map(v => ({ v, r: this.awaited({ code: 'v', rt: v.rt }, at) }));
            const t = this.settled(want) ? want : arms[0].r.rt;
            return { code: `match ${e.code} { ${arms.map(a => `${a.v.code}(v) => ${this.to(a.r, t, at)}`).join(', ')} }`, rt: t };
        }
        if (e.rt.k === 'class' && this.thenable(e.rt.key)) {
            // `then(x => x)` on an object with a `then` method gives a promise of the value it settles with
            const h = this.method(e.rt, 'then', at)!, m = new Map(h.tps.map((p, i) => [p.id, (e.rt as any).args[i]]));
            const cb = this.subst(h.sig.params[0], m), f = cb.k === 'opt' ? cb.t : cb;
            if (f.k !== 'fn' || h.sig.tps.length !== 2) return this.no(at, 'await on this object');
            const v = f.params[0], all = new Map<number, RT>(h.sig.tps.map(p => [p.id, v])), ft = this.subst(f, all) as RT & { k: 'fn' };
            const then = `${e.code}.then::<${this.p(v)}, ${this.p(v)}>(Some(Rc::new(|v: ${this.p(v)}| -> ${this.fallible(this.p(ft.ret))} { std::result::Result::Ok(${this.to({ code: 'v', rt: v }, ft.ret, at)}) }) as ${this.p(ft)}), None)?`;
            const ret = this.subst(this.subst(h.sig.ret, m), all);
            const got = this.awaited({ code: then, rt: ret }, at);
            return { code: this.to(got, v, at), rt: v };
        }
        return e;
    }
    private thenable(key: string): boolean { const i = this.classes.get(key); return !!i && i.kind === 'class' && !!this.methodNode(i, 'then', false); }

    private libStatic(n: Node, obj: string, name: string, want: RT): Ex | undefined {
        const a: Node[] = n.arguments;
        if (TYPED[obj] && name === 'of' && !a.some(x => x.kind === K.SpreadElement)) return { code: `Rc::new(RefCell::new(vec![${a.map(x => this.bytes(x, TYPED[obj])).join(', ')}]))`, rt: { k: 'typed', e: TYPED[obj] } };
        if (obj === 'Date' && name === 'now') return { code: 'match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) { std::result::Result::Ok(d) => d.as_millis() as f64, std::result::Result::Err(e) => -(e.duration().as_millis() as f64) }', rt: NUM };
        if (obj === 'Math' && a.length === 1 && ['floor', 'ceil', 'trunc', 'abs', 'sqrt'].includes(name)) return { code: `f64::${name}(${this.number(a[0]).code})`, rt: NUM };
        if (obj === 'Math' && a.length === 2 && name === 'pow') return { code: `{ let (x, y): (f64, f64) = (${this.number(a[0]).code}, ${this.number(a[1]).code}); if y.is_nan() || (x.abs() == 1.0 && y.is_infinite()) { f64::NAN } else { f64::powf(x, y) } }`, rt: NUM };
        if (obj === 'Math' && a.length === 2 && (name === 'min' || name === 'max')) return { code: `{ let (x, y): (f64, f64) = (${this.number(a[0]).code}, ${this.number(a[1]).code}); if x.is_nan() || y.is_nan() { f64::NAN } else { x.${name}(y) } }`, rt: NUM };
        if (obj === 'Array' && name === 'isArray' && a.length === 1) { const e = this.ex(a[0]); if (e.rt.k !== 'any' && e.rt.k !== 'either' && e.rt.k !== 'opt' && e.rt.k !== 'param') return { code: String(e.rt.k === 'arr'), rt: BOOL }; }
        if (obj === 'Object' && name === 'keys' && a.length === 1) {
            // a property that holds undefined counts as missing, and the order is the one the type lists
            const e = this.ex(a[0]), o = e.rt, info = o.k === 'class' ? this.classes.get(o.key)! : undefined, v = this.name('o');
            if (!info || info.kind === 'class') return undefined;
            const fs = info.fields.map(fl => { const f = this.field({ code: v, rt: o, place: true }, fl.name, n)!; return `${f.rt.k === 'opt' ? `if ${f.code}.is_some() ` : ''}{ l.push(${str(fl.name)}.to_string()); }`; });
            return { code: `{ let ${v} = ${this.owned(e)}; let mut l = Vec::<String>::new(); ${fs.join(' ')} Rc::new(RefCell::new(l)) }`, rt: { k: 'arr', t: STR } };
        }
        if (obj === 'Promise' && name === 'resolve' && a.length === 1) {
            const inner = want.k === 'promise' ? want.t : HOLE, e = this.val(this.ex(a[0], inner)), t = this.settled(inner) ? inner : e.rt;
            return { code: `{ let v = ${this.to(e, t, n)}; ${this.shared('async move { std::result::Result::Ok(v) }', t)} }`, rt: { k: 'promise', t } };
        }
        if (obj === 'Promise' && name === 'all' && a.length === 1) {
            const list = this.val(this.ex(a[0]));
            if (list.rt.k !== 'arr') return undefined;
            const one = this.awaited({ code: 'v', rt: list.rt.t }, n), t: RT = { k: 'arr', t: one.rt };
            const each = `let each = list.borrow().iter().cloned().map(|v| async move { ${this.fallible(this.p(one.rt))}::Ok(${one.code}) }).collect::<Vec<_>>();`.replace(/std::result::Result<(.*)>::Ok\(/, 'std::result::Result::<$1>::Ok(');
            return { code: `{ let list = ${list.code}; ${this.shared(`async move { ${each} std::result::Result::Ok(Rc::new(RefCell::new(futures::future::try_join_all(each).await?))) }`, t)} }`, rt: { k: 'promise', t } };
        }
        if (obj === 'console' && ['warn', 'error', 'log', 'info'].includes(name)) return { code: this.consoleCall(n, name === 'warn' || name === 'error' ? 'eprintln' : 'println'), rt: UNIT };
        return undefined;
    }

    private start(v: string, len: string): string { return `{ let x: f64 = ${v}; let x = if x.is_nan() { 0.0 } else { x.trunc() }; (if x < 0.0 { (${len} + x).max(0.0) } else { x.min(${len}) }) as usize }`; }
    private fails(code: string): string { return `${code}.map_err(|e| Rc::new(${this.error('Error', 'e.to_string()')}) as Rc<dyn Any>)?`; }
    /** Functions of the language itself, and the few of Node's that have a crate behind them. */
    private libCall(n: Node, name: string): Ex | undefined {
        const a: Node[] = n.arguments;
        if (ERRORS.includes(name)) return this.libNew(n, name);
        if (name === 'Boolean' && a.length === 1) return { code: this.cond(a[0]), rt: BOOL };
        if (name === 'isNaN' && a.length === 1) return { code: `${this.number(a[0]).code}.is_nan()`, rt: BOOL };
        if (name === 'unescape' && a.length === 1 && a[0].kind === K.CallExpression && a[0].expression.text === 'encodeURIComponent') {
            // together the two give one character for each UTF-8 byte
            return { code: `${this.want(a[0].arguments[0], STR)}.bytes().map(char::from).collect::<String>()`, rt: STR };
        }
        if (name === 'parseInt' && a.length === 2 && a[1].kind === K.NumericLiteral && ['10', '16'].includes(a[1].text)) {
            const hex = a[1].text === '16', t = this.name('t');
            return { code: `{ let ${t} = ${this.want(a[0], STR)}; let t = ${t}.trim_start(); let (sign, t) = match t.strip_prefix('-') { Some(t) => (-1.0, t), None => (1.0, t.strip_prefix('+').unwrap_or(t)) };${hex ? " let t = t.strip_prefix(\"0x\").or_else(|| t.strip_prefix(\"0X\")).unwrap_or(t);" : ''} let d = t.chars().take_while(|c| c.is_digit(${a[1].text})).collect::<String>(); if d.is_empty() { f64::NAN } else { sign * ${hex ? 'd.chars().fold(0.0, |v, c| v * 16.0 + f64::from(c.to_digit(16).unwrap()))' : 'd.parse::<f64>().unwrap()'} } }`, rt: NUM };
        }
        if (name === 'randomFillSync' && a.length === 1) {
            const e = this.val(this.ex(a[0])), v = this.name('a');
            if (e.rt.k !== 'typed' || e.rt.e !== 'u8') return undefined;
            return { code: `{ let ${v} = ${e.code}; ${this.fails(`getrandom::fill(&mut ${v}.borrow_mut())`)}; ${v} }`, rt: e.rt };
        }
        return undefined;
    }
    private libNew(n: Node, name: string, want: RT = HOLE): Ex | undefined {
        const a: Node[] = n.arguments ?? [];
        if (ERRORS.includes(name) && a.length < 2) return { code: this.error(name, a[0] ? this.text(a[0]) + (this.ex(a[0]).rt.k === 'num' ? '.to_string()' : '') : 'String::new()'), rt: this.errorRt() };
        if (TYPED[name] && !a.length) return { code: `Rc::new(RefCell::new(Vec::<${TYPED[name]}>::new()))`, rt: { k: 'typed', e: TYPED[name] } };
        if (TYPED[name] && a.length === 1) {
            const e = this.val(this.ex(a[0])), t = TYPED[name], rt: RT = { k: 'typed', e: t };
            if (e.rt.k === 'num') return { code: `Rc::new(RefCell::new(vec![0 as ${t}; (${e.code}) as usize]))`, rt };
            if (this.same(e.rt, rt)) return { code: `Rc::new(RefCell::new(${e.code}.borrow().clone()))`, rt };
        }
        if (name === 'Array' && a.length === 1 && this.ex(a[0]).rt.k === 'num') {
            const t = want.k === 'arr' && !this.hasHole(want) ? want : this.rt(this.ck.getTypeAtLocation(n), n), of = (t as any).t as RT;
            if (t.k !== 'arr' || of.k === 'any') return undefined;
            const rt: RT = of.k === 'opt' ? of : { k: 'opt', t: of };
            return { code: `Rc::new(RefCell::new(vec![None::<${this.p((rt as any).t)}>; (${this.number(a[0]).code}) as usize]))`, rt: { k: 'arr', t: rt } };
        }
        return undefined;
    }
    private bytes(n: Node, t: string): string { const e = this.number(n); return t === 'f64' ? e.code : t === 'i32' ? toInt(e) : `${toInt(e)} as ${t}`; }

    /** console.log and its family: `%s` in a first argument that is a known string takes the arguments after it. */
    private consoleCall(n: Node, macro: string): string {
        const a: Node[] = n.arguments, known = (x: Node): string | undefined => {
            if (x.kind === K.StringLiteral || x.kind === K.NoSubstitutionTemplateLiteral) return x.text;
            const s = x.kind === K.Identifier && this.ck.getSymbolAtLocation(x), d = s && s.valueDeclaration?.resolve();
            return d?.kind === K.VariableDeclaration && d.initializer && d.parent.flags & 2 ? known(d.initializer) : undefined;
        };
        const head = a[0] && known(a[0]);
        let f = '', rest = a;
        if (head !== undefined) {
            rest = a.slice(1); const used: Node[] = [];
            f = this.braces(head).replace(/%s/g, m => { const x = rest.shift(); if (!x) return m; used.push(x); return '{}'; });
            if (/%[a-zA-Z]/.test(f)) this.no(n, 'console format');
            rest = [...used, ...rest]; f += ' {}'.repeat(rest.length - used.length);
        } else if (a.length) return this.no(n, 'console with a first argument that is not a known string');
        return `${macro}!(${[str(f), ...rest.map(x => this.text(x))].join(', ')})`;
    }

    private libMethod(n: Node, o: Ex, name: string, want: RT): Ex | undefined {
        const a: Node[] = n.arguments, recv = this.owned(o);
        if (o.rt.k === 'promise' && (name === 'then' || name === 'catch')) return this.then(n, { code: recv, rt: o.rt }, name === 'then' ? a[0] : undefined, name === 'then' ? a[1] : a[0], want);
        if (o.rt.k === 'regex' && name === 'test' && a.length === 1) return { code: `${o.code}.find(&${this.want(a[0], STR)}).is_some()`, rt: BOOL };
        if (o.rt.k === 'num' && name === 'toString') {
            if (!a.length) return { code: `${this.textOf(o, n)}.to_string()`, rt: STR };
            if (a[0].kind !== K.NumericLiteral || !['2', '8', '16'].includes(a[0].text) || !this.whole(n.expression.expression)) return this.no(n, 'digits of a number that may not be whole');
            const v = this.name('n');
            return { code: `{ let ${v}: f64 = ${o.code}; format!("{}{:${({ 2: 'b', 8: 'o', 16: 'x' } as any)[a[0].text]}}", if ${v} < 0.0 { "-" } else { "" }, ${v}.abs() as u64) }`, rt: STR };
        }
        if (o.rt.k === 'str') {
            const u = this.name('u'), num1 = (i: number, or: string) => a[i] ? this.number(a[i]).code : or;
            if (name === 'toLowerCase' && !a.length) return { code: `${o.code}.to_lowercase()`, rt: STR };
            if (name === 'toUpperCase' && !a.length) return { code: `${o.code}.to_uppercase()`, rt: STR };
            if (name === 'charCodeAt') return { code: `Some(f64::trunc(${num1(0, '0.0')})).filter(|i| *i >= 0.0).and_then(|${u}| ${o.code}.encode_utf16().nth(${u} as usize)).map_or(f64::NAN, f64::from)`, rt: NUM };
            if (name === 'slice' && a.length) return { code: `{ let ${u} = ${o.code}.encode_utf16().collect::<Vec<u16>>(); let ${u}_len = ${u}.len() as f64; let (from, to) = (${this.start(num1(0, '0.0'), `${u}_len`)}, ${this.start(num1(1, `${u}_len`), `${u}_len`)}); String::from_utf16_lossy(&${u}[from..to.max(from)]) }`, rt: STR };
            if (['startsWith', 'endsWith', 'includes'].includes(name) && a.length === 1 && a[0] && this.ex(a[0]).rt.k === 'str') return { code: `${o.code}.${{ startsWith: 'starts_with', endsWith: 'ends_with', includes: 'contains' }[name]}(${this.want(a[0], STR)}.as_str())`, rt: BOOL };
        }
        if (o.rt.k === 'typed') {
            const b = this.name('b'), t = o.rt.e;
            if (name === 'slice') return { code: `{ let ${b} = ${recv}; let ${b}_len = ${b}.borrow().len() as f64; let (from, to) = (${this.start(a[0] ? this.number(a[0]).code : '0.0', `${b}_len`)}, ${this.start(a[1] ? this.number(a[1]).code : `${b}_len`, `${b}_len`)}); let part = ${b}.borrow()[from..to.max(from)].to_vec(); Rc::new(RefCell::new(part)) }`, rt: o.rt };
            if (name === 'fill' && a.length === 1) return { code: `{ let ${b} = ${recv}; let v = ${this.bytes(a[0], t)}; ${b}.borrow_mut().fill(v); ${b} }`, rt: o.rt };
            if (name === 'set' && a.length) {
                const e = this.val(this.ex(a[0]));
                if (!this.same(e.rt, o.rt)) return this.no(n, 'set from another kind of array');
                return { code: `{ let ${b} = ${recv}; let ${b}_from = ${e.code}.borrow().clone(); let at: f64 = ${a[1] ? this.number(a[1]).code : '0.0'}; if !(at >= 0.0 && at + ${b}_from.len() as f64 <= ${b}.borrow().len() as f64) { return std::result::Result::Err(Rc::new(${this.error('RangeError', '"offset is out of bounds".to_string()')}) as Rc<dyn Any>); } let at = at as usize; ${b}.borrow_mut()[at..at + ${b}_from.len()].copy_from_slice(&${b}_from); }`, rt: UNIT };
            }
        }
        if (o.rt.k === 'arr') {
            const t = o.rt.t, list = `${o.code}.borrow()`;
            if (name === 'join' && t.k === 'str') return { code: `${list}.join(${a[0] ? `&${this.want(a[0], STR)}` : '","'})`, rt: STR };
            if (name === 'concat' && a.length === 1) {
                // TypeScript's element type decides: an argument typed as an array is joined, anything else is added
                const e = this.val(this.ex(a[0]));
                const add = e.rt.k === 'arr' && this.same(e.rt.t, t) ? `l.extend(${e.code}.borrow().iter().cloned());` : `l.push(${this.to(e, t, n)});`;
                const l = this.name('l');
                return { code: `{ let mut ${l} = ${list}.clone(); ${add.replace(/^l\./, `${l}.`)} Rc::new(RefCell::new(${l})) }`, rt: o.rt };
            }
            if (name === 'push' && a.length === 1) {
                const [v, l, x] = [this.name('v'), this.name('l'), this.name('x')];
                return { code: `{ let ${v} = ${this.want(a[0], t)}; let ${x} = ${recv}; let mut ${l} = ${x}.borrow_mut(); ${l}.push(${v}); ${l}.len() as f64 }`, rt: NUM };
            }
            if (name === 'reduce' && a.length === 2) {
                const acc = this.settled(want) ? want : this.val(this.ex(a[1])).rt;
                const f = this.ex(a[0], { k: 'fn', params: [acc, t], ret: acc, rest: false });
                if (f.rt.k !== 'fn' || f.rt.params.length !== 2) return undefined;
                const [x, y, z] = [this.name('f'), this.name('list'), this.name('acc')];
                return { code: `{ let ${y} = ${list}.clone(); let ${x} = ${this.owned(f)}; let mut ${z} = ${this.want(a[1], acc)}; for v in ${y} { ${z} = ${x}(${z}, v)?; } ${z} }`, rt: acc };
            }
            if (name === 'map' && a.length === 1) {
                const r = want.k === 'arr' ? want.t : HOLE, f = this.ex(a[0], { k: 'fn', params: [t], ret: r, rest: false });
                if (f.rt.k !== 'fn' || f.rt.params.length > 1) return undefined;
                const [x, y] = [this.name('f'), this.name('list')];
                return { code: `{ let ${y} = ${list}.clone(); let ${x} = ${this.owned(f)}; let mut out = Vec::new(); for v in ${y} { out.push(${x}(${f.rt.params.length ? 'v' : ''})?); } Rc::new(RefCell::new(out)) }`, rt: { k: 'arr', t: f.rt.ret } };
            }
        }
        return undefined;
    }

    private then(n: Node, p: Ex, ok: Node | undefined, bad: Node | undefined, want: RT): Ex {
        const t = (p.rt as any).t as RT, goal = want.k === 'promise' && this.settled(want.t) ? want.t : undefined;
        const [p_, ok_, err_] = [this.name('p'), this.name('ok'), this.name('err')];
        const handler = (h: Node | undefined, arg: RT): Ex | undefined => {
            if (!h) return undefined;
            const ret: RT = goal ? { k: 'either', a: goal, b: { k: 'promise', t: goal } } : HOLE;
            const e = this.val(this.ex(h, { k: 'fn', params: [arg], ret, rest: false })), f = e.rt.k === 'opt' ? e.rt.t : e.rt;
            if (f.k !== 'fn' || f.params.length > 1) return this.no(h, 'promise handler');
            return e;
        };
        const f = handler(ok, t), g = handler(bad, ANY);
        const gives = (e: Ex | undefined): RT | undefined => { if (!e) return undefined; const r = ((e.rt.k === 'opt' ? e.rt.t : e.rt) as any).ret as RT; return this.awaited({ code: 'r', rt: r }, n).rt; };
        const a = gives(f) ?? t, b = gives(g);
        const out = goal ?? (b && !this.same(a, b) && b.k !== 'never' ? { k: 'either', a, b } as RT : a);
        const run = (h: Ex, v: string, arg: RT, name: string, pass: string): string => {
            const ft = (h.rt.k === 'opt' ? h.rt.t : h.rt) as RT & { k: 'fn' };
            const call = (fv: string) => { const r = this.awaited({ code: 'r', rt: ft.ret }, n, out); return `{ let r = ${fv}(${ft.params.length ? this.to({ code: v, rt: arg }, ft.params[0], n) : ''})?; std::result::Result::Ok(${this.to(r, out, n)}) }`; };
            return h.rt.k === 'opt' ? `match ${name} { Some(f) => ${call('f')}, None => ${pass} }` : call(name);
        };
        // with no handler the value goes through as it is; only a caller that lied about the type can fail here
        const through = this.fits(t, out) ? `std::result::Result::Ok(${this.to({ code: 'v', rt: t }, out, n)})`
            : out.k === 'either' ? `std::result::Result::Ok(futures::future::Either::Left((*(Rc::new(v) as Rc<dyn Any>).downcast::<${this.p(out.a)}>()?).clone()))` : `std::result::Result::Ok((*(Rc::new(v) as Rc<dyn Any>).downcast::<${this.p(out)}>()?).clone())`;
        const arms = `std::result::Result::Ok(v) => ${f ? run(f, 'v', t, ok_, through) : through}, std::result::Result::Err(e) => ${g ? run(g, 'e', ANY, err_, 'std::result::Result::Err(e)') : 'std::result::Result::Err(e)'}`;
        return { code: `{ let ${p_} = ${p.code}; ${f ? `let ${ok_} = ${f.code};` : ''} ${g ? `let ${err_} = ${g.code};` : ''} ${this.shared(`async move { match ${p_}.await { ${arms} } }`, out)} }`, rt: { k: 'promise', t: out } };
    }

    // ---- statements -----------------------------------------------------------------------------------------------

    private block(ss: Node[], scope: Node): string {
        const out: string[] = [];
        for (const s of ss) {
            out.push(this.comments(s) + this.statement(s, scope));
            // the types decided a condition above and that branch leaves: nothing after it runs
            if (this.stopped.delete(s)) break;
        }
        return out.join('\n');
    }

    private statement(s: Node, scope: Node): string {
        const fn = this.fn.at(-1)!;
        switch (s.kind) {
        case K.Block: return `{ ${this.block(s.statements, scope)} }`;
        case K.EmptyStatement: return '';
        case K.ExpressionStatement: {
            if (s.expression.kind === K.StringLiteral) return '';
            const x = s.expression.kind === K.ParenthesizedExpression ? s.expression.expression : s.expression;
            const e = x.kind === K.BinaryExpression && x.operatorToken.kind >= K.FirstAssignment && x.operatorToken.kind <= K.LastAssignment ? this.assignment(x, false) : this.ex(x);
            return e.rt.k === 'unit' ? `${e.code};` : `let _ = ${e.code};`;
        }
        case K.ReturnStatement:
            if (!s.expression) return `return std::result::Result::Ok(${fn.ret.k === 'opt' ? 'None' : '()'});`;
            return `return std::result::Result::Ok(${this.returned(s.expression, fn)});`;
        case K.ThrowStatement: return `return std::result::Result::Err(${this.want(s.expression, ANY)});`;
        case K.IfStatement: {
            const c = this.cond(s.expression);
            if (c === 'true' || c === 'false') {
                const taken = c === 'true' ? s.thenStatement : s.elseStatement;
                if (taken && this.ends([taken])) this.stopped.add(s);
                return taken ? `{ ${this.arm(taken, scope)} }` : '';
            }
            const yes = this.arm(s.thenStatement, scope), list = this.emptyIfNot(s.expression), was = list && { ...list };
            if (list) { list.rt = { k: 'arr', t: NEVER }; list.name = 'Rc::new(RefCell::new(Vec::<std::convert::Infallible>::new()))'; }
            try { return `if ${c} { ${yes} }` + (s.elseStatement ? ` else { ${this.arm(s.elseStatement, scope)} }` : ''); } finally { if (list) Object.assign(list, was); }
        }
        case K.VariableStatement: return s.declarationList.declarations.map((d: Node) => this.variable(d, scope)).join('\n');
        case K.TryStatement: return this.tryStatement(s, scope);
        case K.ForStatement: case K.WhileStatement: case K.DoStatement: return this.loop(s, scope);
        case K.ForOfStatement: return this.forOf(s, scope);
        case K.SwitchStatement: return this.switchStatement(s, scope);
        case K.BreakStatement: case K.ContinueStatement: {
            const to = s.kind === K.BreakStatement ? this.loops.at(-1)?.label : this.loops.filter(l => l.next).at(-1)?.next;
            return s.label || !to ? this.no(s, 'jump') : `break ${to};`;
        }
        }
        return this.no(s, K[s.kind]);
    }
    private arm(s: Node, scope: Node): string { return s.kind === K.Block ? this.block(s.statements, scope) : this.statement(s, scope); }

    /** `continue` leaves the body's own block, so the step of a `for` still runs. */
    private loopBody(s: Node, scope: Node): { label: string, body: string } {
        const l: Loop = { label: this.name("'out"), next: this.name("'next") };
        this.loops.push(l);
        try { return { label: l.label, body: `${l.next}: { ${this.arm(s.statement, scope)} }` }; } finally { this.loops.pop(); }
    }
    private loop(s: Node, scope: Node): string {
        let first = '';
        if (s.kind === K.ForStatement && s.initializer) {
            if (s.initializer.kind === K.VariableDeclarationList) {
                for (const d of s.initializer.declarations) {
                    // each turn of a JavaScript loop has its own copy, which a closure can keep
                    if (d.name.kind === K.Identifier && this.refs(this.ck.getSymbolAtLocation(d.name), s).captured) this.no(d, 'loop variable kept by a closure');
                    first += this.variable(d, scope) + '\n';
                }
            } else first = `let _ = ${this.ex(s.initializer).code};`;
        }
        const test = s.kind === K.ForStatement ? s.condition : s.expression, { label, body } = this.loopBody(s, scope);
        const c = test ? this.cond(test) : 'true', step = s.incrementor ? `let _ = ${this.ex(s.incrementor).code};` : '';
        if (s.kind === K.DoStatement) return `${label}: loop { ${body} if !(${c}) { break; } }`;
        return `{ ${first} ${label}: ${c === 'true' ? 'loop' : `while ${c}`} { ${body} ${step} } }`;
    }
    private forOf(s: Node, scope: Node): string {
        const e = this.val(this.ex(s.expression)), d = s.initializer.declarations?.[0];
        if (e.rt.k !== 'arr' || !d || d.name.kind !== K.Identifier || s.awaitModifier) return this.no(s, 'for-of');
        const [list, i] = [this.name('list'), this.name('i')], sym = this.ck.getSymbolAtLocation(d.name), name = ident(d.name.text);
        this.env.set(sym.id, { name, rt: e.rt.t, cell: false, declared: e.rt.t });
        const { label, body } = this.loopBody(s, scope);
        // the list is read as it is at each turn, so items added on the way are visited
        return `{ let ${list} = ${e.code}; let mut ${i} = 0_usize; ${label}: while ${i} < ${list}.borrow().len() { let mut ${name} = ${list}.borrow()[${i}].clone(); ${i} += 1; ${body} } }`;
    }
    private switchStatement(s: Node, scope: Node): string {
        const e = this.val(this.ex(s.expression)), [v, hit] = [this.name('v'), this.name('hit')], label = this.name("'out"), cs: Node[] = [...s.caseBlock.clauses];
        if (e.rt.k !== 'str' && e.rt.k !== 'num') return this.no(s, 'switch on something that is not a string or a number');
        if (cs.some((c, i) => c.kind === K.DefaultClause && i < cs.length - 1)) return this.no(s, 'switch whose default is not last');
        this.loops.push({ label, next: '' });
        try {
            // a case runs when it matches, or when the one before it ran on into it
            const parts = cs.map(c => {
                const test = c.kind === K.DefaultClause ? 'true' : `${hit} || ${v} == ${this.want(c.expression, e.rt)}`;
                return `if ${test} { ${hit} = true; ${this.block(c.statements, scope)} }`;
            });
            return `${label}: { let ${v} = ${e.code}; let mut ${hit} = false; ${parts.join(' ')} }`;
        } finally { this.loops.pop(); }
    }
    /** `let v;` has no type of its own: it is what is assigned to it, when that is always the same. */
    private evolving(d: Node, scope: Node): RT {
        const sym = this.ck.getSymbolAtLocation(d.name), seen: RT[] = [];
        const visit = (n: Node) => {
            if (n.kind === K.BinaryExpression && n.operatorToken.kind === K.EqualsToken && n.left.kind === K.Identifier && this.ck.getSymbolAtLocation(n.left)?.id === sym.id) {
                const r = this.rt(this.ck.getTypeAtLocation(n.right), n);
                if (!seen.some(x => this.same(x, r))) seen.push(r);
            }
            n.forEachChild(visit);
        };
        visit(scope);
        return seen.length === 1 ? seen[0] : ANY;
    }

    private variable(d: Node, scope: Node): string {
        if (d.name.kind !== K.Identifier) this.no(d, 'destructuring');
        const sym = this.ck.getSymbolAtLocation(d.name), name = ident(d.name.text), r = this.refs(sym, scope);
        let rt: RT = d.type ? this.rt(this.ck.getTypeFromTypeNode(d.type), d) : HOLE, code = '';
        if (d.initializer) {
            const e = this.val(this.ex(d.initializer, rt));
            // `new Array(n)` starts with nothing in it, whatever the type of its items
            if (rt.k === 'hole' || d.initializer.kind === K.NewExpression && e.rt.k === 'arr' && e.rt.t.k === 'opt') rt = e.rt;
            code = this.to(e, rt, d);
        } else {
            if (rt.k === 'hole') rt = d.type ? this.rt(this.ck.getTypeAtLocation(d), d) : this.evolving(d, scope);
            if (rt.k === 'opt') code = 'None';
        }
        const cell = r.assigned && r.captured;
        this.env.set(sym.id, { name, rt, cell, declared: rt });
        if (cell) return code ? `let ${name}: Rc<RefCell<${this.p(rt)}>> = Rc::new(RefCell::new(${code}));` : this.no(d, 'shared variable without a value');
        return `let ${r.assigned ? 'mut ' : ''}${name}: ${this.p(rt)}${code ? ` = ${code}` : ''};`;
    }

    /** The guarded block runs as its own function, so what it throws comes back as a value and what it returns is passed on. */
    private tryStatement(s: Node, scope: Node): string {
        const fn = this.fn.at(-1)!;
        if (s.finallyBlock || !s.catchClause) this.no(s, 'finally');
        const ret = this.p(fn.ret), all = this.ends(s.tryBlock.statements);
        let inner = this.block(s.tryBlock.statements, scope);
        if (!all) inner = this.closeBreaks(inner.replace(/return std::result::Result::Ok\(/g, 'return std::result::Result::Ok(std::ops::ControlFlow::Break(')) + ' std::result::Result::Ok(std::ops::ControlFlow::Continue(()))';
        const flow = all ? ret : `std::ops::ControlFlow<${ret}, ()>`;
        const run = fn.isAsync ? `async { ${inner} }.await` : `(|| -> ${this.fallible(flow)} { ${inner} })()`;
        let name = '_e';
        const v = s.catchClause.variableDeclaration;
        if (v) {
            if (v.name.kind !== K.Identifier) this.no(v, 'catch pattern');
            name = ident(v.name.text); this.env.set(this.ck.getSymbolAtLocation(v.name).id, { name, rt: ANY, cell: false, declared: ANY });
        }
        const done = all ? 'std::result::Result::Ok(v) => return std::result::Result::Ok(v),'
            : 'std::result::Result::Ok(std::ops::ControlFlow::Break(v)) => return std::result::Result::Ok(v),\nstd::result::Result::Ok(std::ops::ControlFlow::Continue(())) => {}';
        const attempt = this.name('attempt');
        return `let ${attempt}: ${this.fallible(flow)} = ${run};\nmatch ${attempt} {\n${done}\nstd::result::Result::Err(${name}) => { ${this.block(s.catchClause.block.statements, scope)} }\n}`;
    }
    private closeBreaks(code: string): string {
        // each `return Ok(Break(` opened one more parenthesis than it closes: close it at the matching one
        const mark = 'return std::result::Result::Ok(std::ops::ControlFlow::Break(';
        let out = '', i = 0;
        for (;;) {
            const j = code.indexOf(mark, i);
            if (j < 0) return out + code.slice(i);
            let k = j + mark.length, depth = 1, q = false;
            for (; depth > 0; k++) { const c = code[k]; if (q) { if (c === '\\') k++; else if (c === '"') q = false; } else if (c === '"') q = true; else if (c === '(') depth++; else if (c === ')') depth--; }
            out += code.slice(i, k) + ')'; i = k;
        }
    }

    // ---- declarations ---------------------------------------------------------------------------------------------

    private comments(n: Node): string {
        const text: string = this.file.sf.text, rs = getLeadingCommentRanges(text, n.pos) ?? [];
        return [...rs].map((r: any) => {
            const c = text.slice(r.pos, r.end);
            if (c.startsWith('//')) return c.replace(/^\/\/[/!]+/, '//') + '\n';
            const lines = c.slice(c.startsWith('/**') ? 3 : 2, -2).split('\n').map(x => x.replace(/^\s*\*? ?/, '').trimEnd());
            while (lines.length && !lines[0]) lines.shift(); while (lines.length && !lines.at(-1)) lines.pop();
            return lines.map(x => `${c.startsWith('/**') ? '///' : '//'} ${x}`.trimEnd()).join('\n') + '\n';
        }).join('');
    }
    private attempt(n: Node, f: () => string): string {
        const env = new Map(this.env), fn = this.fn.slice(), uses = new Map(this.uses);
        try { return f(); } catch (e) {
            if (!(e instanceof Unsupported)) throw e;
            this.refused.push(e); this.env = env; this.fn = fn; this.uses = uses;
            return '';
        }
    }

    private functionItem(name: string, f: Node, doc: string, self?: { rt: RT }, overload?: { tps: TypeParam[], params: RT[], ret: RT, rest: boolean }): string {
        const sig = overload ?? this.signature(f, f);
        const isAsync = (f.modifiers ?? []).some((m: Node) => m.kind === K.AsyncKeyword);
        if (f.asteriskToken) this.no(f, 'generator');
        this.fn.push({ ret: isAsync ? (sig.ret as any).t : sig.ret, isAsync, thisName: isAsync ? 'this' : 'self', thisRt: self?.rt });
        try {
            const { names, setup } = this.params(f, sig.params);
            let body = `${setup}${this.body(f)}`;
            if (isAsync) body = `${self ? 'let this = self.clone(); ' : ''}std::result::Result::Ok(${this.shared(`async move { ${body} }`, (sig.ret as any).t)})`;
            const ps = [...(self ? ['&self'] : []), ...names.map((x, i) => `${x}: ${this.p(sig.params[i])}`)];
            return `${doc}pub fn ${ident(name)}${this.generics(sig.tps)}(${ps.join(', ')}) -> ${this.fallible(this.p(sig.ret))} {\n${body}\n}\n`;
        } finally { this.fn.pop(); }
    }

    private struct(info: ClassInfo, doc: string): string {
        const used = (t: RT): number[] => { const x = t as any; return t.k === 'param' ? [t.id] : [x.t, x.ret, x.a, x.b, ...(x.args ?? []), ...(x.params ?? [])].filter(y => y && typeof y === 'object').flatMap(used); };
        const seen = new Set(info.fields.flatMap(f => used(f.rt))), ghosts = info.tps.filter(p => !seen.has(p.id));
        const fs = info.fields.map(f => `pub ${ident(f.name)}: ${f.mutable ? `Rc<RefCell<${this.p(f.rt)}>>` : this.p(f.rt)},`);
        if (ghosts.length) fs.push(`unused_types: std::marker::PhantomData<(${ghosts.map(p => p.name + ',').join(' ')})>,`);
        return `${doc}#[derive(Clone)]\npub struct ${ident(info.name)}${this.generics(info.tps)} {\n${fs.join('\n')}\n}\n`;
    }

    private classItem(n: Node): string {
        const info = this.classInfo(`${this.file.rel}#${n.name.text}`, n), self: RT = { k: 'class', key: info.key, args: info.tps.map(p => ({ k: 'param', ...p })) };
        let methods = '', statics = '';
        const ctor = n.members.find((m: Node) => m.kind === K.Constructor && m.body);
        methods += this.constructorItem(info, ctor);
        for (const m of n.members) {
            const isStatic = (m.modifiers ?? []).some((x: Node) => x.kind === K.StaticKeyword);
            if (m.kind === K.Constructor || m.kind === K.PropertyDeclaration && !isStatic || m.kind === K.MethodDeclaration && !m.body || m.kind === K.SemicolonClassElement) continue;
            const item = this.attempt(m, () => m.kind === K.MethodDeclaration ? this.functionItem(this.memberName(m), m, this.comments(m), isStatic ? undefined : { rt: self }) : this.no(m, K[m.kind]));
            if (isStatic) statics += item + '\n'; else methods += item + '\n';
        }
        const g = this.generics(info.tps), a = this.generics(info.tps, false);
        const units = info.tps.length ? `<${info.tps.map(() => '()').join(', ')}>` : '';
        return this.struct(info, this.comments(n)) + `\nimpl${g} ${ident(info.name)}${a} {\n${methods}}\n` + (statics ? `\nimpl ${ident(info.name)}${units} {\n${statics}}\n` : '');
    }

    private constructorItem(info: ClassInfo, c: Node | undefined): string {
        this.fn.push({ ret: UNIT, isAsync: false, thisName: 'this', ctor: info });
        try {
            const rts = c ? this.paramTypes(c) : [];
            const { names, setup } = c ? this.params(c, rts) : { names: [], setup: '' };
            let body = setup;
            for (const f of info.fields) {
                const p = c?.parameters.find((x: Node) => x.name.text === f.name && (x.modifiers ?? []).length);
                const d = info.node.members.find((m: Node) => m.kind === K.PropertyDeclaration && m.name.text === f.name);
                const init = p ? `${ident(f.name)}.clone()` : d?.initializer ? this.want(d.initializer, f.rt) : f.rt.k === 'opt' ? 'None' : undefined;
                body += `let mut this_${f.name}: ${this.p(f.rt)}${init ? ` = ${init}` : ''};\n`;
            }
            if (c) body += this.block(c.body.statements, c);
            const fs = info.fields.map(f => `${ident(f.name)}: ${f.mutable ? `Rc::new(RefCell::new(this_${f.name}))` : `this_${f.name}`}`);
            if (this.struct(info, '').includes('unused_types:')) fs.push('unused_types: std::marker::PhantomData');
            return `${c ? this.comments(c) : ''}pub fn new(${names.map((x: string, i: number) => `${x}: ${this.p(rts[i])}`).join(', ')}) -> ${this.fallible('Self')} {\n${body}\nstd::result::Result::Ok(Self { ${fs.join(', ')} })\n}\n\n`;
        } finally { this.fn.pop(); }
    }

    private enumItem(info: EnumInfo, n: Node): string {
        const g = this.generics(info.tps), a = this.generics(info.tps, false), first = this.classes.get((info.members[0].rt as any).key)!;
        let methods = '';
        for (const m of first.node?.members ?? []) {
            if (m.kind !== K.MethodDeclaration || !m.body || (m.modifiers ?? []).some((x: Node) => x.kind === K.StaticKeyword)) continue;
            const name = this.memberName(m), hit = this.method({ k: 'enum', key: info.key, args: info.tps.map(p => ({ k: 'param', ...p })) }, name, n);
            if (!hit) continue;
            const ps = hit.sig.params.map((p, i) => `a${i}: ${this.p(p)}`), call = `${ident(name)}(${hit.sig.params.map((_p, i) => `a${i}`).join(', ')})`;
            methods += `pub fn ${ident(name)}${this.generics(hit.sig.tps)}(&self${ps.map(p => ', ' + p).join('')}) -> ${this.fallible(this.p(hit.sig.ret))} {\nmatch self { ${info.members.map(v => `${ident(info.name)}::${ident(v.variant)}(v) => v.${call}`).join(', ')} }\n}\n\n`;
        }
        return `${this.comments(n)}#[derive(Clone)]\npub enum ${ident(info.name)}${g} {\n${info.members.map(v => `${ident(v.variant)}(${this.p(v.rt)}),`).join('\n')}\n}\n\nimpl${g} ${ident(info.name)}${a} {\n${methods}}\n`;
    }

    private topLevel(s: Node): string {
        const doc = this.comments(s);
        switch (s.kind) {
        case K.ImportDeclaration: return '';
        case K.ExportDeclaration: {
            const from = s.moduleSpecifier && this.source(s.moduleSpecifier.text);
            if (!s.exportClause) return from ? `pub use crate::${from}::*;\n` : this.no(s, 'export everything');
            if (s.exportClause.kind !== K.NamedExports) return this.no(s, 'export as a namespace');
            return s.exportClause.elements.map((e: Node) => {
                const it = this.global(e.name);
                if (!it) return this.no(e, 'export');
                if (!this.printed(it)) return '';
                if (it.module === this.file.module && it.name === e.name.text) return '';
                return this.reexport(it, e.name.text);
            }).filter(Boolean).join('\n') + '\n';
        }
        case K.ExportAssignment: {
            if (s.isExportEquals) return this.no(s, 'export =');
            if (s.expression.kind === K.Identifier) { const it = this.global(s.expression); return it ? this.reexport(it, 'default') + '\n' : this.no(s, 'default export'); }
            return this.moduleValue(this.items.get(`${this.file.rel}#default`)!, s.expression, doc);
        }
        case K.EmptyStatement: return '';
        case K.EnumDeclaration: {
            if (!s.members.every((m: Node) => m.initializer?.kind === K.StringLiteral)) return this.no(s, 'enum');
            return `${doc}pub mod ${ident(s.name.text)} {\n${s.members.map((m: Node) => `pub const ${ident(this.memberName(m))}: &str = ${str(m.initializer.text)};`).join('\n')}\n}\n`;
        }
        case K.ExpressionStatement:
            if (s.expression.kind === K.StringLiteral) return '';
            if (this.expando(s)) return this.moduleValue(this.items.get(`${this.file.rel}#${s.expression.left.expression.text}.${s.expression.left.name.text}`)!, s.expression.right, doc);
            break;
        case K.ClassDeclaration: return this.classItem(s);
        case K.InterfaceDeclaration: return this.struct(this.classInfo(`${this.file.rel}#${s.name.text}`, s), doc);
        case K.TypeAliasDeclaration: {
            const e = this.enumInfo(`${this.file.rel}#${s.name.text}`, s);
            if (e) return this.enumItem(e, s);
            if (s.type.kind === K.TypeLiteral) return this.struct(this.classInfo(`${this.file.rel}#${s.name.text}`, s), doc);
            return this.aliasItem(s, doc);
        }
        case K.FunctionDeclaration: {
            const os = this.overloads.get(`${this.file.rel}#${s.name.text}`);
            if (!s.body) return '';
            if (!os) return this.functionItem(s.name.text, s, doc);
            // TypeScript checks callers against the overloads, so each is a function of its own with the one body
            const it = this.items.get(`${this.file.rel}#${s.name.text}`)!;
            return os.map((o, i) => this.attempt(o, () => this.functionItem(overloadName(s.name.text, i), s, this.comments(o), undefined, this.overload(it, i, o)))).join('\n');
        }
        case K.ModuleDeclaration: {
            const key = `${this.file.rel}#${s.name.text}`, host = this.enums.get(key) ?? (this.items.get(key)?.kind === 'class' ? this.classInfo(key, s) : this.enumInfo(key, s));
            if (!host) return this.no(s, 'namespace');
            const fs = s.body.statements.map((f: Node) => this.attempt(f, () => f.kind === K.FunctionDeclaration && f.body ? this.functionItem(f.name.text, f, this.comments(f)) : this.no(f, 'namespace member'))).join('\n');
            return fs.trim() ? `${doc}impl ${ident(host.name)}${host.tps.length ? `<${host.tps.map(() => '()').join(', ')}>` : ''} {\n${fs}}\n` : '';
        }
        case K.VariableStatement: return s.declarationList.declarations.map((d: Node) => {
            if (d.name.kind !== K.Identifier) this.no(d, 'destructuring');
            if (d.initializer && this.isFn(d.initializer)) return this.functionItem(d.name.text, d.initializer, doc);
            const it = this.items.get(`${this.file.rel}#${d.name.text}`);
            if (it?.kind !== 'value') return this.no(d, 'module variable');
            return this.moduleValue(it, d.initializer, doc);
        }).join('\n');
        }
        return this.no(s, K[s.kind]);
    }

    /** Whether a type alias is written out under its own name. */
    private printed(it: Item): boolean { return it.kind !== 'alias' || !this.unnamed.has(it.key); }
    private unnamed = new Set<string>();
    private source(spec: string): string | undefined {
        const at = this.file.rel.split('/').slice(0, -1).concat(spec.split('/')).reduce<string[]>((o, p) => { if (p === '..') o.pop(); else if (p !== '.' && p) o.push(p); return o; }, []).join('/').replace(/\.[cm]?js$/, '');
        const f = this.files.find(x => x.rel.replace(/\.[cm]?ts$/, '') === at || x.rel === `${at}/index.ts`);
        return f && moduleOf(f.rel);
    }
    private reexport(it: Item, as: string): string {
        const n = this.overloads.get(it.key)?.length ?? 1;
        return Array.from({ length: n }, (_x, i) => `pub use crate::${it.module}::${ident(overloadName(it.name, i))}${as === it.name ? '' : ` as ${ident(overloadName(as, i))}`};`).join('\n');
    }
    private aliasItem(s: Node, doc: string): string {
        const key = `${this.file.rel}#${s.name.text}`;
        let t: RT;
        try { t = this.rt(this.ck.getTypeAtLocation(s.name), s); } catch (e) { this.unnamed.add(key); if (e instanceof Unsupported) return ''; throw e; }
        const text = this.p(t), tps = this.typeParams(s).filter(p => new RegExp(`\\b${p.name}\\b`).test(text));
        return `${doc}pub type ${ident(s.name.text)}${this.generics(tps, false)} = ${text};\n`;
    }
    /** A module's value: made once for each thread, when something first reads it. */
    private moduleValue(it: Item, value: Node | undefined, doc: string): string {
        const rt = this.valueRt(it), cell = this.isVariable(it);
        this.fn.push({ ret: rt, isAsync: false, thisName: 'this' });
        try {
            let v = value ? this.want(value, rt) : rt.k === 'opt' ? 'None' : this.no(it.node, 'module variable without a value');
            if (/\?|return std::result/.test(v)) v = `(|| -> ${this.fallible(this.p(rt))} { std::result::Result::Ok(${v}) })().unwrap_or_else(|_| panic!("${it.rel} threw while it was loading"))`;
            const t = cell ? `Rc<RefCell<${this.p(rt)}>>` : this.p(rt);
            return `${doc.replace(/^\/\/\//gm, '//')}thread_local! {\npub static ${ident(it.name.replace('.', '_'))}: ${t} = ${cell ? `Rc::new(RefCell::new(${v}))` : v};\n}\n`;
        } finally { this.fn.pop(); }
    }
    /** The statements at the top of a file, run once. */
    private moduleCode(sf: Node): string {
        const ss = sf.statements.filter((x: Node) => this.isCode(x));
        if (!ss.length) return '';
        this.loading = true; this.fn.push({ ret: UNIT, isAsync: false, thisName: 'this' });
        try {
            const body = ss.map((x: Node) => this.attempt(x, () => this.statement(x, sf))).join('\n');
            return `thread_local! { static LOADED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }\n/// Runs the statements at the top of the file, the first time one of its values is read.\npub fn module_code() {\nif LOADED.with(|l| l.replace(true)) { return; }\n(|| -> ${this.fallible('()')} {\n${body}\nstd::result::Result::Ok(())\n})().unwrap_or_else(|_| panic!("${this.file.rel} threw while it was loading"));\n}\n`;
        } finally { this.loading = false; this.fn.pop(); }
    }

    /** One source file as one Rust module. */
    print(rel: string): string {
        const f = this.files.find(x => x.rel === rel)!;
        this.file = { rel, sf: f.sf, module: moduleOf(rel) };
        this.uses = new Map(); this.env = new Map(); this.fn = []; this.loops = [];
        this.own = new Set([...this.items].filter(([k]) => k.startsWith(rel + '#')).map(([, v]) => v.name));
        const body = [...f.sf.statements].filter((s: Node) => !this.isCode(s)).map((s: Node) => this.attempt(s, () => this.topLevel(s))).concat(this.moduleCode(f.sf)).filter((x: string) => x.trim()).join('\n');
        return this.header(body) + body;
    }
    /** The structs object types are printed as, gathered from every file. Print it last. */
    shapes(): string {
        this.file = { rel: 'shapes', sf: { text: '' }, module: 'shapes' }; this.uses = new Map(); this.own = new Set();
        const body = [...this.classes.values()].filter(c => c.module === 'shapes').map(c => this.struct(c, `/// \`{ ${c.fields.map(f => f.name).join(', ')} }\`\n`)).join('\n');
        return body && this.header(body) + body;
    }
    private header(body: string): string {
        const has = (w: string) => new RegExp(`\\b${w}\\b`).test(body);
        const std = [has('Any') && 'use std::any::Any;', has('RefCell') && 'use std::cell::RefCell;', has('Rc') && 'use std::rc::Rc;'].filter(Boolean);
        const uses = [...this.uses].filter(([n, p]) => has(n.replace(/^r#/, '')) && !body.includes(`pub use ${p};`)).map(([, p]) => `use ${p};`).sort();
        return [...std, ...uses].join('\n') + (std.length || uses.length ? '\n\n' : '');
    }
}
