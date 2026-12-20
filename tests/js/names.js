/*---
description: A program's variables are not hidden by the translator's own names
---*/
function every(a, k, v, p, e, on, at, now, was, all, done, item, it, as, steps, from, object, key, next) {
  var r = [];
  r.push(a === 'a' && [k, v, a].every(function (x) { return x.length === 1 && a === 'a' && k === 'k'; }));
  r.push((false || a) === 'a', (null ?? k) === 'k', ('' || (0 || (a && k))) === 'k');
  var o = { x: 1, y: { z: 2 } };
  o[k] = now; r.push(o.k === 'now'); o[k] += was; r.push(o.k === 'nowwas');
  o.x += (function () { return now === 'now' ? 1 : 100; })(); r.push(o.x === 2);
  o[a] = o[k] = (v + was); r.push(o.a === 'vwas' && o.k === 'vwas');
  var n = 0; n += (n++, n) + (now === 'now' ? 1 : 9); r.push(n === 2);
  r.push(o[k].slice(...[1], 4) === 'was', [...[a, k], all].join() === 'a,k,all');
  for (var q of [1]) r.push(item === 'item' && q === 1);
  for (var w in { z: 1 }) r.push(item === 'item' && w === 'z');
  switch (k) { case on: r.push(false); break; case 'k': r.push(on === 'on' && at === 'at'); }
  try { throw 1; } catch (x) { r.push(e === 'e' && x === 1); }
  try { r.push(done === 'done'); } finally { r.push(done === 'done' && e === 'e'); }
  var [g = from, h = key] = []; var { i = object, [k]: j } = { k: steps }; r.push(g === 'from' && h === 'key' && i === 'object' && j === 'steps');
  var l = { [a + k]() { return k; }, get [k]() { return a + v; } }; r.push(l.ak() === 'k' && l.k === 'av');
  class C { [k]() { return k + p; } static [a]() { return a; } } r.push(new C().k() === 'kp' && C.a() === 'a');
  r.push(o?.y?.z === 2 && on === 'on', it === 'it' && as === 'as' && next === 'next');
  return r;
}
var r = every('a', 'k', 'v', 'p', 'e', 'on', 'at', 'now', 'was', 'all', 'done', 'item', 'it', 'as', 'steps', 'from', 'object', 'key', 'next');
r.forEach(function (ok, i) { assert.sameValue(ok, true, 'check ' + i); });
(function (a_t, k_t1, on_t, t, cx, js, crate) { a_t = a_t || 1; assert.sameValue(a_t && k_t1, 2); on_t += t; assert.sameValue(on_t, 7); assert.sameValue([cx, js, crate].join(), '5,6,7'); })(0, 2, 3, 4, 5, 6, 7);
