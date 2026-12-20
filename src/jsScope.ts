// Which variable each name in a JavaScript file stands for, and how that variable has to be kept in Rust.
//
// A JavaScript function shares the variables around it. A Rust closure either copies them or shares a cell. A variable
// that no function changes after others have taken it can be copied; any other that is shared is a `js::Var`.
import { SyntaxKind as K } from 'typescript/ast';

type Node = any;
export interface FnInfo { node: Node, parent?: FnInfo, strict: boolean, arrow: boolean, captures: Set<Binding>, scope: Scope, simple: boolean, args?: Binding, outer?: Scope }
export interface Scope { parent?: Scope, fn: FnInfo, names: Map<string, Binding>, node: Node }
export interface Ref { node: Node, fn: FnInfo, write: boolean, at: number }
export interface Binding {
    name: string, kind: 'var' | 'let' | 'const' | 'class' | 'param' | 'function' | 'catch' | 'self' | 'this' | 'arguments' | 'newTarget' | 'module' | 'exports',
    scope: Scope, decls: { node: Node, start: number, end: number, loop: boolean, init: boolean, top: boolean }[], refs: Ref[],
    cell: boolean, checked: boolean, shared: boolean,
}

export const isFunction = (n: Node): boolean => [K.FunctionDeclaration, K.FunctionExpression, K.ArrowFunction, K.MethodDeclaration, K.GetAccessor, K.SetAccessor, K.Constructor].includes(n.kind);
const isLoop = (n: Node): boolean => [K.ForStatement, K.ForInStatement, K.ForOfStatement, K.WhileStatement, K.DoStatement].includes(n.kind);
export const isAssignment = (n: Node): boolean => n.kind === K.BinaryExpression && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment;
const directive = (body: Node): boolean => { for (const s of body?.statements ?? []) { if (s.kind !== K.ExpressionStatement || s.expression.kind !== K.StringLiteral) return false; if (s.expression.text === 'use strict') return true; } return false; };

export class Scopes {
    fns = new Map<Node, FnInfo>();
    scopes = new Map<Node, Scope>();
    refs = new Map<Node, Binding>();
    bindings: Binding[] = [];
    module: FnInfo;

