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
    | { k: 'either', a: RT, b: RT };                   // a union without a name

const STR: RT = { k: 'str' }, NUM: RT = { k: 'num' }, BOOL: RT = { k: 'bool' }, UNIT: RT = { k: 'unit' };
const ANY: RT = { k: 'any' }, NEVER: RT = { k: 'never' }, HOLE: RT = { k: 'hole' };

interface TypeParam { id: number, name: string, index?: number }
interface Field { name: string, rt: RT, mutable: boolean }
interface ClassInfo { key: string, name: string, module: string, tps: TypeParam[], kind: 'class' | 'interface' | 'shape', fields: Field[], node?: Node }
interface EnumInfo { key: string, name: string, module: string, tps: TypeParam[], members: { variant: string, rt: RT }[] }
interface Local { name: string, rt: RT, cell: boolean, declared: RT }
interface Ex { code: string, rt: RT, place?: boolean }
interface Fn { returns?: RT[], ret: RT, isAsync: boolean, thisName: string, thisRt?: RT, ctor?: ClassInfo }

const KEYWORDS = new Set(['as', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let',
    'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'static', 'struct', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while',
    'async', 'await', 'dyn', 'abstract', 'become', 'box', 'do', 'final', 'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try', 'gen']);
const ident = (s: string): string => {
    const r = s.replace(/\$/g, '_d_');
    return /^(self|Self|super|crate)$/.test(r) ? r + '_' : KEYWORDS.has(r) ? `r#${r}` : r;
};
const pascal = (s: string): string => s.replace(/(^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_m, _s, c) => c.toUpperCase());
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
    items = new Map<string, { name: string, module: string, node: Node, kind: string }>();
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

    constructor(private ck: Checker, private files: { rel: string, sf: Node }[], private pathOf: Map<string, string>) {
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
                if (!old || (kind !== 'namespace' && old.kind === 'namespace')) this.items.set(key, { name, module, node, kind });
            };
            if (s.kind === K.ClassDeclaration && s.name) add(s.name.text, s, 'class');
            else if (s.kind === K.InterfaceDeclaration) add(s.name.text, s, 'interface');
            else if (s.kind === K.TypeAliasDeclaration) add(s.name.text, s, 'alias');
            else if (s.kind === K.EnumDeclaration) add(s.name.text, s, 'enum');
            else if (s.kind === K.FunctionDeclaration && s.name && s.body) add(s.name.text, s, 'function');
            else if (s.kind === K.FunctionDeclaration && s.name) { const k = `${rel}#${s.name.text}`; this.overloads.set(k, [...(this.overloads.get(k) ?? []), s]); }
            else if (s.kind === K.ModuleDeclaration) add(s.name.text, s, 'namespace');
            else if (s.kind === K.VariableStatement) for (const d of s.declarationList.declarations) if (d.name.kind === K.Identifier) {
                add(d.name.text, d, d.initializer && this.isFn(d.initializer) ? 'function' : 'value');
            }
        }
    }

    private isFn(n: Node): boolean { return n.kind === K.ArrowFunction || n.kind === K.FunctionExpression; }

    /** Fields assigned outside their own constructor are shared cells, so every copy of the object sees the change. */
    private findMutatedFields(sf: Node): void {
        const visit = (n: Node, ctor: boolean) => {
            const inCtor = n.kind === K.Constructor || (ctor && !(n.kind === K.FunctionExpression || n.kind === K.ArrowFunction || n.kind === K.FunctionDeclaration));
            const target = n.kind === K.BinaryExpression && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment ? n.left
                : (n.kind === K.PrefixUnaryExpression || n.kind === K.PostfixUnaryExpression) && (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken) ? n.operand : undefined;
            if (target?.kind === K.PropertyAccessExpression && !(inCtor && target.expression.kind === K.ThisKeyword)) {
                const key = this.keyOf(this.ck.getTypeAtLocation(target.expression)?.getSymbol?.());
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
        const { node } = item, kind = node.kind === K.ClassDeclaration ? 'class' : 'interface';
        const info: ClassInfo = { key, name: item.name, module: item.module, tps: this.typeParams(node), kind, fields: [], node };
        this.classes.set(key, info);
        for (const h of node.heritageClauses ?? []) {
            if (h.token === K.ExtendsKeyword) this.no(h, 'extends');
        }
        const field = (name: string, t: Type, optional: boolean) => {
            const rt = this.rt(t, at);
            info.fields.push({ name, rt: optional && rt.k !== 'opt' ? { k: 'opt', t: rt } : rt, mutable: this.mutatedFields.has(`${key}.${name}`) });
        };
        for (const m of node.members) {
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
        const sym = t.getSymbol?.(), name = sym?.name, key = this.keyOf(sym);
        const args = (): RT[] => this.ck.getTypeArguments(t).map((a: Type) => this.rt(a, at));
        if (!key && sym && t.isTypeReference()) {
            if (name === 'Array' || name === 'ReadonlyArray') return { k: 'arr', t: args()[0] };
            if (name === 'Promise' || name === 'PromiseLike') return { k: 'promise', t: args()[0] };
        }
        if (key && this.items.has(key) && (t.isClassOrInterface() || t.isTypeReference())) {
            const info = this.classInfo(key, at);
            const all = info.tps.length ? args() : [];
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

    private fnRt(sig: any, at: Node): RT {
        const ps = sig.getParameters();
        if (sig.getTypeParameters().length) this.no(at, 'generic function type');
        return {
            k: 'fn', rest: sig.hasRestParameter, ret: this.rt(sig.getReturnType(), at), params: ps.map((p: Sym) => {
                const r = this.rt(this.ck.getTypeOfSymbol(p), at), d = p.valueDeclaration?.resolve();
                return d && (d.questionToken || d.initializer) && r.k !== 'opt' ? { k: 'opt', t: r } as RT : r;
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
        if (this.own.has(name) || (this.uses.has(name) && this.uses.get(name) !== full)) return full;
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
        if (to.k === 'any') return `(Rc::new(${code}) as Rc<dyn Any>)`;
        if (from.k === 'any') return to.k === 'unit' ? `{ let _ = ${code}; }` : `(*${code}.downcast::<${this.p(to)}>()?).clone()`;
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
    private head(t: RT): string { return t.k === 'class' || t.k === 'enum' ? t.key : t.k === 'param' ? `param:${t.name}` : t.k; }
    private heads(t: RT): string[] { return t.k === 'enum' || t.k === 'either' ? [this.head(t), ...this.variants(t).flatMap(v => this.heads(v.rt))] : [this.head(t)]; }
    private copy(t: RT): boolean { return t.k === 'num' || t.k === 'bool' || t.k === 'unit'; }
    private owned(e: Ex): string { return e.place && !this.copy(e.rt) ? `${e.code}.clone()` : e.code; }
    private val(e: Ex): Ex { return { code: this.owned(e), rt: e.rt }; }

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
                const t = this.rt(this.ck.getTypeAtLocation(n), n), e = this.val(this.ex(n.expression, t));
                return { code: this.to(e, t, n), rt: t };
            }
            case K.NonNullExpression: { const e = this.val(this.ex(n.expression)); return e.rt.k === 'opt' ? { code: `${e.code}.unwrap()`, rt: e.rt.t } : e; }
            case K.ArrowFunction: case K.FunctionExpression: return this.closure(n, want);
            case K.ConditionalExpression: {
                const t = this.settled(want) ? want : this.rt(this.ck.getTypeAtLocation(n), n);
                return { code: `if ${this.cond(n.condition)} { ${this.want(n.whenTrue, t)} } else { ${this.want(n.whenFalse, t)} }`, rt: t };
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
                return this.no(n, 'unary operator');
            case K.BinaryExpression: return this.binary(n, want);
            case K.AwaitExpression: return this.awaited(this.val(this.ex(n.expression, want.k === 'hole' ? HOLE : { k: 'promise', t: want })), n);
            case K.TypeOfExpression: return this.no(n, 'typeof as a value');
        }
        return this.no(n, K[n.kind]);
    }

    private settled(t: RT): boolean { return !this.hasHole(t) && t.k !== 'any'; }
    private braces(s: string): string { return s.replace(/[{}]/g, c => c + c); }

    private identifier(n: Node, want: RT): Ex {
        if (n.text === 'undefined') return { code: '()', rt: UNIT };
        const l = this.local(n);
        if (l) {
            const e: Ex = l.cell ? { code: `${l.name}.borrow().clone()`, rt: l.rt } : { code: l.name, rt: l.rt, place: true };
            return this.narrow(e, this.ck.getTypeAtLocation(n), n);
        }
        const it = this.global(n);
        if (it?.kind === 'value') return { code: `${this.item(it.name, it.module)}.with(|v| v.clone())`, rt: this.valueRt(it.node) };
        if (it?.kind === 'function') return this.functionValue(it, n, want);
        return this.no(n, 'name');
    }

    private global(n: Node): { name: string, module: string, node: Node, kind: string } | undefined {
        let s = this.ck.getSymbolAtLocation(n);
        if (s && (s.flags & SF.Alias)) s = this.ck.getAliasedSymbol(s);
        const key = this.keyOf(s);
        return key ? this.items.get(key) : undefined;
    }
    private valueRt(d: Node): RT { return this.rt(this.ck.getTypeAtLocation(d), d); }

    /** A declared function used as a value: wrapped so its type parameters and arguments match what is wanted. */
    private functionValue(it: { name: string, module: string, node: Node }, n: Node, want: RT): Ex {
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
        if (n.questionDotToken) this.no(n, 'optional chaining');
        const f = this.fn.at(-1);
        if (n.expression.kind === K.ThisKeyword && f?.ctor) {
            const fl = f.ctor.fields.find(x => x.name === name);
            if (fl) return this.narrow({ code: `this_${name}`, rt: fl.rt, place: true }, this.ck.getTypeAtLocation(n), n);
        }
        const path = n.getText(this.file.sf);
        if (/^process\.env\.\w+$/.test(path) && this.inLib(this.ck.getSymbolAtLocation(n.expression.expression))) return { code: `std::env::var(${str(name)}).ok()`, rt: { k: 'opt', t: STR } };
        if (name === 'stack' && n.expression.kind === K.NewExpression && n.expression.expression.text === 'Error') {
            return { code: 'Some(std::backtrace::Backtrace::force_capture().to_string())', rt: { k: 'opt', t: STR } };
        }
        const o = this.ex(n.expression);
        const read = this.field(o, name, n);
        if (read) return this.narrow(read, this.ck.getTypeAtLocation(n), n);
        if (name === 'length' && o.rt.k === 'arr') return { code: `(${o.code}.borrow().len() as f64)`, rt: NUM };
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
        if (o.rt.k !== 'arr') this.no(n, `index into ${this.p(o.rt)}`);
        return this.no(n, 'array index, which may be past the end');
    }

    private objectLiteral(n: Node, want: RT): Ex {
        const names: string[] = n.properties.map((p: Node) => p.kind === K.PropertyAssignment || p.kind === K.ShorthandPropertyAssignment ? this.memberName(p) : this.no(p, 'object literal member'));
        const value = (p: Node): Node => p.kind === K.ShorthandPropertyAssignment ? p.name : p.initializer;
        const fit = (t: RT): t is RT & { k: 'class' } => t.k === 'class' && this.classes.get(t.key)!.kind !== 'class' && names.every(x => this.classes.get(t.key)!.fields.some(fl => fl.name === x))
            && this.classes.get(t.key)!.fields.every(fl => fl.rt.k === 'opt' || names.includes(fl.name) || this.classes.get(t.key)!.kind === 'shape' && (t as any).args[this.classes.get(t.key)!.fields.indexOf(fl)].k === 'opt');
        let t = want.k === 'opt' ? want.t : want;
        if (t.k === 'either') {
            const own = this.shape(names, n.properties.map((p: Node) => this.rt(this.ck.getTypeAtLocation(value(p)), p)), n), vs = this.variants(t).map(v => v.rt);
            t = vs.find(v => this.same(v, own)) ?? vs.find(fit) ?? t;
        }
        if (!fit(t)) t = this.shape(names, n.properties.map((p: Node) => {
            const s = this.rt(this.ck.getTypeAtLocation(value(p)), p), l = value(p).kind === K.Identifier && this.local(value(p));
            return l ? this.narrow({ code: '', rt: l.rt }, this.ck.getTypeAtLocation(value(p)), p).rt : s;
        }), n);
        if (t.k !== 'class') this.no(n, 'object literal');
        const info = this.classes.get(t.key)!, m = new Map(info.tps.map((p, i) => [p.id, (t as any).args[i]]));
        const fs = info.fields.map(fl => {
            const rt = this.subst(fl.rt, m), p = n.properties[names.indexOf(fl.name)];
            const code = p ? this.want(value(p), rt) : 'None';
            return `${ident(fl.name)}: ${fl.mutable ? `Rc::new(RefCell::new(${code}))` : code}`;
        });
        return { code: `${this.item(info.name, info.module)} { ${fs.join(', ')} }`, rt: t };
    }

    private text(n: Node): string {
        const e = this.val(this.ex(n));
        if (e.rt.k === 'str' || e.rt.k === 'bool') return e.code;
        return this.no(n, `${this.p(e.rt)} as text`);
    }

    /** JavaScript truth of an expression. */
    private cond(n: Node): string {
        if (n.kind === K.ParenthesizedExpression) return `(${this.cond(n.expression)})`;
        if (n.kind === K.BinaryExpression && (n.operatorToken.kind === K.AmpersandAmpersandToken || n.operatorToken.kind === K.BarBarToken)) {
            return `(${this.cond(n.left)} ${n.operatorToken.kind === K.BarBarToken ? '||' : '&&'} ${this.cond(n.right)})`;
        }
        const e = this.ex(n);
        return this.truthy(e, n);
    }
    private truthy(e: Ex, n: Node): string {
        switch (e.rt.k) {
            case 'bool': return e.code;
            case 'num': return `{ let n = ${e.code}; n != 0.0 && !n.is_nan() }`;
            case 'str': return `!${e.code}.is_empty()`;
            case 'unit': return 'false';
            case 'fn': case 'arr': case 'class': case 'enum': case 'promise': return 'true';
            case 'opt': return ['fn', 'arr', 'class', 'enum', 'promise'].includes(e.rt.t.k) ? `${e.code}.is_some()` : `${e.code}.as_ref().is_some_and(|v| ${this.truthy({ code: 'v', rt: e.rt.t }, n)})`;
        }
        return this.no(n, `truth of ${this.p(e.rt)}`);
    }

    private binary(n: Node, want: RT): Ex {
        const op = n.operatorToken.kind, [l, r] = [n.left, n.right];
        if (op === K.AmpersandAmpersandToken || op === K.BarBarToken) {
            if (this.rt(this.ck.getTypeAtLocation(n), n).k === 'bool') return { code: this.cond(n), rt: BOOL };
            return this.no(n, 'operator on values that are not booleans');
        }
        if (op === K.QuestionQuestionToken) {
            const a = this.val(this.ex(l));
            if (a.rt.k !== 'opt') return a;
            return { code: `match ${a.code} { Some(v) => v, None => ${this.want(r, a.rt.t)} }`, rt: a.rt.t };
        }
        if (op === K.EqualsToken) return { code: this.assign(l, r), rt: UNIT };
        if (op === K.InstanceOfKeyword) return { code: this.instanceOf(n), rt: BOOL };
        if ([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken].includes(op)) {
            const not = op === K.ExclamationEqualsEqualsToken || op === K.ExclamationEqualsToken, strict = op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken;
            return { code: this.equal(l, r, not ? '!=' : '==', strict, n), rt: BOOL };
        }
        const a = this.val(this.ex(l)), b = this.val(this.ex(r));
        if (op === K.PlusToken && a.rt.k === 'str' && b.rt.k === 'str') return { code: `format!("{}{}", ${a.code}, ${b.code})`, rt: STR };
        const sign = new Map<number, string>([[K.PlusToken, '+'], [K.MinusToken, '-'], [K.AsteriskToken, '*'], [K.SlashToken, '/'], [K.PercentToken, '%']]).get(op);
        const order = new Map<number, string>([[K.LessThanToken, '<'], [K.LessThanEqualsToken, '<='], [K.GreaterThanToken, '>'], [K.GreaterThanEqualsToken, '>=']]).get(op);
        if (a.rt.k === 'num' && b.rt.k === 'num' && (sign || order)) return { code: `(${a.code} ${sign ?? order} ${b.code})`, rt: sign ? NUM : BOOL };
        return this.no(n, `operator on ${this.p(a.rt)} and ${this.p(b.rt)}`);
    }

    private equal(l: Node, r: Node, op: string, strict: boolean, n: Node): string {
        if (l.kind === K.TypeOfExpression && r.kind === K.StringLiteral) {
            const s = l.expression.kind === K.Identifier && this.ck.getSymbolAtLocation(l.expression);
            // the translated program plays the part of Node, where `process` is an object
            if (l.expression.text === 'process' && this.inLib(s)) return String((r.text === 'object') === (op === '=='));
            const e = this.ex(l.expression), is = new Map<string, string[]>([['string', ['str']], ['number', ['num']], ['boolean', ['bool']], ['function', ['fn']], ['undefined', ['unit']]]).get(r.text);
            if (!is || e.rt.k === 'any' || e.rt.k === 'either' || e.rt.k === 'param') return this.no(n, 'typeof');
            if (e.rt.k === 'opt') return r.text === 'undefined' ? `${e.code}.is_${op === '==' ? 'none' : 'some'}()` : is.includes(e.rt.t.k) ? `${e.code}.is_${op === '==' ? 'some' : 'none'}()` : this.no(n, 'typeof');
            return String(is.includes(e.rt.k) === (op === '=='));
        }
        const a = this.ex(l), b = this.ex(r);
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

    private assign(l: Node, r: Node): string {
        if (l.kind === K.Identifier) {
            const v = this.local(l);
            if (!v) this.no(l, 'assignment');
            return v.cell ? `{ let v = ${this.want(r, v.rt)}; *${v.name}.borrow_mut() = v; }` : `${v.name} = ${this.want(r, v.rt)}`;
        }
        if (l.kind === K.PropertyAccessExpression) {
            const f = this.fn.at(-1)!, name = l.name.text;
            if (l.expression.kind === K.ThisKeyword && f.ctor) {
                const fl = f.ctor.fields.find(x => x.name === name);
                if (fl) return `this_${name} = ${this.want(r, fl.rt)}`;
            }
            const o = this.ex(l.expression), read = this.field(o, name, l);
            if (read && o.rt.k === 'class') return `{ let v = ${this.want(r, read.rt)}; *${o.code}.${ident(name)}.borrow_mut() = v; }`;
        }
        return this.no(l, 'assignment');
    }

    // ---- functions and calls --------------------------------------------------------------------------------------

    private signature(d: Node, at: Node, withReturn = true): { tps: TypeParam[], params: RT[], ret: RT, rest: boolean } {
        const f = d.kind === K.VariableDeclaration ? d.initializer : d;
        const sig = this.ck.getSignatureFromDeclaration(f);
        const params = f.parameters.map((p: Node) => {
            const r = this.rt(this.ck.getTypeAtLocation(p), p);
            return (p.questionToken || p.initializer) && r.k !== 'opt' ? { k: 'opt', t: r } as RT : r;
        });
        return { tps: this.typeParams(f), params, ret: withReturn ? this.rt(sig.getReturnType(), at) : HOLE, rest: f.parameters.some((p: Node) => p.dotDotDotToken) };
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
        if (n.questionDotToken) this.no(n, 'optional call');
        if (c.kind === K.Identifier && !this.local(c)) {
            const it = this.global(c);
            if (it?.kind === 'function') {
                const os = this.overloads.get([...this.items].find(([, v]) => v === it)![0]), d = os && this.ck.getResolvedSignature(n).declaration?.resolve();
                if (os) return this.no(n, `call of an overloaded function (${os.findIndex(o => o.pos === d?.pos) + 1})`);
                const r = this.args(this.signature(it.node, n), n, want, new Map());
                return { code: `${this.item(it.name, it.module)}${this.turbofish(r.targs)}(${r.args.join(', ')})?`, rt: r.ret };
            }
        }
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
                const key = [...this.items].find(([, v]) => v === it)![0];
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
        if (!it || it.kind !== 'class') return this.no(n, 'new');
        const key = [...this.items].find(([, v]) => v === it)![0], info = this.classInfo(key, n);
        const ctor = info.node.members.find((m: Node) => m.kind === K.Constructor && m.body);
        const ret: RT = { k: 'class', key, args: info.tps.map(p => ({ k: 'param', ...p })) };
        const params = (ctor?.parameters ?? []).map((p: Node) => { const r = this.rt(this.ck.getTypeAtLocation(p), p); return (p.questionToken || p.initializer) && r.k !== 'opt' ? { k: 'opt', t: r } as RT : r; });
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
        return this.block(f.body.statements, f) + (this.ends(f.body.statements) ? '' : fn.ret.k === 'unit' ? '\nstd::result::Result::Ok(())' : fn.ret.k === 'opt' ? '\nstd::result::Result::Ok(None)' : '');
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
        if (o.rt.k === 'arr') {
            const t = o.rt.t, list = `${o.code}.borrow()`;
            if (name === 'join' && t.k === 'str') return { code: `${list}.join(${a[0] ? `&${this.want(a[0], STR)}` : '","'})`, rt: STR };
            if (name === 'concat' && a.length === 1) {
                // TypeScript's element type decides: an argument typed as an array is joined, anything else is added
                const e = this.val(this.ex(a[0]));
                const add = e.rt.k === 'arr' && this.same(e.rt.t, t) ? `l.extend(${e.code}.borrow().iter().cloned());` : `l.push(${this.to(e, t, n)});`;
                return { code: `{ let mut l = ${list}.clone(); ${add} Rc::new(RefCell::new(l)) }`, rt: o.rt };
            }
            if (name === 'push' && a.length === 1) return { code: `{ let v = ${this.want(a[0], t)}; let mut l = ${o.code}.borrow_mut(); l.push(v); l.len() as f64 }`, rt: NUM };
            if (name === 'reduce' && a.length === 2) {
                const acc = this.settled(want) ? want : this.val(this.ex(a[1])).rt;
                const f = this.ex(a[0], { k: 'fn', params: [acc, t], ret: acc, rest: false });
                if (f.rt.k !== 'fn' || f.rt.params.length !== 2) return undefined;
                return { code: `{ let f = ${this.owned(f)}; let list = ${list}.clone(); let mut acc = ${this.want(a[1], acc)}; for v in list { acc = f(acc, v)?; } acc }`, rt: acc };
            }
            if (name === 'map' && a.length === 1) {
                const r = want.k === 'arr' ? want.t : HOLE, f = this.ex(a[0], { k: 'fn', params: [t], ret: r, rest: false });
                if (f.rt.k !== 'fn' || f.rt.params.length > 1) return undefined;
                return { code: `{ let f = ${this.owned(f)}; let list = ${list}.clone(); let mut out = Vec::new(); for v in list { out.push(f(${f.rt.params.length ? 'v' : ''})?); } Rc::new(RefCell::new(out)) }`, rt: { k: 'arr', t: f.rt.ret } };
            }
        }
        return undefined;
    }

    private then(n: Node, p: Ex, ok: Node | undefined, bad: Node | undefined, want: RT): Ex {
        const t = (p.rt as any).t as RT, goal = want.k === 'promise' && this.settled(want.t) ? want.t : undefined;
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
        const arms = `std::result::Result::Ok(v) => ${f ? run(f, 'v', t, 'on_ok', through) : through}, std::result::Result::Err(e) => ${g ? run(g, 'e', ANY, 'on_err', 'std::result::Result::Err(e)') : 'std::result::Result::Err(e)'}`;
        return { code: `{ let p = ${p.code}; ${f ? `let on_ok = ${f.code};` : ''} ${g ? `let on_err = ${g.code};` : ''} ${this.shared(`async move { match p.await { ${arms} } }`, out)} }`, rt: { k: 'promise', t: out } };
    }

    // ---- statements -----------------------------------------------------------------------------------------------

    private block(ss: Node[], scope: Node): string { return ss.map(s => this.comments(s) + this.statement(s, scope)).join('\n'); }

    private statement(s: Node, scope: Node): string {
        const fn = this.fn.at(-1)!;
        switch (s.kind) {
            case K.Block: return `{ ${this.block(s.statements, scope)} }`;
            case K.EmptyStatement: return '';
            case K.ExpressionStatement: {
                if (s.expression.kind === K.StringLiteral) return '';
                const e = this.ex(s.expression);
                return e.rt.k === 'unit' ? `${e.code};` : `let _ = ${e.code};`;
            }
            case K.ReturnStatement:
                if (!s.expression) return `return std::result::Result::Ok(${fn.ret.k === 'opt' ? 'None' : '()'});`;
                return `return std::result::Result::Ok(${this.returned(s.expression, fn)});`;
            case K.ThrowStatement: return `return std::result::Result::Err(${this.want(s.expression, ANY)});`;
            case K.IfStatement: {
                const c = this.cond(s.expression);
                if (c === 'true') return this.arm(s.thenStatement, scope);
                if (c === 'false') return s.elseStatement ? this.arm(s.elseStatement, scope) : '';
                const yes = this.arm(s.thenStatement, scope), list = this.emptyIfNot(s.expression), was = list && { ...list };
                if (list) { list.rt = { k: 'arr', t: NEVER }; list.name = 'Rc::new(RefCell::new(Vec::<std::convert::Infallible>::new()))'; }
                try { return `if ${c} { ${yes} }` + (s.elseStatement ? ` else { ${this.arm(s.elseStatement, scope)} }` : ''); } finally { if (list) Object.assign(list, was); }
            }
            case K.VariableStatement: return s.declarationList.declarations.map((d: Node) => this.variable(d, scope)).join('\n');
            case K.TryStatement: return this.tryStatement(s, scope);
        }
        return this.no(s, K[s.kind]);
    }
    private arm(s: Node, scope: Node): string { return s.kind === K.Block ? this.block(s.statements, scope) : this.statement(s, scope); }

    private variable(d: Node, scope: Node): string {
        if (d.name.kind !== K.Identifier) this.no(d, 'destructuring');
        const sym = this.ck.getSymbolAtLocation(d.name), name = ident(d.name.text), r = this.refs(sym, scope);
        let rt: RT = d.type ? this.rt(this.ck.getTypeFromTypeNode(d.type), d) : HOLE, code = '';
        if (d.initializer) {
            const e = this.val(this.ex(d.initializer, rt));
            if (rt.k === 'hole') rt = e.rt;
            code = this.to(e, rt, d);
        } else {
            if (rt.k === 'hole') rt = this.rt(this.ck.getTypeAtLocation(d), d);
            if (rt.k === 'opt') code = 'None';
        }
        const cell = r.assigned && r.captured;
        this.env.set(sym.id, { name, rt, cell, declared: rt });
        if (cell) return code ? `let ${name}: Rc<RefCell<${this.p(rt)}>> = Rc::new(RefCell::new(${code}));` : this.no(d, 'shared variable without a value');
        return `let ${r.assigned && code ? 'mut ' : ''}${name}: ${this.p(rt)}${code ? ` = ${code}` : ''};`;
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
        return `let attempt: ${this.fallible(flow)} = ${run};\nmatch attempt {\n${done}\nstd::result::Result::Err(${name}) => { ${this.block(s.catchClause.block.statements, scope)} }\n}`;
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

    private functionItem(name: string, f: Node, doc: string, self?: { rt: RT }, overload?: Node): string {
        const sig = this.signature(overload ?? f, f, !overload);
        if (overload) {
            // the body may return something other than the overload says; what it returns is what callers get
            const seen: RT[] = [];
            this.fn.push({ ret: HOLE, isAsync: false, thisName: 'self', returns: seen });
            try { this.params(f, sig.params); this.body(f); } finally { this.fn.pop(); }
            const kinds = seen.filter((r, i) => seen.findIndex(x => this.same(x, r)) === i);
            sig.ret = kinds.length ? this.eitherOf(kinds) : UNIT;
        }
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
            const rts = (c?.parameters ?? []).map((p: Node) => { const r = this.rt(this.ck.getTypeAtLocation(p), p); return (p.questionToken || p.initializer) && r.k !== 'opt' ? { k: 'opt', t: r } as RT : r; });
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
        for (const m of first.node.members) {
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
                if (!s.moduleSpecifier) return this.no(s, 'export list');
                if (!s.exportClause || s.exportClause.kind !== K.NamedExports) return this.no(s, 'export everything');
                return s.exportClause.elements.map((e: Node) => {
                    const it = this.global(e.name);
                    if (!it) return this.no(e, 'export');
                    const n = this.overloads.get([...this.items].find(([, v]) => v === it)![0])?.length ?? 1;
                    return Array.from({ length: n }, (_x, i) => `pub use crate::${it.module}::${ident(overloadName(it.name, i))}${e.name.text === it.name ? '' : ` as ${ident(overloadName(e.name.text, i))}`};`).join('\n');
                }).join('\n') + '\n';
            }
            case K.ClassDeclaration: return this.classItem(s);
            case K.InterfaceDeclaration: return this.struct(this.classInfo(`${this.file.rel}#${s.name.text}`, s), doc);
            case K.TypeAliasDeclaration: {
                const e = this.enumInfo(`${this.file.rel}#${s.name.text}`, s);
                if (e) return this.enumItem(e, s);
                // a type computed from other types has no run-time existence; its uses are printed as what they come to
                return '';
            }
            case K.FunctionDeclaration: {
                const os = this.overloads.get(`${this.file.rel}#${s.name.text}`);
                if (!s.body) return '';
                if (!os) return this.functionItem(s.name.text, s, doc);
                // TypeScript checks callers against the overloads, so each is a function of its own with the one body
                return os.map((o, i) => this.attempt(o, () => this.functionItem(overloadName(s.name.text, i), s, this.comments(o), undefined, o))).join('\n');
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
                if (!d.initializer || this.items.get(`${this.file.rel}#${d.name.text}`)?.kind !== 'value') return this.no(d, 'module variable');
                const rt = this.valueRt(d);
                this.fn.push({ ret: rt, isAsync: false, thisName: 'this' });
                try {
                    const v = this.want(d.initializer, rt);
                    if (v.includes('?')) this.no(d, 'module value that runs code which can throw');
                    return `${doc}thread_local! {\npub static ${ident(d.name.text)}: ${this.p(rt)} = ${v};\n}\n`;
                } finally { this.fn.pop(); }
            }).join('\n');
        }
        return this.no(s, K[s.kind]);
    }

    /** One source file as one Rust module. */
    print(rel: string): string {
        const f = this.files.find(x => x.rel === rel)!;
        this.file = { rel, sf: f.sf, module: moduleOf(rel) };
        this.uses = new Map(); this.env = new Map(); this.fn = []; this.tmp = 0;
        this.own = new Set([...this.items].filter(([k]) => k.startsWith(rel + '#')).map(([, v]) => v.name));
        const body = f.sf.statements.map((s: Node) => this.attempt(s, () => this.topLevel(s))).filter((x: string) => x.trim()).join('\n');
        return this.header(body) + body;
    }
    /** The structs object types are printed as, gathered from every file. Print it last. */
    shapes(): string {
        this.file = { rel: 'shapes', sf: { text: '' }, module: 'shapes' }; this.uses = new Map(); this.own = new Set();
        const body = [...this.classes.values()].filter(c => c.kind === 'shape').map(c => this.struct(c, `/// \`{ ${c.fields.map(f => f.name).join(', ')} }\`\n`)).join('\n');
        return body && this.header(body) + body;
    }
    private header(body: string): string {
        const has = (w: string) => new RegExp(`\\b${w}\\b`).test(body);
        const std = [has('Any') && 'use std::any::Any;', has('RefCell') && 'use std::cell::RefCell;', has('Rc') && 'use std::rc::Rc;'].filter(Boolean);
        const uses = [...this.uses].filter(([n]) => has(n)).map(([, p]) => `use ${p};`).sort();
        return [...std, ...uses].join('\n') + (std.length || uses.length ? '\n\n' : '');
    }
}
