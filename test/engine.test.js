import test from "node:test";
import assert from "node:assert/strict";
import { simulate, ProgramError } from "../src/engine.js";
import { EXAMPLES } from "../src/examples.js";

const output = (code, clicks) => simulate(code, clicks).trace.at(-1).console.map((l) => l.text);

/** Run the same code for real in Node and collect what it logs. */
async function real(code) {
  const lines = [];
  const log = (...args) => lines.push(args.map(String).join(" "));
  new Function("console", code)({ log });
  await new Promise((r) => setTimeout(r, 150));
  return lines;
}

// These must print in exactly the order the real engine prints them.
const SAME_AS_NODE = {
  "timers, promises and sync code": `
    console.log("a"); setTimeout(() => console.log("b"), 0);
    Promise.resolve().then(() => console.log("c")).then(() => console.log("d"));
    queueMicrotask(() => console.log("e")); console.log("f");`,
  "await interleaving": `
    async function one() { console.log(1); await two(); console.log(2); }
    async function two() { console.log(3); await null; console.log(4); }
    one(); Promise.resolve().then(() => console.log(5)).then(() => console.log(6)).then(() => console.log(7));
    console.log(8);`,
  "returning a promise from async costs extra ticks": `
    const tick = (n, p = Promise.resolve()) => { for (let i = 0; i < n; i++) p = p.then(() => console.log("tick", i)); };
    (async () => Promise.resolve())().then(() => console.log("async return"));
    Promise.resolve().then(() => Promise.resolve()).then(() => console.log("then return"));
    tick(8);`,
  "finally timing": `
    Promise.resolve("v").finally(() => console.log("fin")).then((v) => console.log(v));
    let p = Promise.resolve(); for (let i = 0; i < 6; i++) p = p.then(() => console.log(i));`,
  "rejection travels to catch": `
    Promise.reject(new Error("x")).then(() => console.log("no")).catch((e) => console.log(e.message)).finally(() => console.log("f"));
    Promise.resolve().then(() => console.log(1)).then(() => console.log(2)).then(() => console.log(3));`,
  "try, catch and finally around await": `
    const boom = async () => { await null; throw new Error("boom"); };
    async function main() { try { await boom(); } catch (e) { console.log("caught", e.message); return "r"; } finally { console.log("fin"); } }
    main().then(console.log);`,
  "combinators": `
    const later = (v, ms) => new Promise((r) => setTimeout(() => r(v), ms));
    Promise.all([later("a", 30), "b", later("c", 5)]).then((v) => console.log("all " + v));
    Promise.race([later("slow", 30), later("fast", 5)]).then((v) => console.log("race " + v));
    Promise.any([Promise.reject(1), later("any", 10)]).then((v) => console.log(v));
    Promise.allSettled([1, Promise.reject(2)]).then((r) => console.log(r.map((x) => x.status).join()));`,
  "combinator ticks": `
    Promise.all([1, 2]).then(() => console.log("all")); Promise.race([1]).then(() => console.log("race"));
    let p = Promise.resolve(); for (let i = 0; i < 4; i++) p = p.then(() => console.log(i));`,
  "thenables": `
    Promise.resolve({ then(r) { console.log("then called"); r("value"); } }).then((v) => console.log(v));
    Promise.resolve().then(() => console.log(1)).then(() => console.log(2)).then(() => console.log(3));`,
  "var and let in loops": `
    for (var i = 0; i < 3; i++) setTimeout(() => console.log("var", i), 0);
    for (let j = 0; j < 3; j++) setTimeout(() => console.log("let", j), 0);`,
  "intervals that clear themselves": `
    let n = 0; const id = setInterval(() => { console.log(++n); if (n === 3) clearInterval(id); }, 5);`,
  "cleared timers": `const id = setTimeout(() => console.log("no"), 5); setTimeout(() => console.log("yes"), 10); clearTimeout(id);`,
  "language features": `
    const { a, b: [c, ...d], ...rest } = { a: 1, b: [2, 3, 4], e: 5 };
    console.log(a, c, d.length, rest.e, \`t\${a + c}\`);
    const o = { n: 2, twice() { return this.n * 2; } }; console.log(o.twice(), o.nope?.deep.er, o?.n ?? 9);
    console.log([3, 1, 2].map((x) => x * 2).filter((x) => x > 2).reduce((s, x) => s + x, 0));
    switch (a) { case 0: console.log("zero"); case 1: console.log("one"); case 2: console.log("two"); break; default: console.log("d"); }
    let k = 0; while (true) { if (++k > 3) break; if (k === 2) continue; console.log(k); }
    const fact = (n) => (n < 2 ? 1 : n * fact(n - 1)); console.log(fact(5), typeof fact, typeof missing);`,
};