    /** `refuse` notes what has no rule. The walk goes on, so that one look finds everything. */
    constructor(private sf: Node, private refuse: (n: Node, what: string) => void, strict = false) {
        this.module = this.fn(sf, undefined, strict || directive(sf), false);
        for (const name of ['module', 'exports'] as const) this.declare(this.module.scope, name, name, sf, false, true);
        this.hoist(sf, this.module.scope, true, false);
        for (const s of sf.statements) this.declareIn(s, this.module.scope, false);
        for (const s of sf.statements) this.visit(s, this.module.scope);
        this.decide();
    }
    private start(n: Node): number { return n.getStart ? n.getStart(this.sf) : n.pos; }
    private fn(node: Node, parent: FnInfo | undefined, strict: boolean, arrow: boolean): FnInfo {
        const simple = (node.parameters ?? []).every((p: Node) => p.name.kind === K.Identifier && !p.initializer && !p.dotDotDotToken);
        const info: FnInfo = { node, parent, strict, arrow, captures: new Set(), scope: undefined as any, simple };
        info.scope = { fn: info, names: new Map(), node };
        this.fns.set(node, info); this.scopes.set(node, info.scope);
        return info;
    }
    private declare(scope: Scope, name: string, kind: Binding['kind'], node: Node, loop: boolean, top: boolean, init = false): Binding {
        let b = scope.names.get(name);
        if (b && b.kind === 'self') b = undefined;
        if (!b) { b = { name, kind, scope, decls: [], refs: [], cell: false, checked: false, shared: false }; scope.names.set(name, b); this.bindings.push(b); }
        else if (kind === 'function') b.kind = b.kind === 'param' ? 'param' : 'function';
        b.decls.push({ node, start: this.start(node), end: node.end, loop, init, top });
        return b;
    }
    private names(pattern: Node, f: (id: Node) => void): void {
        if (pattern.kind === K.Identifier) f(pattern);
        else for (const e of pattern.elements) if (e.name) this.names(e.name, f);
    }
    /** `var`, wherever it stands in a function, belongs to the function. So does a function in a block of sloppy code. */
    private hoist(n: Node, scope: Scope, top: boolean, loop: boolean): void {
        n.forEachChild((c: Node) => {
            if (c.kind === K.VariableDeclarationList && !(c.flags & 7)) for (const d of c.declarations) this.names(d.name, id => this.declare(scope, id.text, 'var', d, loop || isLoop(n), top && n.kind === K.VariableStatement, !!d.initializer || isLoop(n) && n.kind !== K.ForStatement));
            if (c.kind === K.FunctionDeclaration && !top && !scope.fn.strict) this.declare(scope, c.name.text, 'var', c, true, false, true);
            if (isFunction(c) || c.kind === K.ClassDeclaration || c.kind === K.ClassExpression) return;
            this.hoist(c, scope, top && c.kind === K.VariableStatement, loop || isLoop(c));
        });
    }
    /** What a statement declares in the block it stands in. */
    private declareIn(s: Node, scope: Scope, loop: boolean): void {
        if (s.kind === K.VariableStatement && s.declarationList.flags & 7) {
            if (s.declarationList.flags & 4) this.refuse(s, '`using`');
            for (const d of s.declarationList.declarations) this.names(d.name, id => this.declare(scope, id.text, s.declarationList.flags & 2 ? 'const' : 'let', d, loop, false, true));
        } else if (s.kind === K.ClassDeclaration) this.declare(scope, s.name.text, 'class', s, loop, false, true);
        else if (s.kind === K.FunctionDeclaration && (scope.fn.scope === scope || scope.fn.strict)) this.declare(scope, s.name.text, 'function', s, loop, false, true);
        else if (s.kind === K.LabeledStatement) this.declareIn(s.statement, scope, loop);
    }
    private block(node: Node, parent: Scope): Scope { const s: Scope = { parent, fn: parent.fn, names: new Map(), node }; this.scopes.set(node, s); return s; }
    private find(scope: Scope | undefined, name: string): Binding | undefined {
        for (let s = scope; s; s = s.parent ?? s.fn.outer) { const b = s.names.get(name); if (b) return b; }
        return undefined;
    }
    private refer(b: Binding, node: Node, scope: Scope, write: boolean): void {
        b.refs.push({ node, fn: scope.fn, write, at: this.start(node) });
        this.refs.set(node, b);
        for (let f: FnInfo | undefined = scope.fn; f && f !== b.scope.fn; f = f.parent) f.captures.add(b);
    }
    private use(id: Node, scope: Scope, write = false): void {
        const name = id.text;
        let b = this.find(scope, name);
        if (name === 'arguments' && !b) { const f = this.owner(scope.fn); if (f !== this.module) b = f.args ??= this.special(f, 'arguments'); }
        if (b) this.refer(b, id, scope, write);
    }
    /** The function whose `this` and `arguments` an arrow function uses. */
    private owner(f: FnInfo): FnInfo { while (f.arrow && f.parent) f = f.parent; return f; }
    private special(f: FnInfo, kind: 'this' | 'arguments' | 'newTarget'): Binding {
        const had = f.scope.names.get(` ${kind}`);
        if (had) return had;
        const b: Binding = { name: kind, kind, scope: f.scope, decls: [{ node: f.node, start: -1, end: -1, loop: false, init: true, top: true }], refs: [], cell: false, checked: false, shared: false };
        f.scope.names.set(` ${kind}`, b);
        return b;
    }

