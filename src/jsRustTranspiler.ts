// JavaScript to Rust, for a package that is published without types.
//
// `typedRustTranspiler.ts` asks TypeScript for a type and prints the Rust type. Plain JavaScript has none to ask for, so
// here every value is a `js::Value` (rust/js-value) and every operator is the language's own, from ECMA-262.
//
// It never writes a body it does not understand. A construct with no rule here is refused with its file and line, and
// a package with a refusal is not written at all.
//
//   a + b, a < b, a == b       js::add(&a, &b)?, js::less(&a, &b)?, js::equals(&a, &b)?
//   function (a) { .. }        js::function(js::Form::Function, "name", 1, move |cx| { let a = cx.arg(0); .. })
//   a variable shared with a function, and changed     js::Var
//   throw                      Err(value) out of the closure; every call is `?`
//   require('./a')             crate::a::exports()?
import { SyntaxKind as K, getLeadingCommentRanges } from 'typescript/ast';
import { Scopes, bodyOf, isAssignment, isFunction, only, real, type Binding, type FnInfo, type Scope } from './jsScope.js';
import { Unsupported, moduleOf } from './typedRustTranspiler.js';

type Node = any;
/** Rust code for a value. `own` is a fresh `js::Value`, `place` one that a variable holds, `bool` a Rust bool. */
interface Ex { c: string, k: 'own' | 'place' | 'bool' }
interface Target { id: number, names: string[], depth: number, loop: boolean, skip: 'continue' | 'break' | 'next', used: Set<string> }
/** What a `return` or a `break` leaves: a JavaScript function, or a Rust closure that stands for a block. */
interface Frame { fn: boolean, module: boolean, out: Set<string> }

const RUST = new Set(['as', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'static', 'struct',
    'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while', 'async', 'await', 'dyn', 'abstract', 'become', 'box', 'do', 'final', 'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try', 'gen']);