for (const [name, code] of Object.entries(SAME_AS_NODE)) {
  test(`matches Node: ${name}`, async () => {
    const expected = await real(code);
    assert.ok(expected.length > 0);
    assert.deepEqual(output(code), expected);
  });
}

const example = (id) => EXAMPLES.find((e) => e.id === id).code;

test("examples print in the order their text promises", () => {
  assert.deepEqual(output(example("timer-vs-promise")).map((l) => l[0]), ["1", "2", "3", "4"]);
  assert.deepEqual(output(example("await")).map((l) => l[0]), ["1", "2", "3", "4"]);
  assert.deepEqual(output(example("queue-jumping")), ["then 1", "then 2", "first timer", "microtask", "second timer"]);
  assert.deepEqual(output(example("blocking")), ["busy for 50 ms", "I asked for 10 ms"]);
  assert.deepEqual(output(example("fetch")), ["still responsive", "timer", "loaded Ada"]);
  assert.deepEqual(output(example("frames")), ["task", "frame callback", "microtask before paint", "after paint"]);
});

test("microtask starvation hits the step limit instead of hanging", () => {
  const { trace, limited } = simulate(example("starvation"));
  assert.ok(limited);
  assert.equal(trace.at(-1).tasks.length, 1);
  assert.equal(trace.at(-1).console.length, 0);
});

test("silent infinite loops are stopped too", () => assert.ok(simulate("while (true) {}").limited));

test("a click becomes a task without changing earlier steps", () => {
  const code = example("clicks");
  const before = simulate(code).trace;
  const at = before.findIndex((s) => s.listeners > 0);
  const after = simulate(code, [at]).trace;
  assert.deepEqual(after.slice(0, at + 1), before.slice(0, at + 1));
  assert.equal(after[at + 1].tasks[0].kind, "click");
  assert.deepEqual(after.at(-1).console.map((l) => l.text), ["ready for clicks", "clicked", "microtask", "timer"]);
});

test("a click wakes an idle loop", () => {
  const code = example("clicks");
  const end = simulate(code).trace.length - 1;
  assert.deepEqual(output(code, [end]), ["ready for clicks", "timer", "clicked", "microtask"]);
});

test("microtasks run between listeners for a real click but not for button.click()", () => {
  const code = `
    button.addEventListener("click", () => { queueMicrotask(() => console.log("m1")); console.log("l1"); });
    button.addEventListener("click", () => { queueMicrotask(() => console.log("m2")); console.log("l2"); });`;
  assert.deepEqual(output(code, [simulate(code).trace.length - 1]), ["l1", "m1", "l2", "m2"]);
  assert.deepEqual(output(code + "button.click();"), ["l1", "l2", "m1", "m2"]);
});

test("uncaught errors are reported and the loop carries on", () => {
  assert.deepEqual(output(`setTimeout(() => console.log("ok"), 0); null.x;`), [
    "Uncaught TypeError: Cannot read properties of null (reading 'x')", "ok"]);
  assert.deepEqual(output(`Promise.reject(new Error("e"));`), ["Uncaught (in promise) Error: e"]);
  assert.deepEqual(output(`function f() { f(); } f();`), ["Uncaught RangeError: Maximum call stack size exceeded"]);
});

test("the stack is unwound when an error is caught after an await", () => {
  const code = `function bad() { throw new Error("e"); }
    async function main() { try { await null; bad(); } catch { console.log("c"); } } main();`;
  const logged = simulate(code).trace.find((s) => s.note.startsWith('console.log prints "c"'));
  assert.deepEqual(logged.stack.map((f) => f.label), ["resume main()", 'console.log("c")']);
});

test("programs it can't run are reported with a line", () => {
  for (const [code, line] of [["let a = ;", 1], ["\nclass A {}", 2], ["await 1", 1], ["x = /a/", 1]]) {
    assert.throws(() => simulate(code), (e) => e instanceof ProgramError && e.line === line, code);
  }
});

test("visualized code cannot reach the host page", () => {
  for (const code of [
    `[].constructor.constructor("return 1")()`, `"".constructor("x")`, `(() => {}).constructor("x")()`,
    `({}).__proto__.x`, `console.log.constructor("x")()`, `[].map.call([])`, `window.alert(1)`,
  ]) assert.match(output(code)[0] ?? "", /^Uncaught (TypeError|ReferenceError)/, code);
});