    private target(n: Node, scope: Scope): void {
        if (n.kind === K.ParenthesizedExpression) return this.target(n.expression, scope);
        if (n.kind === K.Identifier) return this.use(n, scope, true);
        if (n.kind === K.ArrayLiteralExpression) { for (const e of n.elements) this.target(e.kind === K.SpreadElement ? e.expression : e, scope); return; }
        if (n.kind === K.ObjectLiteralExpression) {
            for (const p of n.properties) {
                if (p.name?.kind === K.ComputedPropertyName) this.visit(p.name.expression, scope);
                if (p.kind === K.ShorthandPropertyAssignment) { this.use(p.name, scope, true); if (p.objectAssignmentInitializer) this.visit(p.objectAssignmentInitializer, scope); }
                else this.target(p.kind === K.SpreadAssignment ? p.expression : p.initializer, scope);
            }
            return;
        }
        if (isAssignment(n)) { this.target(n.left, scope); return this.visit(n.right, scope); }
        this.visit(n, scope);
    }
    private pattern(n: Node, scope: Scope): void {
        if (n.kind === K.Identifier || n.kind === K.OmittedExpression) return;
        for (const e of n.elements) {
            if (e.propertyName?.kind === K.ComputedPropertyName) this.visit(e.propertyName.expression, scope);
            if (e.initializer) this.visit(e.initializer, scope);
            if (e.name) this.pattern(e.name, scope);
        }
    }
    private visit(n: Node, scope: Scope): void {
        const on = (c: Node | undefined) => { if (c) this.visit(c, scope); };
        if (isFunction(n)) return this.enter(n, scope);
        switch (n.kind) {
        case K.Identifier: return this.use(n, scope);
        case K.ThisKeyword: return this.refer(this.special(this.owner(scope.fn), 'this'), n, scope, false);
        case K.MetaProperty: return this.refer(this.special(this.owner(scope.fn), 'newTarget'), n, scope, false);
        case K.PropertyAccessExpression:
            if (n.expression.kind === K.Identifier && n.expression.text === 'arguments' && n.name.text === 'length') return this.use(n.expression, scope);
            return on(n.expression);
        case K.ElementAccessExpression:
            on(n.expression); return on(n.argumentExpression);
        case K.PropertyAssignment: if (n.name.kind === K.ComputedPropertyName) on(n.name.expression); return on(n.initializer);
        case K.ShorthandPropertyAssignment: return this.use(n.name, scope);
        case K.LabeledStatement: return on(n.statement);
        case K.BreakStatement: case K.ContinueStatement: return;
        case K.VariableDeclaration: this.pattern(n.name, scope); return on(n.initializer);
        case K.BinaryExpression:
            if (isAssignment(n)) { this.target(n.left, scope); return on(n.right); }
            break;
        case K.PrefixUnaryExpression: case K.PostfixUnaryExpression:
            if (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken) return this.target(n.operand, scope);
            break;
        case K.Block: case K.CaseBlock: {
            const b = this.block(n, scope), all = n.kind === K.Block ? n.statements : n.clauses.flatMap((c: Node) => [...c.statements]);
            for (const s of all) this.declareIn(s, b, false);
            if (n.kind === K.CaseBlock) for (const d of b.names.values()) d.checked = true;
            for (const c of n.kind === K.Block ? n.statements : n.clauses) this.visit(c, b);
            return;
        }
        case K.ForStatement: case K.ForInStatement: case K.ForOfStatement: {
            const b = this.block(n, scope), head = n.initializer;
            if (head?.kind === K.VariableDeclarationList) { if (head.flags & 7) for (const d of head.declarations) this.names(d.name, id => this.declare(b, id.text, head.flags & 2 ? 'const' : 'let', d, false, false, true)); this.visit(head, b); }
            else if (head) n.kind === K.ForStatement ? this.visit(head, b) : this.target(head, b);
            for (const c of n.kind === K.ForStatement ? [n.condition, n.incrementor, n.statement] : [n.expression, n.statement]) if (c) this.visit(c, b);
            return;
        }
        case K.CatchClause: {
            const b = this.block(n, scope);
            if (n.variableDeclaration) { this.names(n.variableDeclaration.name, id => this.declare(b, id.text, 'catch', n.variableDeclaration, false, false, true)); this.pattern(n.variableDeclaration.name, b); }
            return this.visit(n.block, b);
        }
        case K.ClassDeclaration: case K.ClassExpression: {
            if (n.heritageClauses?.length) this.refuse(n, 'a class that extends another');
            const b = this.block(n, scope);
            if (n.name) this.declare(b, n.name.text, 'class', n, false, false, true).checked = true;
            for (const m of n.members) {
                if (m.name?.kind === K.ComputedPropertyName) this.visit(m.name.expression, b);
                if (isFunction(m)) this.enter(m, b, true); else if (m.kind !== K.SemicolonClassElement) this.refuse(m, 'a class field');
            }
            return;
        }
        default:
        }
        n.forEachChild((c: Node) => { this.visit(c, scope); });
    }
    private enter(n: Node, scope: Scope, strict = false): void {
        if (n.asteriskToken) this.refuse(n, 'a generator');
        if ((n.modifiers ?? []).some((m: Node) => m.kind === K.AsyncKeyword)) this.refuse(n, 'an async function');
        const f = this.fn(n, scope.fn, scope.fn.strict || strict || directive(n.body), n.kind === K.ArrowFunction);
        f.outer = scope;
        if (n.name?.kind === K.ComputedPropertyName && n.kind !== K.FunctionDeclaration && !strict) this.visit(n.name.expression, scope);
        for (const p of n.parameters) this.names(p.name, id => this.declare(f.scope, id.text, 'param', p, false, true, true));
        if (n.kind === K.FunctionExpression && n.name && !f.scope.names.has(n.name.text)) this.declare(f.scope, n.name.text, 'self', n, false, true, true);
        if (n.body.kind === K.Block) { this.hoist(n.body, f.scope, true, false); for (const s of n.body.statements) this.declareIn(s, f.scope, false); }
        for (const p of n.parameters) { this.pattern(p.name, f.scope); if (p.initializer) this.visit(p.initializer, f.scope); }
        if (n.body.kind === K.Block) for (const s of n.body.statements) this.visit(s, f.scope); else this.visit(n.body, f.scope);
        if (f.args) this.share(f);
    }
    /** In a function that is not strict, `arguments[0]` and the first parameter are one variable. */
    private share(f: FnInfo): void {
        // `arguments.length` and reading `arguments[i]` leave it alone; anything else may write through it
        let loose = false;
        const look = (n: Node, parent: Node): void => {
            if (n.kind === K.Identifier && n.text === 'arguments') loose ||= !(parent.kind === K.PropertyAccessExpression && parent.name.text === 'length' || parent.kind === K.ElementAccessExpression && parent.expression === n);
            const changed = isAssignment(n) ? n.left : [K.PrefixUnaryExpression, K.PostfixUnaryExpression].includes(n.kind) ? n.operand : n.kind === K.DeleteExpression ? n.expression : undefined;
            if (changed && [K.ElementAccessExpression, K.PropertyAccessExpression].includes(changed.kind) && changed.expression.text === 'arguments') loose = true;
            n.forEachChild((c: Node) => { if (!isFunction(c) || c.kind === K.ArrowFunction) look(c, n); });
        };
        look(f.node.body, f.node);
        const params = [...f.scope.names.values()].filter(b => b.kind === 'param');
        if (!f.strict && f.simple && params.length && (params.some(b => b.refs.some(r => r.write)) || loose)) for (const b of params) b.shared = b.cell = true;
    }

