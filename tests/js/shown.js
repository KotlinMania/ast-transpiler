/*---
description: An error message shows an object the way V8 does
flags: [onlyStrict]
---*/
function Named() {} class Two {}
function say(f) { try { f(); } catch (e) { return e.message; } }
function fixed(o) { return Object.defineProperty(o, 'x', { value: 1 }); }
var all = [fixed({}), fixed([]), fixed(new Named()), fixed(new Two()), fixed(new Map()), fixed(Object.create(null)), fixed(Object.create(new Set())), fixed(function () { return 1; }), fixed(/r/), fixed(new Date(0)), fixed(new String('s')), fixed(new Number(1)), fixed(Math), fixed(Object.create({ toString: null })), fixed({ constructor: 1 }), fixed({ [Symbol.toStringTag]: 'T', toString: 1 }), fixed(new Error('m')), fixed(Object.assign(new Named(), { constructor: function () {} }))];
var want = ["#<Object>", "[object Array]", "#<Named>", "#<Two>", "#<Map>", "[object Object]", "#<Set>", "function () { return 1; }", "[object RegExp]", "[object Date]", "[object String]", "[object Number]", "#<Object>", "[object Object]", "[object Object]", "[object T]"];
want.forEach(function (w, i) {
  var kind = typeof all[i];
  assert.sameValue(say(function () { all[i].x = 2; }), "Cannot assign to read only property 'x' of " + kind + " '" + w + "'");
  assert.sameValue(say(function () { delete all[i].x; }), "Cannot delete property 'x' of " + w);
});
assert.sameValue(say(function () { ({ get a() { return 1; } }).a = 2; }), 'Cannot set property a of #<Object> which has only a getter');
assert.sameValue(say(function () { Map.prototype.get.call(new Set(), 1); }), 'Method Map.prototype.get called on incompatible receiver #<Set>');
assert.sameValue(say(function () { Set.prototype.add.call(1); }), 'Method Set.prototype.add called on incompatible receiver 1');