const TAKEN = new Set(['self', 'Self', 'super', 'crate', '_', 'js', 'cx', 'Ok', 'Err', 'Some', 'None', 'this', 'new_target']);
const ident = (s: string): string => { const r = s.replace(/\$/g, '_d_').replace(/[^\p{XIDC}]|^[^\p{XIDS}_]/gu, c => `_u${c.codePointAt(0)!.toString(16)}_`).normalize('NFC'); return TAKEN.has(r) || /_t\d*$/.test(r) ? `${r}_` : RUST.has(r) ? `r#${r}` : r; };
const lone = (s: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
const quote = (s: string): string => '"' + [...s].map(c => { const n = c.codePointAt(0)!; return c === '"' || c === '\\' ? '\\' + c : c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : n < 32 || n === 127 || n === 0xFEFF || (n >= 0x2000 && n < 0x2070) || n === 0xA0 || n === 0x85 ? `\\u{${n.toString(16)}}` : c; }).join('') + '"';
const number = (v: number): string => v === Infinity ? 'f64::INFINITY' : Number.isInteger(v) && Math.abs(v) < 1e21 ? `${v}.0` : `${v}`.includes('.') || `${v}`.includes('e') ? `${v}` : `${v}.0`;
const UNDEFINED = 'js::Value::Undefined';
const isStatic = (m: Node): boolean => (m.modifiers ?? []).some((x: Node) => x.kind === K.StaticKeyword);
const exported = (s: Node): boolean => (s.modifiers ?? []).some((m: Node) => m.kind === K.ExportKeyword);
const BINARY = new Map<number, [string, boolean]>([[K.PlusToken, ['add', false]], [K.MinusToken, ['sub', false]], [K.AsteriskToken, ['mul', false]], [K.SlashToken, ['div', false]], [K.PercentToken, ['rem', false]], [K.AsteriskAsteriskToken, ['pow', false]],
    [K.AmpersandToken, ['bit_and', false]], [K.BarToken, ['bit_or', false]], [K.CaretToken, ['bit_xor', false]], [K.LessThanLessThanToken, ['shl', false]], [K.GreaterThanGreaterThanToken, ['shr', false]], [K.GreaterThanGreaterThanGreaterThanToken, ['ushr', false]],
    [K.LessThanToken, ['less', true]], [K.LessThanEqualsToken, ['less_equal', true]], [K.GreaterThanToken, ['greater', true]], [K.GreaterThanEqualsToken, ['greater_equal', true]], [K.EqualsEqualsToken, ['equals', true]], [K.InstanceOfKeyword, ['instance_of', true]], [K.InKeyword, ['has', true]]]);
const COMPOUND = new Map<number, number>([[K.PlusEqualsToken, K.PlusToken], [K.MinusEqualsToken, K.MinusToken], [K.AsteriskEqualsToken, K.AsteriskToken], [K.AsteriskAsteriskEqualsToken, K.AsteriskAsteriskToken], [K.SlashEqualsToken, K.SlashToken], [K.PercentEqualsToken, K.PercentToken],
    [K.AmpersandEqualsToken, K.AmpersandToken], [K.BarEqualsToken, K.BarToken], [K.CaretEqualsToken, K.CaretToken], [K.LessThanLessThanEqualsToken, K.LessThanLessThanToken], [K.GreaterThanGreaterThanEqualsToken, K.GreaterThanGreaterThanToken], [K.GreaterThanGreaterThanGreaterThanEqualsToken, K.GreaterThanGreaterThanGreaterThanToken],
    [K.AmpersandAmpersandEqualsToken, K.AmpersandAmpersandToken], [K.BarBarEqualsToken, K.BarBarToken], [K.QuestionQuestionEqualsToken, K.QuestionQuestionToken]]);

/** `require(name)` in a file of the package: the Rust path of what it loads, or nothing when it cannot be had. */
export type Resolve = (rel: string, name: string) => string | undefined;

export class JsRustTranspiler {
    refused: Unsupported[] = [];
    /** Names the code uses and nothing declares, and where each is used first. */
    globals = new Map<string, string>();
    private rel = ''; private sf!: Node; private scopes!: Scopes;
    private fn!: FnInfo; private frames: Frame[] = []; private targets: Target[] = []; private labels: string[] = [];
    private count = 0; private spelled = new Map<string, string>();

    /** With `texts`, a function keeps its source text, for `toString`. Without, the program stops where one asks for it. */
    constructor(private resolve: Resolve, private texts = false) {}
    private withText(n: Node, made: string): string {
        if (!this.texts) return made;
        const fixed = (n.modifiers ?? []).find((m: Node) => m.kind === K.StaticKeyword), text: string = this.sf.text;
        const from = fixed ? fixed.end + /^(?:\s|\/\*[^]*?\*\/|\/\/.*)*/.exec(text.slice(fixed.end))![0].length : n.getStart(this.sf), bytes = (i: number): number => Buffer.byteLength(text.slice(0, i));
        return `js::with_text(${made}, &TEXT[${bytes(from)}..${bytes(n.end)}])`;
    }

    private at(n: Node): string { return `${this.rel}:${this.sf.text.slice(0, n.getStart ? n.getStart(this.sf) : n.pos).split('\n').length}`; }
    private no = (n: Node, what: string): never => { throw new Unsupported(`${what}: ${String(n.getText?.(this.sf) ?? '').replace(/\s+/g, ' ').slice(0, 90)}`, this.at(n)); };
    private tmp(p: string): string { return `${p}_t${++this.count}`; }
    private attempt(f: () => string): string { try { return f(); } catch (e) { if (!(e instanceof Unsupported)) throw e; this.refused.push(e); return ''; } }

    /** One file as a Rust module, or nothing when something in it was refused. */
    print(rel: string, sf: Node): string | undefined {
        this.rel = rel; this.sf = sf; this.count = 0; this.spelled = new Map(); this.frames = []; this.targets = [];
        const before = this.refused.length;
        const body = this.attempt(() => { try {
            for (const s of only(sf.statements)) if ([K.ImportDeclaration, K.ExportDeclaration].includes(s.kind) || exported(s) && s.kind !== K.FunctionDeclaration) this.no(s, 'an import or an export of this kind');
            this.scopes = new Scopes(sf, (n, what) => { this.attempt(() => this.no(n, what)); }, only(sf.statements).some(s => exported(s) || s.kind === K.ExportAssignment));
            this.fn = this.scopes.module; this.frames = [{ fn: true, module: true, out: new Set() }];
            let head = '';
            for (const name of ['module', 'exports']) { const b = this.fn.scope.names.get(name)!; if (b.refs.length) head += this.start(b, `${name}.clone()`); }
            if (this.fn.scope.names.has(' this')) head += 'let this = exports.clone();\n';
            return head + this.body(only(sf.statements), this.fn.scope);
        } catch (e) { if (e instanceof Unsupported || this.refused.length === before) throw e; return ''; } });
        if (this.refused.length > before) return undefined;
        // Rust reads a line end of two characters as one, also in a raw string
        const marks = '#'.repeat(1 + Math.max(0, ...[...sf.text.matchAll(/"(#*)/g)].map(m => m[1].length))), text = this.texts && (/\r/.test(sf.text) ? quote(sf.text) : `r${marks}"${sf.text}"${marks}`);
        return `use js_value as js;\n\n${text ? `/// The file as it was published, for the text of its functions.\nstatic TEXT: &str = ${text};\n` : ''}thread_local! { static MODULE: js::Module = const { js::Module::new() }; }\n/// What \`require\` of this file gives.\npub fn exports() -> js::Completion { MODULE.with(|m| m.load(${quote(rel)}, body)) }\n\nfn body(module: &js::Value, exports: &js::Value) -> Result<(), js::Value> {\n${body}Ok(())\n}\n`;
    }

    // ---- variables -------------------------------------------------------------------------------------------------

    private rust(b: Binding): string {
        if (b.kind === 'this') return 'this';
        if (b.kind === 'newTarget') return 'new_target';
        const r = ident(b.name), had = this.spelled.get(r);
        if (had !== undefined && had !== b.name) this.no(b.decls[0].node, `two names that Rust spells \`${r}\``);
        this.spelled.set(r, b.name);
        return r;
    }
    /** The variable, made with its first value. */
    private start(b: Binding, v: string): string {
        const changes = b.refs.some(r => r.write) || b.decls.length > 1;
        return b.cell ? `let ${this.rust(b)} = js::Var::new(${v});\n` : `let ${changes ? 'mut ' : ''}${this.rust(b)} = ${v};\n`;
    }
    private read(id: Node): Ex {
        const b = this.scopes.refs.get(id);
        if (!b) return this.free(id);
        const r = this.rust(b);
        return !b.cell ? { c: r, k: 'place' } : { c: b.checked ? `${r}.read(${quote(b.name)})?` : `${r}.get()`, k: 'own' };
    }
    private write(id: Node, v: string): string {
        const b = this.scopes.refs.get(id);
        if (!b) { if (/^(undefined|NaN|Infinity|require)$/.test(id.text)) this.no(id, 'an assignment to this name'); this.global(id); return `js::global_put(${quote(id.text)}, ${v}, ${this.fn.strict})?;`; }
        if (b.kind === 'self' && !this.fn.strict) return `let _ = ${v};`;
        if (b.kind === 'const' || b.kind === 'self') return `{ let _ = ${v}; js::throw::<()>("TypeError", "Assignment to constant variable.")?; }`;
        const r = this.rust(b);
        return !b.cell ? `${r} = ${v};` : b.checked ? `${r}.write(${quote(b.name)}, ${v})?;` : `${r}.set(${v});`;
    }
    private global(id: Node): void { if (!this.globals.has(id.text)) this.globals.set(id.text, this.at(id)); }
    private free(id: Node): Ex {
        const name = id.text;
        if (name === 'undefined') return { c: UNDEFINED, k: 'own' };
        if (name === 'NaN') return { c: 'js::num(f64::NAN)', k: 'own' };
        if (name === 'Infinity') return { c: 'js::num(f64::INFINITY)', k: 'own' };
        if (/^(require|__filename|__dirname)$/.test(name)) this.no(id, `\`${name}\` as a value`);
        this.global(id);
        return { c: `js::global_get(${quote(name)})?`, k: 'own' };
    }

    // ---- values ----------------------------------------------------------------------------------------------------

    private own(e: Ex): string { return e.k === 'place' ? `${e.c}.clone()` : e.k === 'bool' ? `js::Value::Bool(${e.c})` : e.c; }
    private ref(e: Ex): string { return `&${e.k === 'bool' ? this.own(e) : e.c}`; }
    /** A value that is read before `later` is worked out, which may change the variable it is in. */
    private before(n: Node, ...later: Node[]): string {
        const e = this.expr(n), b = e.k === 'place' ? this.scopes.refs.get(this.bare(n)) : undefined;
        if (!b) return this.ref(e);
        let changed = false;
        const look = (x: Node): void => { if (this.scopes.refs.get(x) === b && b.refs.some(r => r.node === x && r.write)) changed = true; x.forEachChild((c: Node) => { if (real(c) && !isFunction(c)) look(c); }); };
        later.forEach(look);
        return changed ? `&${e.c}.clone()` : `&${e.c}`;
    }
    private bare(n: Node): Node { while (n.kind === K.ParenthesizedExpression || n.kind === K.AsExpression || n.kind === K.SatisfiesExpression) n = n.expression; return n; }
    private value(n: Node, name?: string): string { return this.own(this.expr(n, name)); }
    private test(n: Node): string { return this.asBool(this.expr(n)); }
    private asBool(e: Ex): string { return e.k === 'bool' ? e.c : `js::truthy(${this.ref(e)})`; }
    /** Nothing it does can be seen, and it cannot throw. */
    private quiet(n: Node): boolean {
        n = this.bare(n);
        if (isFunction(n) || [K.StringLiteral, K.NoSubstitutionTemplateLiteral, K.NumericLiteral, K.TrueKeyword, K.FalseKeyword, K.NullKeyword, K.ThisKeyword, K.RegularExpressionLiteral].includes(n.kind)) return true;
        if (n.kind === K.Identifier) { const b = this.scopes.refs.get(n); return b ? !b.checked : n.text === 'undefined'; }
        if (n.kind === K.ArrayLiteralExpression) return n.elements.every((e: Node) => this.quiet(e));
        if (n.kind === K.PrefixUnaryExpression) return n.operator === K.ExclamationToken && this.quiet(n.operand) || n.operand.kind === K.NumericLiteral;
        return n.kind === K.ObjectLiteralExpression && !n.properties.length;
    }
    /** A literal's text, from the source: what TypeScript gives has no byte-order mark and no half of a character. */
    private text(n: Node): string {
        if (n.kind === K.StringLiteral || n.kind === K.NoSubstitutionTemplateLiteral) return (0, eval)(n.getText(this.sf));
        if ([K.TemplateHead, K.TemplateMiddle, K.TemplateTail].includes(n.kind)) return (0, eval)(`\`${n.getText(this.sf).replace(/^[`}]/, '').replace(/(\$\{|`)$/, '')}\``);
        return n.text;
    }
    private string(s: string): string { return lone(s) ? `js::units(&[${[...Array(s.length).keys()].map(i => s.charCodeAt(i)).join(', ')}])` : `js::string(${quote(s)})`; }
    private key(name: Node): { c: string, plain?: string } {
        if (name.kind === K.ComputedPropertyName) return { c: `js::to_key(&${this.value(name.expression)})?` };
        if (name.kind === K.PrivateIdentifier) this.no(name, 'a private name');
        if (name.kind === K.BigIntLiteral) this.no(name, 'a BigInt');
        const s = name.kind === K.NumericLiteral ? String(Number(name.text)) : this.text(name);
        if (lone(s)) this.no(name, 'a name that is half of a character');
        return { c: `js::key(${quote(s)})`, plain: s };
    }
    private nameOf(name: Node): string | undefined { return name.kind === K.ComputedPropertyName ? undefined : this.key(name).plain; }
    private list(args: Node[]): string {
        if (!args.some(a => a.kind === K.SpreadElement)) return `vec![${args.map(a => this.value(a)).join(', ')}]`;
        return `{ let mut all_t = vec![]; ${args.map(a => a.kind === K.SpreadElement ? `all_t.extend(js::spread(&${this.value(a.expression)})?);` : `all_t.push(${this.value(a)});`).join(' ')} all_t }`;
    }

    /** `name` is what an anonymous function here is called after. */
    private expr(n: Node, name?: string): Ex {
        const own = (c: string): Ex => ({ c, k: 'own' });
        switch (n.kind) {
        case K.AsExpression: case K.SatisfiesExpression: if (real(n.type)) this.no(n, 'a type'); return this.expr(n.expression, name);
        case K.ParenthesizedExpression: return this.expr(n.expression, name);
        case K.Identifier: return this.read(n);
        case K.ThisKeyword: return { c: 'this', k: 'place' };
        case K.StringLiteral: case K.NoSubstitutionTemplateLiteral: return own(this.string(this.text(n)));
        case K.NumericLiteral: return own(`js::num(${number(Number(n.text))})`);
        case K.TrueKeyword: return { c: 'true', k: 'bool' };
        case K.FalseKeyword: return { c: 'false', k: 'bool' };
        case K.NullKeyword: return own('js::Value::Null');
        case K.RegularExpressionLiteral: { const t: string = n.getText(this.sf), i = t.lastIndexOf('/'); return own(`js::regexp(${quote(t.slice(1, i))}, ${quote(t.slice(i + 1))})?`); }
        case K.TemplateExpression: {
            const piece = (p: Node): string[] => { const t = this.text(p); if (lone(t)) this.no(n, 'half of a character in a template'); return t ? [`js::JsString::from(${quote(t)})`] : []; };
            const parts = piece(n.head);
            for (const s of n.templateSpans) parts.push(`js::to_string(&${this.value(s.expression)})?`, ...piece(s.literal));
            return own(`js::concat(&[${parts.join(', ')}])`);
        }
        case K.ArrayLiteralExpression:
            if (n.elements.some((e: Node) => e.kind === K.OmittedExpression)) { if (n.elements.some((e: Node) => e.kind === K.SpreadElement)) this.no(n, 'an array with an empty place and a spread'); return own(`js::holes(vec![${n.elements.map((e: Node) => e.kind === K.OmittedExpression ? 'None' : `Some(${this.value(e)})`).join(', ')}])`); }
            return own(`js::array(${this.list(n.elements)})`);
        case K.ObjectLiteralExpression: return own(this.object(n));
        case K.FunctionExpression: case K.ArrowFunction: return own(this.closure(n, n.name?.text ?? name ?? ''));
        case K.ClassExpression: return own(this.classOf(n, n.name?.text ?? name ?? ''));
        case K.PropertyAccessExpression: case K.ElementAccessExpression: case K.CallExpression: return this.chain(n);
        case K.NewExpression: return own(`js::make(${quote(this.said(n.expression))}, ${this.before(n.expression, ...(n.arguments ?? []))}, ${this.list([...(n.arguments ?? [])])})?`);
        case K.MetaProperty: return { c: 'new_target', k: 'place' };
        case K.TypeOfExpression: return own(`js::string(${this.typeOf(n)})`);
        case K.VoidExpression: return own(`{ ${this.value(n.expression)}; ${UNDEFINED} }`);
        case K.DeleteExpression: return this.remove(this.bare(n.expression));
        case K.ConditionalExpression: return own(`if ${this.condition(n.condition)} { ${this.value(n.whenTrue)} } else { ${this.value(n.whenFalse)} }`);
        case K.PrefixUnaryExpression: case K.PostfixUnaryExpression: return this.unary(n);
        case K.BinaryExpression: return this.binary(n);
        default: return this.no(n, `${K[n.kind]}`);
        }
    }
    private typeOf(n: Node): string {
        const x = this.bare(n.expression);
        if (x.kind === K.Identifier && !this.scopes.refs.get(x)) {
            if (x.text === 'require') return '"function"';
            if (x.text !== 'undefined' && x.text !== 'NaN' && x.text !== 'Infinity') { this.global(x); return `js::global_type(${quote(x.text)})?`; }
        }
        return `js::type_of(${this.ref(this.expr(x))})`;
    }
    private remove(x: Node): Ex {
        const s = this.fn.strict;
        if (x.questionDotToken) this.no(x, 'delete through `?.`');
        if (x.kind === K.PropertyAccessExpression) return { c: `js::delete(${this.ref(this.expr(x.expression))}, &${this.key(x.name).c}, ${s})?`, k: 'own' };
        if (x.kind === K.ElementAccessExpression) return { c: `js::delete_at(${this.before(x.expression, x.argumentExpression)}, &${this.value(x.argumentExpression)}, ${s})?`, k: 'own' };
        if (x.kind === K.Identifier) return this.no(x, 'delete of a variable');
        return { c: `{ ${this.value(x)}; true }`, k: 'bool' };
    }
    private object(n: Node): string {
        const props: Node[] = [...n.properties], plain = props.every(p => [K.PropertyAssignment, K.ShorthandPropertyAssignment, K.MethodDeclaration].includes(p.kind) && p.name.kind !== K.ComputedPropertyName && this.nameOf(p.name) !== '__proto__');
        const value = (p: Node, name: string): string => p.kind === K.ShorthandPropertyAssignment ? this.own(this.read(p.name)) : p.kind === K.MethodDeclaration ? this.closure(p, name) : this.value(p.initializer, name);
        if (plain) return `js::Value::Object(js::object()${props.map(p => { const k = this.nameOf(p.name)!; return `${props.length > 2 ? '\n' : ''}.with(${quote(k)}, ${value(p, k)})`; }).join('')})`;
        const o = this.tmp('object'); let c = `{ let ${o} = js::object();\n`;
        for (const p of props) {
            if (p.kind === K.SpreadAssignment) { c += `${o}.spread(&${this.value(p.expression)})?;\n`; continue; }
            const k = this.key(p.name);
            if (k.plain === '__proto__' && p.kind === K.PropertyAssignment) { c += `match ${this.value(p.initializer)} { js::Value::Object(p) => { ${o}.set_proto(Some(p)); } js::Value::Null => { ${o}.set_proto(None); } _ => {} }\n`; continue; }
            if (k.plain === undefined) {
                // a function here is called after a name that is not known yet
                const f = this.bare(p.initializer ?? p), anon = isFunction(f) && (f !== p || p.kind === K.MethodDeclaration) && !(f.kind === K.FunctionExpression && f.name);
                if (f.kind === K.ClassExpression && !f.name) this.no(f, 'a class called after a computed name');
                c += `let k_t = ${k.c};\n`;
                if (p.kind === K.GetAccessor || p.kind === K.SetAccessor) c += `${this.accessor(o, 'k_t', p)}`;
                else c += `${o}.add(k_t.clone(), ${anon ? this.closure(f, '', 'k_t') : value(p, '')});\n`;
            } else if (p.kind === K.GetAccessor || p.kind === K.SetAccessor) c += this.accessor(o, k.c, p, k.plain);
            else c += `${o}.add(${k.c}, ${value(p, k.plain)});\n`;
        }
        return `${c}js::Value::Object(${o}) }`;
    }
    private accessor(o: string, k: string, p: Node, name?: string): string {
        const get = p.kind === K.GetAccessor, f = this.closure(p, `${get ? 'get' : 'set'} ${name}`, name === undefined ? `js::called("${get ? 'get' : 'set'}", &k_t)` : undefined);
        return `${o}.accessor(${k === 'k_t' ? 'k_t.clone()' : k}, ${get ? `Some(${f}), None` : `None, Some(${f})`}, true);\n`;
    }

    private inChain(n: Node): boolean { return [K.PropertyAccessExpression, K.ElementAccessExpression, K.CallExpression].includes(n.kind) && (!!n.questionDotToken || this.inChain(n.expression)); }
    private chain(n: Node): Ex {
        if (!this.inChain(n)) return this.access(n, '');
        // everything after a `?.` that finds nothing is left out
        const l = `'chain_${++this.count}`;
        return { c: `(${l}: { ${this.own(this.access(n, l))} })`, k: 'own' };
    }
    private access(n: Node, out: string): Ex {
        const own = (c: string): Ex => ({ c, k: 'own' });
        const inner = (x: Node): Ex => [K.PropertyAccessExpression, K.ElementAccessExpression, K.CallExpression].includes(x.kind) && out ? this.access(x, out) : this.expr(x);
        const maybe = (o: string): string => `if ${o}.is_nullish() { break ${out} ${UNDEFINED}; }`;
        if (n.kind === K.PropertyAccessExpression || n.kind === K.ElementAccessExpression) {
            if (n.expression.kind === K.SuperKeyword) this.no(n, '`super`');
            const dot = n.kind === K.PropertyAccessExpression, k = dot ? quote(this.key(n.name).plain!) : `&${this.value(n.argumentExpression)}`, f = dot ? 'js::get' : 'js::get_at';
            if (n.questionDotToken) { const o = this.tmp('on'); return own(`{ let ${o} = ${this.own(inner(n.expression))}; ${maybe(o)} ${f}(&${o}, ${k})? }`); }
            return own(`${f}(${dot || out ? this.ref(inner(n.expression)) : this.before(n.expression, n.argumentExpression)}, ${k})?`);
        }
        const f = n.expression, args: Node[] = [...n.arguments];
        if (f.kind === K.SuperKeyword) this.no(n, '`super`');
        if (f.kind === K.ImportKeyword) this.no(n, '`import()`');
        if (f.kind === K.Identifier && f.text === 'require' && !this.scopes.refs.get(f)) {
            if (args.length !== 1 || args[0].kind !== K.StringLiteral) this.no(n, 'require of a name that is worked out');
            const to = this.resolve(this.rel, args[0].text);
            return to === undefined ? this.no(n, 'require of something with no port') : own(`${to}::exports()?`);
        }
        if (f.kind === K.Identifier && f.text === 'eval' && !this.scopes.refs.get(f)) this.no(n, 'eval');
        const member = [K.PropertyAccessExpression, K.ElementAccessExpression].includes(this.bare(f).kind) ? this.bare(f) : undefined;
        const said = quote(this.said(f));
        if (!member) {
            if (n.questionDotToken) { const g = this.tmp('f'); return own(`{ let ${g} = ${this.own(inner(f))}; ${maybe(g)} js::call_it(${said}, &${g}, ${this.list(args)})? }`); }
            return own(`js::call_it(${said}, ${out ? this.ref(inner(f)) : this.before(f, ...args)}, ${this.list(args)})?`);
        }
        const dot = member.kind === K.PropertyAccessExpression;
        if (member !== f && this.inChain(member)) this.no(n, 'a call of `(a?.b)`');
        if (member.expression.kind === K.SuperKeyword) this.no(n, '`super`');
        const k = dot ? quote(this.key(member.name).plain!) : undefined;
        if (!n.questionDotToken && !member.questionDotToken && args.every(a => this.quiet(a)) && (dot || this.quiet(member.argumentExpression)))
            return own(dot ? `js::method(${this.ref(inner(member.expression))}, ${said}, ${this.list(args)})?` : `js::method_at(${this.ref(inner(member.expression))}, &${this.value(member.argumentExpression)}, ${said}, ${this.list(args)})?`);
        // the method is read before its arguments are worked out
        const o = this.tmp('on'), g = this.tmp('f');
        return own(`{ let ${o} = ${this.own(inner(member.expression))}; ${member.questionDotToken ? maybe(o) : ''} let ${g} = ${dot ? `js::get(&${o}, ${k})` : `js::get_at(&${o}, &${this.value(member.argumentExpression)})`}?; ${n.questionDotToken ? maybe(g) : ''} js::call_on(${said}, &${g}, &${o}, ${this.list(args)})? }`);
    }
    /** How V8 writes what was called in the message of an error. */
    private said(n: Node): string {
        const none = '(intermediate value)', of = (x: Node): string => this.said(x);
        switch (n.kind) {
        case K.ParenthesizedExpression: return of(n.expression);
        case K.Identifier: return n.text;
        case K.ThisKeyword: return 'this'; case K.NullKeyword: return 'null'; case K.TrueKeyword: return 'true'; case K.FalseKeyword: return 'false';
        case K.StringLiteral: case K.NoSubstitutionTemplateLiteral: return `"${this.text(n)}"`;
        case K.NumericLiteral: return String(Number(n.text)); case K.RegularExpressionLiteral: return n.getText(this.sf);
        case K.TemplateExpression: return n.templateSpans.map((s: Node) => of(s.expression)).join('');
        case K.PropertyAccessExpression: return `${of(n.expression)}${n.questionDotToken ? '?.' : '.'}${n.name.text}`;
        case K.ElementAccessExpression: { const k = this.bare(n.argumentExpression); return [K.StringLiteral, K.NoSubstitutionTemplateLiteral].includes(k.kind) ? `${of(n.expression)}${n.questionDotToken ? '?.' : '.'}${this.text(k)}` : `${of(n.expression)}${n.questionDotToken ? '?.' : ''}[${of(k)}]`; }
        case K.CallExpression: case K.TaggedTemplateExpression: return `${of(n.expression ?? n.tag)}(...)`;
        case K.ArrayLiteralExpression: return `[${n.elements.map((e: Node) => e.kind === K.OmittedExpression ? '' : of(e)).join(',')}]`;
        case K.ObjectLiteralExpression: return n.properties.length ? `{${n.properties.map(() => none).join('')}}` : '{}';
        case K.ConditionalExpression: return none + none + none;
        case K.PrefixUnaryExpression: if (n.operator === K.MinusToken && n.operand.kind === K.NumericLiteral) return `-${of(n.operand)}`; return `(${n.getText(this.sf).slice(0, n.operand.getStart(this.sf) - n.getStart(this.sf)).trim()}${of(n.operand)})`;
        case K.PostfixUnaryExpression: return `(${of(n.operand)}${n.operator === K.PlusPlusToken ? '++' : '--'})`;
        case K.TypeOfExpression: return `(typeof ${of(n.expression)})`; case K.VoidExpression: return `(void ${of(n.expression)})`; case K.DeleteExpression: return `(delete ${of(n.expression)})`;
        case K.BinaryExpression: return isAssignment(n) ? of(n.left) : `(${of(n.left)} ${n.operatorToken.getText(this.sf)} ${of(n.right)})`;
        default: return none;
        }
    }

    private unary(n: Node): Ex {
        const x = this.bare(n.operand), op = n.operator;
        if (op === K.PlusPlusToken || op === K.MinusMinusToken) {
            const by = op === K.PlusPlusToken ? '1.0' : '-1.0', post = n.kind === K.PostfixUnaryExpression;
            return { c: this.change(x, old => ({ first: `let was_t = js::plus(${old})?;`, now: `js::step(&was_t, ${by})?`, give: post ? 'was_t' : undefined })), k: 'own' };
        }
        if (op === K.ExclamationToken) return { c: `!${this.paren(this.test(n.operand))}`, k: 'bool' };
        if (op === K.MinusToken && x.kind === K.NumericLiteral) return { c: `js::num(-${number(Number(x.text))})`, k: 'own' };
        const f = op === K.MinusToken ? 'neg' : op === K.PlusToken ? 'plus' : 'bit_not';
        return { c: `js::${f}(${this.ref(this.expr(n.operand))})?`, k: 'own' };
    }
    private paren(c: string): string { return /^[\w:]+(\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?\??$/.test(c) ? c : `(${c})`; }
    /** Read a place once, change it, and give its new value (or `give`). */
    private change(x: Node, f: (old: string) => { first: string, now: string, give?: string }): string {
        if (x.kind === K.Identifier) {
            const e = f(this.ref(this.read(x)));
            return `{ ${e.first} let now_t = ${e.now}; ${this.write(x, 'now_t.clone()')} ${e.give ?? 'now_t'} }`;
        }
        if (x.kind !== K.PropertyAccessExpression && x.kind !== K.ElementAccessExpression) return this.no(x, 'an assignment to this');
        const o = this.tmp('on'), dot = x.kind === K.PropertyAccessExpression, put = `js::put${dot ? '' : '_at'}${this.fn.strict ? '' : '_sloppy'}`, k = dot ? quote(this.key(x.name).plain!) : '&k_t';
        const e = f(`&js::get${dot ? '' : '_at'}(&${o}, ${k})?`);
        return `{ let ${o} = ${this.value(x.expression)}; ${dot ? '' : `let k_t = ${this.value(x.argumentExpression)}; js::object_of(&${o}, &k_t)?; let k_t = js::to_key(&k_t)?.value(); `}${e.first} let now_t = ${e.now}; ${put}(&${o}, ${k}, now_t.clone())?; ${e.give ?? 'now_t'} }`;
    }
    private logical(op: number, a: string, b: string): string {
        return op === K.AmpersandAmpersandToken ? `{ let a_t = ${a}; if js::truthy(&a_t) { ${b} } else { a_t } }` : op === K.BarBarToken ? `{ let a_t = ${a}; if js::truthy(&a_t) { a_t } else { ${b} } }` : `{ let a_t = ${a}; if a_t.is_nullish() { ${b} } else { a_t } }`;
    }
    private binary(n: Node): Ex {
        const op = n.operatorToken.kind, own = (c: string): Ex => ({ c, k: 'own' });
        if (op === K.EqualsToken) return own(this.assign(n, true));
        if (isAssignment(n)) {
            const by = COMPOUND.get(op)!, x = this.bare(n.left);
            if ([K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken].includes(by)) {
                // the place is written only when its right side is worked out
                if (x.kind === K.Identifier) { const test = by === K.AmpersandAmpersandToken ? 'js::truthy(&a_t)' : by === K.BarBarToken ? '!js::truthy(&a_t)' : 'a_t.is_nullish()'; return own(`{ let a_t = ${this.own(this.read(x))}; if ${test} { let now_t = ${this.value(n.right, n.left.kind === K.Identifier ? x.text : undefined)}; ${this.write(x, 'now_t.clone()')} now_t } else { a_t } }`); }
                return this.no(n, 'a logical assignment to a property');
            }
            return own(this.change(x, old => ({ first: `let was_t = ${old.slice(1)}${old.endsWith('?') || /\)$/.test(old) ? '' : '.clone()'};`, now: `js::${BINARY.get(by)![0]}(&was_t, ${this.ref(this.expr(n.right))})?` })));
        }
        if (op === K.CommaToken) return own(`{ ${this.statementOf(n.left)} ${this.value(n.right)} }`);
        if (op === K.AmpersandAmpersandToken || op === K.BarBarToken || op === K.QuestionQuestionToken) {
            const a = this.expr(n.left), b = this.expr(n.right);
            if (a.k === 'bool' && b.k === 'bool' && op !== K.QuestionQuestionToken) return { c: `(${a.c} ${op === K.BarBarToken ? '||' : '&&'} ${b.c})`, k: 'bool' };
            return own(this.logical(op, this.own(a), this.own(b)));
        }
        if (op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken) {
            const not = op === K.ExclamationEqualsEqualsToken, [l, r] = [this.bare(n.left), this.bare(n.right)];
            const t = l.kind === K.TypeOfExpression && r.kind === K.StringLiteral ? [l, r] : r.kind === K.TypeOfExpression && l.kind === K.StringLiteral ? [r, l] : undefined;
            if (t) return { c: `${this.typeOf(t[0])} ${not ? '!=' : '=='} ${quote(t[1].text)}`, k: 'bool' };
            return { c: `${not ? '!' : ''}js::strict_equals(${this.before(n.left, n.right)}, ${this.ref(this.expr(n.right))})`, k: 'bool' };
        }
        const not = op === K.ExclamationEqualsToken, f = BINARY.get(not ? K.EqualsEqualsToken : op);
        if (!f) return this.no(n, 'this operator');
        return { c: `${not ? '!' : ''}js::${f[0]}(${this.before(n.left, n.right)}, ${this.ref(this.expr(n.right))})?`, k: f[1] ? 'bool' : 'own' };
    }
    /** An `&&` or `||` that is only tested needs no value. */
    private condition(n: Node): string {
        const x = this.bare(n);
        if (x.kind === K.BinaryExpression && (x.operatorToken.kind === K.AmpersandAmpersandToken || x.operatorToken.kind === K.BarBarToken)) return `(${this.condition(x.left)} ${x.operatorToken.kind === K.BarBarToken ? '||' : '&&'} ${this.condition(x.right)})`;
        if (x.kind === K.PrefixUnaryExpression && x.operator === K.ExclamationToken) return `!${this.paren(this.condition(x.operand))}`;
        return this.test(x);
    }
    /** `a = b`, as a value when one is asked for. */
    private assign(n: Node, wanted: boolean): string {
        const x = this.bare(n.left), called = n.left.kind === K.Identifier ? n.left.text : undefined, give = (set: (v: string) => string, v: string): string => wanted ? `{ let now_t = ${v}; ${set('now_t.clone()')} now_t }` : set(v);
        if (x.kind === K.Identifier) return give(v => this.write(x, v), this.value(n.right, called));
        if (x.kind === K.ArrayLiteralExpression || x.kind === K.ObjectLiteralExpression) { const t = this.tmp('from'); return `{ let ${t} = ${this.value(n.right)}; ${this.take(x, t)} ${wanted ? t : ''} }`; }
        if (x.kind !== K.PropertyAccessExpression && x.kind !== K.ElementAccessExpression) return this.no(x, 'an assignment to this');
        if (x.expression.kind === K.SuperKeyword || this.inChain(x)) this.no(x, 'an assignment to this');
        const dot = x.kind === K.PropertyAccessExpression, put = `js::put${dot ? '' : '_at'}${this.fn.strict ? '' : '_sloppy'}`, k = dot ? quote(this.key(x.name).plain!) : undefined;
        if (!wanted) return `${put}(${this.before(x.expression, ...(dot ? [] : [x.argumentExpression]), n.right)}, ${k ?? this.before(x.argumentExpression, n.right)}, ${this.value(n.right)})?;`;
        const o = this.tmp('on');
        return `{ let ${o} = ${this.value(x.expression)}; ${dot ? '' : `let k_t = ${this.value(x.argumentExpression)}; `}let now_t = ${this.value(n.right)}; ${put}(&${o}, ${k ?? '&k_t'}, now_t.clone())?; now_t }`;
    }

    // ---- taking apart ------------------------------------------------------------------------------------------------

    /** Put the parts of `from` where a pattern says, through `set` for a declared name. */
    private take(p: Node, from: string, declare?: (id: Node, v: string) => string): string {
        const put = (t: Node, v: string, dflt?: Node): string => {
            const bare = this.bare(t), val = dflt ? `match ${v} { ${UNDEFINED} => ${this.value(dflt, t.kind === K.Identifier ? bare.text : undefined)}, v => v }` : v;
            if (bare.kind === K.Identifier) return declare ? declare(bare, val) : this.write(bare, val);
            if ([K.ObjectBindingPattern, K.ArrayBindingPattern, K.ObjectLiteralExpression, K.ArrayLiteralExpression].includes(bare.kind)) { const x = this.tmp('from'); return `let ${x} = ${val};\n${this.take(bare, x, declare)}`; }
            // where it goes is worked out before what goes there
            const dot = bare.kind === K.PropertyAccessExpression, o = this.tmp('on');
            if (!dot && bare.kind !== K.ElementAccessExpression || bare.expression.kind === K.SuperKeyword || this.inChain(bare)) return this.no(t, 'a part of a pattern');
            return `{ let ${o} = ${this.value(bare.expression)}; ${dot ? '' : `let k_t = ${this.value(bare.argumentExpression)}; `}let v_t = ${val}; js::put${dot ? '' : '_at'}${this.fn.strict ? '' : '_sloppy'}(&${o}, ${dot ? quote(this.key(bare.name).plain!) : '&k_t'}, v_t)?; }`;
        };
        const split = (e: Node): [Node, Node | undefined] => e.kind === K.BindingElement ? [e.name, e.initializer] : e.kind === K.BinaryExpression && e.operatorToken.kind === K.EqualsToken ? [e.left, e.right] : [e, undefined];
        let c = '';
        if (p.kind === K.ObjectBindingPattern || p.kind === K.ObjectLiteralExpression) {
            c += `js::object_needed(&${from})?;\n`;
            const keys: string[] = [];
            for (const e of p.elements ?? p.properties) {
                if (e.dotDotDotToken || e.kind === K.SpreadAssignment) { c += `${put(e.name ?? e.expression, `js::others(&${from}, &[${keys.join(', ')}])?`)}\n`; continue; }
                const [t, d] = e.kind === K.BindingElement ? split(e) : e.kind === K.ShorthandPropertyAssignment ? [e.name, e.objectAssignmentInitializer] : split(e.initializer);
                const k = this.key(e.kind === K.BindingElement ? e.propertyName ?? e.name : e.name);
                if (k.plain === undefined) { const v = this.tmp('key'); c += `let ${v} = ${k.c};\n`; keys.push(`${v}.clone()`); c += `${put(t, `js::get_key(&${from}, &${v})?`, d)}\n`; }
                else { keys.push(k.c); c += `${put(t, `js::get(&${from}, ${quote(k.plain)})?`, d)}\n`; }
            }
            return c;
        }
        // the iterator is closed when the pattern is done with it, also when a part of the pattern throws
        const it = this.tmp('steps'), outer = declare, made: string[] = [];
        if (outer) declare = (id, v) => { const c = outer(id, v), m = /^let ((?:mut )?\S+) = /.exec(c); if (m) made.push(m[1]); return c; };
        for (const e of p.elements) {
            if (e.kind === K.OmittedExpression || e.kind === K.BindingElement && !e.name) { c += `${it}.take()?;\n`; continue; }
            if (e.dotDotDotToken || e.kind === K.SpreadElement) { c += `${put(e.name ?? e.expression, `${it}.rest()?`)}\n`; continue; }
            const [t, d] = split(e);
            c += `${put(t, `${it}.take()?`, d)}\n`;
        }
        return `${made.length ? `let (${made.join(', ')},) = ` : ''}js::iterate(&${from})?.with(|${it}| {\n${c}Ok((${made.map(m => `${m.replace('mut ', '')}, `).join('')}))\n})?;\n`;
    }

    // ---- functions ---------------------------------------------------------------------------------------------------

    private closure(n: Node, name: string, named?: string, whole = n): string {
        const f = this.scopes.fns.get(n)!, inner = bodyOf(n), was = [this.fn, this.frames, this.targets, this.labels, this.current] as const;
        const form = n.kind === K.FunctionDeclaration || n.kind === K.FunctionExpression ? 'Function' : n.kind === K.Constructor && !isStatic(n) ? 'Class' : 'Method';
        const length = (() => { const i = only(n.parameters).findIndex((p: Node) => p.initializer || p.dotDotDotToken); return i < 0 ? only(n.parameters).length : i; })();
        [this.fn, this.frames, this.targets, this.labels, this.current] = [f, [{ fn: true, module: false, out: new Set() }], [], [], f.scope];
        let body: string;
        try { body = this.head(n, f) + (inner.kind === K.Block ? this.body(only(inner.statements), f.scope) + (this.ends(inner.statements) ? '' : `Ok(${UNDEFINED})\n`) : `Ok(${this.value(inner)})\n`); }
        finally { [this.fn, this.frames, this.targets, this.labels, this.current] = was; }
        const takes = [...f.captures].map(b => this.rust(b)).sort().map(r => `let ${r} = ${r}.clone();`);
        const made = this.withText(whole, named ? `js::function_named(js::Form::${form}, &${named}, ${length}, move |cx| {\n${body}})` : `js::function(js::Form::${form}, ${quote(name)}, ${length}, move |cx| {\n${body}})`);
        return takes.length ? `{ ${takes.join(' ')}\n${made} }` : made;
    }
    private ends(all: Node[]): boolean { const s = all.at(-1); return !!s && (s.kind === K.ReturnStatement || s.kind === K.ThrowStatement); }
    private head(n: Node, f: FnInfo): string {
        let c = '';
        if (f.scope.names.has(' this')) c += `let this = ${f.strict ? 'cx.this.clone()' : 'cx.sloppy_this()'};\n`;
        if (f.scope.names.has(' newTarget')) c += 'let new_target = cx.new_target.clone();\n';
        for (const b of f.scope.names.values()) if (b.kind === 'self' && b.refs.length) c += `let ${this.rust(b)} = js::Value::Object(cx.callee.clone());\n`;
        const args = (): string => !f.args ? '' : `let arguments = cx.arguments(${f.strict || !f.simple}, vec![${only(f.node.parameters).filter((p: Node) => f.scope.names.get(p.name.text)?.shared).map((p: Node) => `${this.rust(f.scope.names.get(p.name.text)!)}.clone()`).join(', ')}]);\n`;
        if (!f.simple) c += args();
        for (const b of f.scope.names.values()) if (b.kind === 'param' && b.checked) c += `let ${this.rust(b)} = js::Var::unset();\n`;
        const make = (b: Binding, v: string): string => b.checked ? `${this.rust(b)}.set(${v});\n` : this.start(b, v);
        only(n.parameters).forEach((p: Node, i: number) => {
            const v = p.dotDotDotToken ? `cx.rest(${i})` : p.initializer ? `match cx.arg(${i}) { ${UNDEFINED} => ${this.value(p.initializer, p.name.text)}, v => v }` : `cx.arg(${i})`;
            if (p.name.kind === K.Identifier) {
                const b = f.scope.names.get(p.name.text)!;
                // the last of two parameters with one name is the one the name stands for
                if (b.decls.filter(d => d.node.kind === K.Parameter).at(-1)!.node !== p) { if (b.shared) this.no(p, 'two parameters with one name, and `arguments`'); return; }
                if (b.refs.length || b.shared || b.decls.length > 1 || p.initializer) c += make(b, v);
            } else { const t = this.tmp('from'); c += `let ${t} = ${v};\n${this.take(p.name, t, (id, v) => make(f.scope.names.get(id.text)!, v))}`; }
        });
        if (f.simple) c += args();
        return c;
    }
    private classOf(n: Node, name: string): string {
        const inner = this.scopes.scopes.get(n)!.names.get(n.name?.text), ctor = only(n.members).find((m: Node) => m.kind === K.Constructor && !isStatic(m));
        const self = inner?.refs.length ? this.rust(inner) : undefined;
        let c = `{ ${self ? `let ${self} = js::Var::unset();\n` : ''}let class_t = ${ctor ? this.closure(ctor, name, undefined, n) : this.withText(n, `js::function(js::Form::Class, ${quote(name)}, 0, |_| Ok(${UNDEFINED}))`)};\nlet proto_t = js::get(&class_t, "prototype")?;\n`;
        const was = this.fn; this.fn = { ...was, strict: true };
        for (const m of only(n.members)) {
            if (m === ctor || m.kind === K.SemicolonClassElement) continue;
            const on = isStatic(m) ? 'class_t' : 'proto_t', k = m.kind === K.Constructor ? { c: 'js::key("constructor")', plain: 'constructor' } : this.key(m.name);
            c += `let k_t = ${k.c};\n`;
            if (m.kind === K.MethodDeclaration || m.kind === K.Constructor) c += `js::define_method(&${on}, k_t.clone(), ${this.closure(m, k.plain ?? '', k.plain === undefined ? 'k_t' : undefined)})?;\n`;
            else { const get = m.kind === K.GetAccessor, f = this.closure(m, `${get ? 'get' : 'set'} ${k.plain}`, k.plain === undefined ? `js::called("${get ? 'get' : 'set'}", &k_t)` : undefined); c += `js::define_accessor(&${on}, k_t.clone(), ${get ? `Some(${f}), None` : `None, Some(${f})`})?;\n`; }
        }
        this.fn = was;
        return `${c}${self ? `${self}.set(class_t.clone());\n` : ''}class_t }`;
    }

    // ---- statements --------------------------------------------------------------------------------------------------

    private comments(n: Node): string {
        const text: string = this.sf.text;
        return [...(getLeadingCommentRanges(text, n.pos) ?? [])].map((r: any) => {
            const c = text.slice(r.pos, r.end);
            if (c.startsWith('//')) return `// ${c.slice(2).trim()}\n`;
            const lines = c.slice(2, -2).split(/\r?\n/).map(x => x.replace(/^\s*\*+ ?/, '').trimEnd());
            while (lines.length && !lines[0].trim()) lines.shift(); while (lines.length && !lines.at(-1)!.trim()) lines.pop();
            return lines.map(x => `// ${x}`.trimEnd() + '\n').join('');
        }).join('');
    }
    /** A function's or a block's statements, with what they declare made first where it has to be. */
    private body(all: Node[], scope: Scope): string { return this.withScope(scope, () => this.bodyOf(all, scope)); }
    private bodyOf(all: Node[], scope: Scope): string {
        let c = '';
        const inPlace = new Set<Node>();
        for (const b of scope.names.values()) {
            if (b.kind === 'var') {
                const first = b.decls[0], by = (r: Binding['refs'][0]) => { let f = r.fn, at = r.at; while (f !== scope.fn) { at = f.node.kind === K.FunctionDeclaration ? -1 : f.node.getStart(this.sf); f = f.parent!; } return at; };
                if (first.top && first.node.name.kind === K.Identifier && b.refs.every(r => by(r) >= first.end) && b.decls.every(d => d.node.kind === K.VariableDeclaration)) inPlace.add(first.node);
                else c += this.start({ ...b, refs: [{ write: true } as any] }, UNDEFINED);
            } else if (['let', 'const', 'class'].includes(b.kind) && b.checked) c += `let ${this.rust(b)} = js::Var::unset();\n`;
            else if (b.kind === 'function' && b.cell) c += `let ${this.rust(b)} = js::Var::new(${UNDEFINED});\n`;
        }
        this.placed = new Set([...this.placed, ...inPlace]);
        for (const s of all) if (s.kind === K.FunctionDeclaration) c += this.attempt(() => {
            const b = this.scopeOf(scope, s.name.text), f = this.closure(s, s.name.text), doc = this.comments(s);
            if (b.decls.filter(d => d.node.kind === K.FunctionDeclaration && all.includes(d.node)).at(-1)!.node !== s) return '';
            // `export function f` and `export default function f`: what `import` gives has it by that name
            const out = exported(s) ? `js::put(exports, ${quote(s.modifiers.some((m: Node) => m.kind === K.DefaultKeyword) ? 'default' : s.name.text)}, ${b.cell ? `${this.rust(b)}.get()` : `${this.rust(b)}.clone()`})?;\n` : '';
            if (out && b.refs.some(r => r.write)) this.no(s, 'an export that changes');
            return doc + (b.cell ? `${this.rust(b)}.set(${f});\n` : b.kind === 'var' || b.kind === 'param' ? `${this.rust(b)} = ${f};\n` : `let ${b.refs.some(r => r.write) || b.decls.some(d => d.node.kind === K.VariableDeclaration && d.init) ? 'mut ' : ''}${this.rust(b)} = ${f};\n`) + out;
        });
        for (const s of all) if (s.kind !== K.FunctionDeclaration) c += this.attempt(() => { const doc = this.comments(s), x = this.statement(s); return x ? doc + x + '\n' : ''; });
        return c;
    }
    private placed = new Set<Node>();
    private scopeOf(scope: Scope | undefined, name: string): Binding { for (let s = scope; s; s = s.parent ?? s.fn.outer) { const b = s.names.get(name); if (b) return b; } throw new Error(`no ${name}`); }
    private block(n: Node): string {
        if (n.kind !== K.Block) return this.attempt(() => this.statement(n)) + '\n';
        return this.body(only(n.statements), this.scopes.scopes.get(n)!);
    }
    private declareList(l: Node, scope: Scope): string {
        const lexical = l.flags & 7;
        return l.declarations.map((d: Node) => {
            const init = (id: Node, v: string): string => {
                const b = this.scopeOf(scope, id.text);
                if (lexical) return b.checked ? `${this.rust(b)}.set(${v});\n` : this.start(b, v);
                if (this.placed.has(d)) return this.start(b, v);
                return b.cell ? `${this.rust(b)}.set(${v});\n` : `${this.rust(b)} = ${v};\n`;
            };
            if (d.name.kind !== K.Identifier) { const t = this.tmp('from'); return `let ${t} = ${this.value(d.initializer)};\n${this.take(d.name, t, init)}`; }
            if (d.initializer) return init(d.name, this.value(d.initializer, d.name.text));
            return lexical || this.placed.has(d) ? init(d.name, UNDEFINED) : '';
        }).join('');
    }
    /** An expression for what it does. */
    private statementOf(x: Node): string {
        x = this.bare(x);
        if (x.kind === K.BinaryExpression && x.operatorToken.kind === K.EqualsToken) return this.assign(x, false);
        if (x.kind === K.BinaryExpression && x.operatorToken.kind === K.CommaToken) return `${this.statementOf(x.left)} ${this.statementOf(x.right)}`;
        if (x.kind === K.BinaryExpression && x.operatorToken.kind === K.AmpersandAmpersandToken) return `if ${this.condition(x.left)} { ${this.statementOf(x.right)} }`;
        if (x.kind === K.BinaryExpression && x.operatorToken.kind === K.BarBarToken) return `if !${this.paren(this.condition(x.left))} { ${this.statementOf(x.right)} }`;
        if (x.kind === K.ConditionalExpression) return `if ${this.condition(x.condition)} { ${this.statementOf(x.whenTrue)} } else { ${this.statementOf(x.whenFalse)} }`;
        if ((x.kind === K.PrefixUnaryExpression || x.kind === K.PostfixUnaryExpression) && (x.operator === K.PlusPlusToken || x.operator === K.MinusMinusToken) && x.operand.kind === K.Identifier) return this.write(x.operand, `js::step(${this.ref(this.read(x.operand))}, ${x.operator === K.PlusPlusToken ? '1.0' : '-1.0'})?`);
        if (isAssignment(x) && BINARY.has(COMPOUND.get(x.operatorToken.kind)!) && x.left.kind === K.Identifier) return this.write(x.left, `js::${BINARY.get(COMPOUND.get(x.operatorToken.kind)!)![0]}(${this.before(x.left, x.right)}, ${this.ref(this.expr(x.right))})?`);
        if (x.kind === K.StringLiteral) return '';
        const e = this.expr(x);
        if (e.k === 'place') return '';
        return `${/^(if|match|\{|')/.test(e.c) ? `let _ = ${e.c}` : e.c};`;
    }

    // leaving: a closure that stands for a block says how it was left, and the code after it goes on from there
    private leaveReturn(v: string): string {
        const f = this.frames.at(-1)!;
        if (!f.fn) { f.out.add('return'); return `return Ok(js::Flow::Return(${v}));`; }
        return f.module ? `{ let _ = ${v}; return Ok(()); }` : `return Ok(${v});`;
    }
    private leave(t: Target, how: 'break' | 'continue'): string {
        const depth = this.frames.length;
        if (t.depth === depth && !(how === 'continue' && t.skip === 'next')) {
            if (how === 'break') { t.used.add('loop'); return `break 'l${t.id};`; }
            if (t.skip === 'continue') { t.used.add('loop'); return `continue 'l${t.id};`; }
            t.used.add('step'); return `break 'c${t.id};`;
        }
        if (t.skip === 'next' && how === 'continue' && depth === t.depth + 1) return 'return Ok(js::Flow::Next);';
        this.frames.at(-1)!.out.add(`${how} ${t.id}`);
        return `return Ok(js::Flow::${how === 'break' ? 'Break' : 'Continue'}(${t.id}));`;
    }
    /** The code of a closure for a block, and what to do with each way out of it. */
    private inside(f: () => string, own?: Target): { code: string, arms: string[] } {
        const frame: Frame = { fn: false, module: false, out: new Set() };
        this.frames.push(frame);
        let code: string;
        try { code = f(); } finally { this.frames.pop(); }
        const arms = [...frame.out].map(o => {
            if (o === 'return') return `js::Flow::Return(v) => { ${this.leaveReturn('v')} }`;
            const [how, id] = o.split(' '), t = [...this.targets, ...(own ? [own] : [])].find(t => t.id === Number(id))!;
            return `js::Flow::${how === 'break' ? 'Break' : 'Continue'}(${id}) => { ${t === own ? '' : this.leave(t, how as any)} }`;
        });
        return { code, arms };
    }
    private after(arms: string[]): string { return arms.length ? `{ ${arms.join(' ')} _ => {} }` : ''; }

    private loop(skip: Target['skip'], f: (t: Target) => string): string {
        const t: Target = { id: ++this.count, names: this.labels, depth: this.frames.length, loop: true, skip, used: new Set() };
        this.labels = []; this.targets.push(t);
        try { const c = f(t); return `${t.used.has('loop') ? `'l${t.id}: ` : ''}${c}`; } finally { this.targets.pop(); }
    }
    private statement(n: Node): string {
        const labels = this.labels; if (![K.ForStatement, K.ForInStatement, K.ForOfStatement, K.WhileStatement, K.DoStatement, K.LabeledStatement].includes(n.kind)) this.labels = [];
        const scope = this.current ?? this.fn.scope;
        switch (n.kind) {
        case K.EmptyStatement: case K.DebuggerStatement: return '';
        case K.Block: return `{\n${this.block(n)}}`;
        case K.VariableStatement: return this.declareList(n.declarationList, scope);
        case K.ClassDeclaration: { const b = this.scopeOf(scope, n.name.text), v = this.classOf(n, n.name.text); return b.checked ? `${this.rust(b)}.set(${v});` : this.start(b, v); }
        case K.ExpressionStatement: return this.statementOf(n.expression);
        case K.ReturnStatement: return this.leaveReturn(n.expression ? this.value(n.expression) : UNDEFINED);
        case K.ThrowStatement: return `return Err(${this.value(n.expression)});`;
        case K.IfStatement: return `if ${this.condition(n.expression)} {\n${this.block(n.thenStatement)}}${n.elseStatement ? ` else {\n${this.block(n.elseStatement)}}` : ''}`;
        case K.WhileStatement: return this.loop('continue', () => `while ${this.condition(n.expression)} {\n${this.block(n.statement)}}`);
        case K.DoStatement: return this.loop('break', t => { const b = this.block(n.statement); return `loop {\n${this.step(t, b)}if !${this.paren(this.condition(n.expression))} { break; }\n}`; });
        case K.ForStatement: return this.forLoop(n);
        case K.ForInStatement: case K.ForOfStatement: return this.forEach(n);
        case K.SwitchStatement: return this.choose(n);
        case K.TryStatement: return this.attemptOf(n);
        case K.LabeledStatement: {
            const s = n.statement;
            if ([K.ForStatement, K.ForInStatement, K.ForOfStatement, K.WhileStatement, K.DoStatement, K.LabeledStatement].includes(s.kind)) { this.labels = [...labels, n.label.text]; return this.statement(s); }
            const t: Target = { id: ++this.count, names: [...labels, n.label.text], depth: this.frames.length, loop: false, skip: 'break', used: new Set() };
            this.targets.push(t);
            try { const c = this.statement(s); return t.used.has('loop') ? `'l${t.id}: { ${c} }` : c; } finally { this.targets.pop(); }
        }
        case K.BreakStatement: case K.ContinueStatement: {
            const how = n.kind === K.BreakStatement ? 'break' : 'continue', t = [...this.targets].reverse().find(t => n.label ? t.names.includes(n.label.text) : t.loop || how === 'break' && !t.names.length);
            return t ? this.leave(t, how) : this.no(n, 'nothing to leave');
        }
        default: return this.no(n, `${K[n.kind]}`);
        }
    }
    private current?: Scope;
    /** A loop's body, when `continue` has to go on to what comes after it. */
    private step(t: Target, body: string): string { return t.used.has('step') ? `'c${t.id}: {\n${body}}\n` : t.skip === 'break' && /\blet\b/.test(body) ? `{\n${body}}\n` : body; }
    private withScope<T>(s: Scope, f: () => T): T { const was = this.current; this.current = s; try { return f(); } finally { this.current = was; } }
    private forLoop(n: Node): string {
        const scope = this.scopes.scopes.get(n)!;
        return this.withScope(scope, () => {
            const labels = this.labels; this.labels = [];
            const head = !n.initializer ? '' : n.initializer.kind === K.VariableDeclarationList ? this.declareList(n.initializer, scope) : `${this.statementOf(n.initializer)}\n`;
            this.labels = labels;
            // each turn has its own copy of a `let` that a function takes
            const fresh = [...scope.names.values()].filter(b => b.cell).map(b => `let ${this.rust(b)} = js::Var::new(${this.rust(b)}.get());\n`).join('');
            if (fresh && [...scope.names.values()].some(b => b.checked)) this.no(n, 'a loop variable that is read before it is made');
            const l = (fresh ? [...scope.names.values()].filter(b => b.cell).map(b => `${this.rust(b)} = js::Var::new(${this.rust(b)}.get());\n`).join('') : '') + this.loop('break', t => {
                const b = this.block(n.statement), more = n.incrementor ? `${this.statementOf(n.incrementor)}\n` : '';
                if (fresh) { const carry = [...scope.names.values()].filter(b => b.cell).map(b => this.rust(b)); return `loop {\n${n.condition ? `if !${this.paren(this.condition(n.condition))} { break; }\n` : ''}${this.step(t, b)}${carry.map(r => `${r} = js::Var::new(${r}.get());\n`).join('')}${more}}`; }
                return `${n.condition ? `while ${this.condition(n.condition)}` : 'loop'} {\n${this.step(t, b)}${more}}`;
            });
            const cells = fresh ? head.replace(/^let (?!mut )/gm, 'let mut ') : head;
            return head && n.initializer.flags & 7 ? `{\n${cells}${l}\n}` : `${head}${l}`;
        });
    }
    private forEach(n: Node): string {
        if (n.awaitModifier) this.no(n, 'for await');
        const scope = this.scopes.scopes.get(n)!, h = n.initializer;
        return this.withScope(scope, () => {
            const on = this.own(this.expr(n.expression));
            const bind = (): string => {
                if (h.kind !== K.VariableDeclarationList) { const x = this.bare(h); return x.kind === K.Identifier ? `${this.write(x, 'item_t')}\n` : this.no(h, 'a loop that sets this'); }
                const d = h.declarations[0], lexical = h.flags & 7;
                const set = (id: Node, v: string): string => { const b = this.scopeOf(scope, id.text); return lexical ? this.start(b, v) : b.cell ? `${this.rust(b)}.set(${v});\n` : `${this.rust(b)} = ${v};\n`; };
                return d.name.kind === K.Identifier ? set(d.name, 'item_t') : this.take(d.name, 'item_t', set);
            };
            if (n.kind === K.ForInStatement) return this.loop('continue', () => `for item_t in js::for_in(&${on})? {\n${bind()}${this.block(n.statement)}}`);
            let arms: string[] = [];
            const c = this.loop('next', t => { const r = this.inside(() => `${bind()}${this.block(n.statement)}Ok(js::Flow::Next)\n`, t); arms = r.arms; return `js::for_of(&${on}, |item_t| {\n${r.code}})?`; });
            return arms.length ? `match ${c} ${this.after(arms)}` : `${c};`;
        });
    }
    private choose(n: Node): string {
        const t: Target = { id: ++this.count, names: [], depth: this.frames.length, loop: false, skip: 'break', used: new Set() };
        this.targets.push(t);
        try {
            const on = this.value(n.expression), all: Node[] = [...n.caseBlock.clauses], scope = this.scopes.scopes.get(n.caseBlock)!;
            return this.withScope(scope, () => {
                const tests = all.map((c, i) => c.kind === K.CaseClause ? `if js::strict_equals(&on_t, &${this.value(c.expression)}) { ${i} }` : '').filter(Boolean), dflt = all.findIndex(c => c.kind !== K.CaseClause);
                let c = `let on_t = ${on};\n${this.body([], scope)}`;
                c += all.flatMap(x => only(x.statements)).filter(s => s.kind === K.FunctionDeclaration).length ? this.no(n, 'a function declared in a switch') : '';
                // a clause that does not leave goes on into the next
                c += `let at_t = ${tests.length ? `${tests.join(' else ')} else { ${dflt < 0 ? all.length : dflt} }` : `${Math.max(dflt, 0)}`};\n`;
                all.forEach((x, i) => { if (x.statements.length) c += `if at_t <= ${i} {\n${only(x.statements).map((s: Node) => this.attempt(() => `${this.comments(s)}${this.statement(s)}\n`)).join('')}}\n`; });
                return `${t.used.has('loop') ? `'l${t.id}: ` : ''}{\n${c}}`;
            });
        } finally { this.targets.pop(); }
    }
    private attemptOf(n: Node): string {
        const tried = this.inside(() => `${this.block(n.tryBlock)}${this.ends(n.tryBlock.statements) ? '' : 'Ok(js::Flow::Next)\n'}`);
        const run = (c: string) => `(|| -> Result<js::Flow, js::Value> {\n${c}})()`;
        const caught = (): string => {
            const k = n.catchClause, scope = this.scopes.scopes.get(k)!, d = k.variableDeclaration;
            const set = (id: Node, v: string) => this.start(scope.names.get(id.text)!, v);
            return this.withScope(scope, () => `${d ? d.name.kind === K.Identifier ? set(d.name, 'e_t') : this.take(d.name, 'e_t', set) : ''}${this.block(k.block)}`);
        };
        if (!n.finallyBlock) {
            const arms = tried.arms.map(a => a.replace(/^(js::Flow::\w+\(\w+\))/, 'Ok($1)'));
            return `match ${run(tried.code)} {\nErr(e_t) => {\n${caught()}}\n${arms.join('\n')}\n_ => {}\n}`;
        }
        let c = `let done_t = ${run(tried.code)};\n`, arms = tried.arms;
        if (n.catchClause) {
            const r = this.inside(() => `${caught()}${this.ends(n.catchClause.block.statements) ? '' : 'Ok(js::Flow::Next)\n'}`);
            c += `let done_t = match done_t { Err(e_t) => ${run(r.code)}, ok => ok };\n`;
            arms = [...new Set([...arms, ...r.arms])];
        }
        return `{\n${c}${this.withScope(this.scopes.scopes.get(n.finallyBlock)!, () => `{\n${this.block(n.finallyBlock)}}\n`)}${arms.length ? `match done_t? ${this.after(arms)}` : 'done_t?;'}\n}`;
    }
}