    /** The outermost function that `ref` stands in, below the one that declares the variable. */
    private taker(b: Binding, r: Ref): FnInfo | undefined { let at: FnInfo | undefined; for (let f: FnInfo | undefined = r.fn; f && f !== b.scope.fn; f = f.parent) at = f; return at; }
    private decide(): void {
        for (const b of this.bindings) {
            const end = Math.min(...b.decls.map(d => d.end)), writes = b.refs.filter(r => r.write);
            const taken = b.refs.map(r => ({ r, by: this.taker(b, r) })).filter(x => x.by);
            // a function declaration is there from the start of its block
            const from = (f: FnInfo) => f.node.kind === K.FunctionDeclaration ? -1 : this.start(f.node);
            const lexical = ['let', 'const', 'class'].includes(b.kind);
            if (b.kind === 'self' || b.kind === 'module' || b.kind === 'exports') { if (writes.length) b.kind === 'self' ? this.refuse(writes[0].node, 'a function expression that assigns its own name') : b.cell = taken.length > 0; continue; }
            const early = lexical && b.refs.some(r => { const by = this.taker(b, r); return by ? from(by) < end : r.at < end; });
            b.checked ||= early;
            if (b.kind === 'class' && b.scope.node.name && b.scope.node.kind !== K.SourceFile && (b.scope.node.kind === K.ClassDeclaration || b.scope.node.kind === K.ClassExpression)) { b.cell = true; continue; }
            if (b.checked) { b.cell = true; continue; }
            if (!taken.length) continue;
            if (b.kind === 'function') b.cell ||= writes.length > 0 || b.decls.length > 1 || taken.some(x => from(x.by!) < 0);
            else if (b.kind === 'var') b.cell ||= writes.length > 0 || b.decls.filter(d => d.init).length > 1 || b.decls.some(d => d.loop && d.init) || taken.some(x => from(x.by!) < Math.max(...b.decls.map(d => d.end)));
            else b.cell ||= writes.length > 0;
        }
    }
}
