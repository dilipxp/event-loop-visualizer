// A small JavaScript interpreter with its own event loop.
//
// It runs a program to completion against a virtual clock and records a
// snapshot after every event worth looking at. The page just plays snapshots
// back, which is why stepping backwards and scrubbing come for free.
import { parse } from "../vendor/acorn.mjs";

const MAX_STEPS = 1200;
const MAX_OPS = 200_000;
const MAX_DEPTH = 50;
const FRAME_MS = 16;
const FETCH_MS = 100;

/** A value thrown by the program being visualized. */
class Thrown {
  constructor(value) { this.value = value; }
}
/** Stops the simulation because it will not end by itself. */
class LimitReached extends Error {}
/** A problem with the program that we report instead of running it. */
export class ProgramError extends Error {
  constructor(message, line) {
    super(message);
    this.line = line;
  }
}

class Scope {
  constructor(parent, isFunction = false) {
    this.parent = parent;
    this.isFunction = isFunction;
    this.vars = new Map();
  }
  find(name) {
    for (let s = this; s; s = s.parent) if (s.vars.has(name)) return s.vars.get(name);
    return null;
  }
  declare(name, value, constant = false) { this.vars.set(name, { value, constant }); }
  functionScope() {
    let s = this;
    while (!s.isFunction && s.parent) s = s.parent;
    return s;
  }
}

class UserFn {
  constructor(node, scope) {
    this.node = node;
    this.scope = scope;
    this.name = node.id?.name ?? "";
  }
}
class NativeFn {
  constructor(name, call) {
    this.name = name;
    this.call = call; // (self, args, frame) => value
    this.props = Object.create(null);
  }
}
class SimError {
  constructor(name, message) {
    this.name = name;
    this.message = message;
  }
}
class SimPromise {
  state = "pending";
  value = undefined;
  reactions = [];
  handled = false;
}

const isFn = (v) => v instanceof UserFn || v instanceof NativeFn;
const isNil = (v) => v === null || v === undefined;
const isRecord = (v) => v !== null && typeof v === "object" && Object.getPrototypeOf(v) === null;
const record = (props) => Object.assign(Object.create(null), props);
const shorten = (text, max = 44) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
};

export function format(v, nested = false, depth = 0) {
  if (typeof v === "string") return nested ? `'${v}'` : v;
  if (Object.is(v, -0)) return "-0";
  if (v instanceof SimError) return `${v.name}${v.message ? ": " + v.message : ""}`;
  if (v instanceof SimPromise) {
    if (v.state === "pending") return "Promise { <pending> }";
    return `Promise { ${v.state === "rejected" ? "<rejected> " : ""}${format(v.value, true, depth + 1)} }`;
  }
  if (isFn(v)) return v.name ? `[Function: ${v.name}]` : "[Function (anonymous)]";
  if (v !== null && typeof v === "object") {
    if (depth > 2) return Array.isArray(v) ? "[Array]" : "[Object]";
    if (Array.isArray(v)) return v.length ? `[ ${v.map((x) => format(x, true, depth + 1)).join(", ")} ]` : "[]";
    const entries = Object.entries(v).map(([k, x]) => `${k}: ${format(x, true, depth + 1)}`);
    return entries.length ? `{ ${entries.join(", ")} }` : "{}";
  }
  return String(v);
}

// ---- checking the program before it runs ---------------------------------

const SUPPORTED = new Set(`Program ExpressionStatement VariableDeclaration VariableDeclarator FunctionDeclaration
FunctionExpression ArrowFunctionExpression BlockStatement ReturnStatement IfStatement ForStatement ForOfStatement
ForInStatement WhileStatement DoWhileStatement BreakStatement ContinueStatement ThrowStatement TryStatement CatchClause
SwitchStatement SwitchCase EmptyStatement Identifier Literal TemplateLiteral TemplateElement ArrayExpression
ObjectExpression Property SpreadElement RestElement ArrayPattern ObjectPattern AssignmentPattern CallExpression
NewExpression MemberExpression ChainExpression AwaitExpression AssignmentExpression UpdateExpression UnaryExpression
BinaryExpression LogicalExpression ConditionalExpression SequenceExpression ThisExpression`.split(/\s+/));

const FRIENDLY = {
  ClassDeclaration: "Classes", ClassExpression: "Classes", YieldExpression: "Generators",
  LabeledStatement: "Labels", TaggedTemplateExpression: "Tagged templates",
};

function eachChild(node, visit) {
  for (const key in node) {
    if (key === "loc") continue;
    const child = node[key];
    if (Array.isArray(child)) child.forEach((c) => c?.type && visit(c));
    else if (child?.type) visit(child);
  }
}

function checkSupported(node, inAsync) {
  const no = (what) => { throw new ProgramError(`${what} can't be visualized yet.`, node.loc.start.line); };
  if (!SUPPORTED.has(node.type)) no(FRIENDLY[node.type] ?? node.type);
  if (node.generator) no("Generators");
  if (node.regex) no("Regular expressions");
  if (node.bigint) no("BigInts");
  if (node.type === "ForOfStatement" && node.await) no("for await loops");
  if (node.type === "Property" && node.kind !== "init") no("Getters and setters");
  if (node.type === "AwaitExpression" && !inAsync) throw new ProgramError("Put await inside an async function.", node.loc.start.line);
  const inner = /Function/.test(node.type) ? node.async : inAsync;
  eachChild(node, (c) => checkSupported(c, inner));
}

function varNames(node, out = []) {
  if (node.type === "VariableDeclaration" && node.kind === "var") node.declarations.forEach((d) => patternNames(d.id, out));
  eachChild(node, (c) => { if (!/Function/.test(c.type)) varNames(c, out); });
  return out;
}

function patternNames(p, out) {
  if (!p) return;
  if (p.type === "Identifier") out.push(p.name);
  else if (p.type === "AssignmentPattern") patternNames(p.left, out);
  else if (p.type === "RestElement") patternNames(p.argument, out);
  else if (p.type === "ArrayPattern") p.elements.forEach((e) => patternNames(e, out));
  else if (p.type === "ObjectPattern") p.properties.forEach((e) => patternNames(e.value ?? e.argument, out));
}

const STRING_METHODS = new Set("toUpperCase toLowerCase trim slice includes startsWith endsWith indexOf split repeat padStart padEnd charAt".split(" "));
const NUMBER_METHODS = new Set("toFixed toString".split(" "));
const ARRAY_METHODS = new Set("push pop shift unshift slice splice concat join includes indexOf reverse".split(" "));
const ARRAY_CALLBACKS = new Set("forEach map filter find findIndex some every reduce".split(" "));

class Simulation {
  trace = [];
  stack = [];
  waiting = []; // timers and requests the browser is handling
  tasks = [];
  micro = [];
  frames = []; // requestAnimationFrame callbacks
  console = [];
  listeners = [];
  rejections = [];
  timers = new Map();
  clock = 0;
  lastFrame = 0;
  phase = "task";
  nextId = 1;
  ops = 0;
  done = false;

  constructor(source, clicks) {
    this.source = source;
    this.clicks = new Set(clicks);
  }

  // ---- recording -------------------------------------------------------

  emit(note, why = "", line) {
    const strip = (list) => list.map(({ id, label, line, due, start, kind }) => ({ id, label, line, due, start, kind }));
    this.trace.push({
      note, why,
      line: line ?? this.stack.at(-1)?.line ?? null,
      phase: this.phase,
      clock: this.clock,
      stack: strip(this.stack),
      waiting: strip(this.waiting),
      tasks: strip(this.tasks),
      micro: strip(this.micro),
      frames: strip(this.frames),
      console: this.console.slice(),
      listeners: this.listeners.length,
      done: this.done,
    });
    if (this.trace.length >= MAX_STEPS) throw new LimitReached();
    if (this.clicks.delete(this.trace.length - 1)) {
      this.done = false;
      this.tasks.push({ id: this.nextId++, kind: "click", label: "click event", line: this.listeners[0]?.line, run: () => this.dispatchClick(true) });
      this.emit("You clicked the button, so a click task joins the task queue.", this.stack.length ? "The click can't interrupt the code that is running. It waits its turn." : "The loop picks it up when its turn comes.");
    }
  }

  print(level, text, line) { this.console.push({ level, text, line, step: this.trace.length }); }

  push(label, line, id = this.nextId++) {
    if (this.stack.length >= MAX_DEPTH) this.fail("RangeError", "Maximum call stack size exceeded");
    this.stack.push({ id, label, line });
  }

  fail(name, message) { throw new Thrown(new SimError(name, message)); }

  text(node, max) { return shorten(this.source.slice(node.start, node.end), max); }
  fnLabel(fn) {
    if (fn.name) return `${fn.name}()`;
    if (!fn.node) return "callback";
    // For anonymous functions the body says more than "() => {" does.
    const { body } = fn.node;
    return body.body?.length ? this.text({ start: body.body[0].start, end: body.body.at(-1).end })
      : body.type === "BlockStatement" ? this.text(fn.node) : this.text(body);
  }
  fnLine(fn) { return fn.node?.loc.start.line; }

  // ---- the event loop --------------------------------------------------

  run(ast) {
    const global = new Scope(null, true);
    this.installGlobals(global);
    try {
      this.emit("Ready. The whole script is the first task.", "Press play, or step through one event at a time.");
      this.push("script", 1);
      this.emit("The script starts running.", "It runs line by line on the call stack, and nothing can interrupt it.");
      this.guard(() => {
        const program = new Scope(global, true);
        varNames(ast).forEach((n) => program.declare(n, undefined));
        this.finish(this.execBody(ast.body, program));
      });
      this.checkpoint("The script has finished");
      this.loop();
    } catch (e) {
      if (e instanceof LimitReached) return { trace: this.trace, limited: true };
      if (e instanceof ProgramError) throw e;
      throw new ProgramError(`The visualizer can't run this program: ${e.message}`);
    }
    return { trace: this.trace, limited: false };
  }

  loop() {
    for (;;) {
      this.collectDue();
      if (this.frames.length && this.frameDue()) { this.renderFrame(); continue; }
      if (this.tasks.length) { this.runTask(this.tasks.shift()); continue; }

      this.phase = "idle";
      const nextTimer = Math.min(...this.waiting.map((w) => w.due));
      const nextFrame = this.frames.length ? (Math.floor(this.clock / FRAME_MS) + 1) * FRAME_MS : Infinity;
      const next = Math.min(nextTimer, nextFrame);
      if (next === Infinity) {
        this.done = true;
        this.emit("Every queue is empty, so the loop is idle.", this.listeners.length ? "It sleeps until something happens. Try clicking the button." : "The program is finished.");
        if (this.tasks.length) continue;
        return;
      }
      this.emit(`Nothing can run yet, so the loop waits ${next - this.clock} ms.`, nextFrame < nextTimer ? "The next thing due is a screen refresh." : "The browser is still working in the background.");
      this.clock = Math.max(this.clock, next);
    }
  }

  frameDue() { return Math.floor(this.clock / FRAME_MS) * FRAME_MS > this.lastFrame; }

  collectDue() {
    const due = this.waiting.filter((w) => w.due <= this.clock).sort((a, b) => a.due - b.due || a.id - b.id);
    for (const item of due) {
      this.waiting.splice(this.waiting.indexOf(item), 1);
      this.tasks.push(item);
      const what = item.kind === "fetch" ? "The response has arrived, so it" : `The ${item.delay} ms timer is up, so its callback`;
      this.emit(`${what} joins the task queue.`, this.stack.length ? "It can't run yet: the call stack has to empty and the microtasks go first." : "");
    }
  }

  runTask(task) {
    this.phase = "task";
    this.push(task.label, task.line, task.id);
    this.emit("The loop takes the oldest task and runs it.", "Only one task runs per trip around the loop.");
    this.guard(task.run);
    this.checkpoint("The task has finished");
  }

  renderFrame() {
    this.lastFrame = Math.floor(this.clock / FRAME_MS) * FRAME_MS;
    const batch = this.frames.slice();
    batch.forEach((item) => {
      const at = this.frames.indexOf(item);
      if (at < 0) return; // cancelled by an earlier callback in this frame
      this.frames.splice(at, 1);
      this.phase = "render";
      this.push(item.label, item.line, item.id);
      this.emit("A screen refresh is due, so the loop runs this frame callback.", "requestAnimationFrame callbacks run just before the browser paints.");
      this.guard(() => this.call(item.fn, [this.clock]));
      this.drain();
    });
    this.phase = "render";
    this.emit("The browser paints the page.", "Painting only happens between tasks, which is why long tasks freeze a page.");
  }

  /** The stack has just emptied: run every microtask before anything else. */
  checkpoint(what) {
    this.phase = "micro";
    const n = this.micro.length;
    this.emit(`${what} and the call stack is empty.`, n ? `Before any other task, the loop runs every microtask. ${n} waiting.` : "No microtasks are waiting, so the loop moves on.");
    this.drain();
  }

  drain() {
    while (this.micro.length) {
      this.phase = "micro";
      const job = this.micro.shift();
      this.push(job.label, job.line, job.id);
      this.emit("The oldest microtask moves to the call stack and runs.", this.tasks.length ? "Tasks keep waiting until the microtask queue is completely empty." : "");
      const note = this.guard(job.run);
      if (note) this.emit(...note);
    }
    for (const p of this.rejections.splice(0)) {
      if (p.handled) continue;
      this.print("error", `Uncaught (in promise) ${format(p.value)}`);
      this.emit("A promise was rejected and nothing caught it.", "Add .catch(), or put the await inside try/catch.");
    }
  }

  /** Run something as the bottom of the stack. An uncaught error ends it, not the loop. */
  guard(fn) {
    try {
      const result = fn();
      this.stack.length = 0;
      return result;
    } catch (e) {
      if (!(e instanceof Thrown)) throw e;
      this.stack.length = 0;
      this.print("error", `Uncaught ${format(e.value)}`);
      this.emit("An error was thrown and nothing caught it.", "The running code stops here, but the event loop keeps going.");
    }
  }

  dispatchClick(fromUser) {
    const listeners = this.listeners.slice();
    listeners.forEach((l, i) => {
      const run = () => this.call(l.fn, [record({ type: "click" })], { label: this.fnLabel(l.fn), line: l.line });
      if (!fromUser) return run();
      if (i > 0) this.push("click event", l.line);
      this.guard(run);
      // The stack is empty between listeners, so microtasks get a turn there too.
      if (i < listeners.length - 1) this.drain();
    });
  }

  // ---- promises --------------------------------------------------------

  queueMicro(label, line, run) { this.micro.push({ id: this.nextId++, label, line, run }); }

  /** Returns how many microtasks were queued by settling. */
  settle(p, state, value) {
    if (p.state !== "pending") return 0;
    p.state = state;
    p.value = value;
    const reactions = p.reactions.splice(0);
    reactions.forEach((r) => this.react(r, p));
    if (state === "rejected" && !p.handled) this.rejections.push(p);
    return reactions.length;
  }

  resolve(p, value) {
    if (value === p) return this.settle(p, "rejected", new SimError("TypeError", "Chaining cycle detected for promise"));
    const isThenable = isRecord(value) && isFn(value.then);
    if (!(value instanceof SimPromise) && !isThenable) return this.settle(p, "fulfilled", value);
    // Resolving with a promise costs an extra microtask, exactly as in the spec.
    const line = this.stack.at(-1)?.line;
    this.queueMicro("follow inner promise", line, () => {
      if (isThenable) {
        const { resolve, reject } = this.resolvers(p);
        try {
          this.call(value.then, [resolve, reject], undefined, value);
        } catch (e) {
          if (!(e instanceof Thrown)) throw e;
          reject.call(undefined, [e.value]);
        }
        return;
      }
      this.subscribe(value, { label: "copy inner result", line, host: (s, v) => this.settledNote(this.settle(p, s, v)) });
    });
    return 1;
  }

  settledNote(queued) {
    return queued ? ["That settles a promise, so the callback waiting on it becomes a microtask.", "It joins the back of the same queue, and still runs before any task."] : undefined;
  }

  react(r, p) {
    const { state, value } = p;
    if (r.host) return this.queueMicro(r.label, r.line, () => r.host(state, value));
    const handler = state === "fulfilled" ? r.onFulfilled : r.onRejected;
    if (!isFn(handler)) {
      return this.queueMicro(state === "fulfilled" ? "pass value along" : "pass error along", r.line, () => this.settledNote(this.settle(r.derived, state, value)));
    }
    this.queueMicro(this.fnLabel(handler), this.fnLine(handler) ?? r.line, () => {
      try {
        return this.settledNote(this.resolve(r.derived, this.call(handler, [value])));
      } catch (e) {
        if (!(e instanceof Thrown)) throw e;
        return this.settledNote(this.settle(r.derived, "rejected", e.value));
      }
    });
  }

  subscribe(p, reaction) {
    p.handled = true;
    if (p.state === "pending") p.reactions.push(reaction);
    else this.react(reaction, p);
  }

  then(p, onFulfilled, onRejected, line) {
    const derived = new SimPromise();
    this.subscribe(p, { onFulfilled, onRejected, derived, line });
    return derived;
  }

  toPromise(value) {
    if (value instanceof SimPromise) return value;
    const p = new SimPromise();
    this.resolve(p, value);
    return p;
  }

  resolvers(p) {
    let used = false;
    const make = (name, act) => new NativeFn(name, (_, [value], frame) => {
      if (used) return;
      used = true;
      const queued = act(value);
      const note = p.state === "pending"
        ? [`${name}() was given another promise, so this one will follow it.`, ""]
        : [`${name}() settles the promise.`, queued ? "The callback waiting on it joins the microtask queue." : "Nothing is waiting on it yet."];
      if (frame) this.step(frame, ...note);
      else this.emit(...note);
    });
    return {
      resolve: make("resolve", (v) => this.resolve(p, v)),
      reject: make("reject", (v) => this.settle(p, "rejected", v)),
    };
  }

  // ---- calling functions -----------------------------------------------

  /** Show a built-in call as a stack frame for one snapshot. */
  step(frame, note, why) {
    this.push(frame.label, frame.line);
    this.emit(note, why);
    this.stack.pop();
    this.collectDue();
  }

  /**
   * `frame` ({label, line}) is given when the call needs its own stack frame.
   * Without it, the frame already on top (a task or microtask) is the call.
   */
  call(fn, args, frame, self) {
    if (fn instanceof NativeFn) return fn.call(self, args, frame);
    const { node } = fn;
    const scope = new Scope(fn.scope, true);
    if (node.type !== "ArrowFunctionExpression") scope.declare("this", self);
    if (node.body.type === "BlockStatement") varNames(node.body).forEach((n) => scope.declare(n, undefined));
    const depth = this.stack.length;
    try {
      if (frame) {
        this.push(frame.label, frame.line);
        this.emit(frame.note ?? `${frame.label} is called, so it goes on top of the stack.`, frame.why ?? "");
      }
      const body = this.fnBody(node, args, scope);
      if (node.async) return this.startAsync(fn, body);
      const value = this.finish(body);
      if (frame) {
        this.stack.pop();
        this.emit(`${frame.label} returns and leaves the stack.`);
      }
      return value;
    } catch (e) {
      if (e instanceof Thrown) this.stack.length = depth;
      throw e;
    }
  }

  *fnBody(node, args, scope) {
    for (let i = 0; i < node.params.length; i++) {
      const p = node.params[i];
      if (p.type === "RestElement") yield* this.bind(p.argument, args.slice(i), scope, "let");
      else yield* this.bind(p, args[i], scope, "let");
    }
    if (node.body.type !== "BlockStatement") return yield* this.eval(node.body, scope);
    const end = yield* this.execBody(node.body.body, scope);
    return end?.type === "return" ? end.value : undefined;
  }

  /** Drive a generator that is known not to await. */
  finish(gen) { return gen.next().value; }

  startAsync(fn, body) {
    const promise = new SimPromise();
    const note = this.resumeAsync(body, promise, this.fnLabel(fn), "next");
    this.stack.pop();
    this.emit(...note);
    return promise;
  }

  /** Run an async body until it awaits or ends. Returns what to say about it. */
  resumeAsync(body, promise, name, how, input) {
    let r;
    try {
      r = body[how](input);
    } catch (e) {
      if (!(e instanceof Thrown)) throw e;
      const queued = this.settle(promise, "rejected", e.value);
      return [`${name} threw an error, so its promise is rejected.`, queued ? "The code waiting on it joins the microtask queue." : ""];
    }
    if (r.done) {
      const queued = this.resolve(promise, r.value);
      return [`${name} is finished, so its promise resolves.`, queued ? "The code waiting on it joins the microtask queue." : ""];
    }
    const awaited = this.toPromise(r.value.value);
    const ready = awaited.state !== "pending";
    this.subscribe(awaited, {
      label: `resume ${name}`,
      line: r.value.line,
      host: (state, v) => (state === "fulfilled"
        ? this.resumeAsync(body, promise, name, "next", v)
        : this.resumeAsync(body, promise, name, "throw", new Thrown(v))),
    });
    return [`await pauses ${name} and takes it off the stack.`, ready ? "The rest of the function is queued as a microtask." : "The rest of the function runs after the promise settles."];
  }

  // ---- statements ------------------------------------------------------
  // exec and eval are generators only so that await can pause them.

  *execBody(body, scope) {
    for (const s of body) if (s.type === "FunctionDeclaration") scope.declare(s.id.name, new UserFn(s, scope));
    for (const s of body) {
      const end = yield* this.exec(s, scope);
      if (end) return end;
    }
  }

  count() { if (++this.ops > MAX_OPS) throw new LimitReached(); }

  *exec(node, scope) {
    this.count();
    if (this.stack.length) this.stack.at(-1).line = node.loc.start.line;
    switch (node.type) {
      case "ExpressionStatement": yield* this.eval(node.expression, scope); return;
      case "FunctionDeclaration": case "EmptyStatement": return;
      case "VariableDeclaration":
        for (const d of node.declarations) {
          if (!d.init && node.kind === "var") continue;
          const value = d.init ? yield* this.evalNamed(d.init, d.id.name, scope) : undefined;
          yield* this.bind(d.id, value, scope, node.kind);
        }
        return;
      case "BlockStatement": return yield* this.execBody(node.body, new Scope(scope));
      case "ReturnStatement": return { type: "return", value: node.argument ? yield* this.eval(node.argument, scope) : undefined };
      case "BreakStatement": return { type: "break" };
      case "ContinueStatement": return { type: "continue" };
      case "ThrowStatement": throw new Thrown(yield* this.eval(node.argument, scope));
      case "IfStatement":
        if (yield* this.eval(node.test, scope)) return yield* this.exec(node.consequent, scope);
        return node.alternate ? yield* this.exec(node.alternate, scope) : undefined;
      case "WhileStatement":
        while (yield* this.eval(node.test, scope)) {
          const end = yield* this.exec(node.body, scope);
          if (end?.type === "break") break;
          if (end?.type === "return") return end;
        }
        return;
      case "DoWhileStatement":
        do {
          const end = yield* this.exec(node.body, scope);
          if (end?.type === "break") break;
          if (end?.type === "return") return end;
        } while (yield* this.eval(node.test, scope));
        return;
      case "ForStatement": return yield* this.execFor(node, scope);
      case "ForOfStatement": case "ForInStatement": {
        const source = yield* this.eval(node.right, scope);
        const items = node.type === "ForInStatement" ? Object.keys(source ?? {}) : this.iterate(source);
        for (const item of items) {
          const inner = new Scope(scope);
          if (node.left.type === "VariableDeclaration") yield* this.bind(node.left.declarations[0].id, item, inner, node.left.kind);
          else yield* this.bind(node.left, item, inner, null);
          const end = yield* this.exec(node.body, inner);
          if (end?.type === "break") break;
          if (end?.type === "return") return end;
        }
        return;
      }
      case "TryStatement": return yield* this.execTry(node, scope);
      case "SwitchStatement": return yield* this.execSwitch(node, scope);
    }
    throw new ProgramError(`${node.type} can't be visualized yet.`, node.loc.start.line);
  }

  *execFor(node, scope) {
    let loop = new Scope(scope);
    if (node.init?.type === "VariableDeclaration") yield* this.exec(node.init, loop);
    else if (node.init) yield* this.eval(node.init, loop);
    // Each iteration gets its own copy of let variables, so closures keep their value.
    const copy = () => {
      const next = new Scope(scope);
      loop.vars.forEach((v, k) => next.vars.set(k, { ...v }));
      loop = next;
    };
    copy();
    while (!node.test || (yield* this.eval(node.test, loop))) {
      const end = yield* this.exec(node.body, loop);
      if (end?.type === "break") break;
      if (end?.type === "return") return end;
      copy();
      if (node.update) yield* this.eval(node.update, loop);
    }
  }

  *execSwitch(node, scope) {
    const value = yield* this.eval(node.discriminant, scope);
    const inner = new Scope(scope);
    let start = -1;
    for (let i = 0; i < node.cases.length && start < 0; i++) {
      const { test } = node.cases[i];
      if (test && (yield* this.eval(test, inner)) === value) start = i;
    }
    if (start < 0) start = node.cases.findIndex((c) => !c.test);
    if (start < 0) return;
    for (const c of node.cases.slice(start)) {
      const end = yield* this.execBody(c.consequent, inner);
      if (end?.type === "break") return;
      if (end) return end;
    }
  }

  *execTry(node, scope) {
    let end, error;
    try {
      end = yield* this.exec(node.block, scope);
    } catch (e) {
      if (!(e instanceof Thrown)) throw e;
      error = e;
    }
    if (error && node.handler) {
      const caught = error.value;
      error = undefined;
      const inner = new Scope(scope);
      try {
        this.emit(`catch handles the error: ${shorten(format(caught), 50)}`, "", node.handler.loc.start.line);
        if (node.handler.param) yield* this.bind(node.handler.param, caught, inner, "let");
        end = yield* this.exec(node.handler.body, inner);
      } catch (e) {
        if (!(e instanceof Thrown)) throw e;
        error = e;
      }
    }
    if (node.finalizer) {
      const last = yield* this.exec(node.finalizer, scope);
      if (last) return last;
    }
    if (error) throw error;
    return end;
  }

  iterate(v) {
    if (typeof v === "string" || Array.isArray(v)) return [...v];
    this.fail("TypeError", `${format(v, true)} is not iterable`);
  }

  /** `kind` is var, let or const for declarations, null for plain assignment. */
  *bind(p, value, scope, kind) {
    switch (p.type) {
      case "Identifier":
        if (kind === "var") scope.functionScope().declare(p.name, value);
        else if (kind) scope.declare(p.name, value, kind === "const");
        else this.assign(p.name, value, scope);
        return;
      case "MemberExpression": yield* this.store(p, value, scope); return;
      case "AssignmentPattern":
        yield* this.bind(p.left, value === undefined ? yield* this.eval(p.right, scope) : value, scope, kind);
        return;
      case "ArrayPattern": {
        const items = this.iterate(value);
        for (let i = 0; i < p.elements.length; i++) {
          const e = p.elements[i];
          if (e?.type === "RestElement") yield* this.bind(e.argument, items.slice(i), scope, kind);
          else if (e) yield* this.bind(e, items[i], scope, kind);
        }
        return;
      }
      case "ObjectPattern": {
        if (isNil(value)) this.fail("TypeError", `Cannot destructure '${value}'`);
        const used = new Set();
        for (const prop of p.properties) {
          if (prop.type === "RestElement") {
            const rest = record({});
            for (const [k, v] of Object.entries(value)) if (!used.has(k)) rest[k] = v;
            yield* this.bind(prop.argument, rest, scope, kind);
            continue;
          }
          const key = yield* this.key(prop, prop.key, scope);
          used.add(key);
          yield* this.bind(prop.value, this.get(value, key), scope, kind);
        }
      }
    }
  }

  *key(owner, node, scope) {
    return owner.computed ? this.str(yield* this.eval(node, scope)) : String(node.name ?? node.value);
  }

  assign(name, value, scope) {
    const ref = scope.find(name);
    if (!ref) this.fail("ReferenceError", `${name} is not defined`);
    if (ref.constant) this.fail("TypeError", "Assignment to constant variable.");
    ref.value = value;
  }

  // ---- expressions -----------------------------------------------------

  /** `const go = () => {}` names the function "go". */
  *evalNamed(node, name, scope) {
    const value = yield* this.eval(node, scope);
    if (value instanceof UserFn && !value.name && name && /Function/.test(node.type)) value.name = name;
    return value;
  }

  *eval(node, scope) {
    this.count();
    switch (node.type) {
      case "Literal": return node.value;
      case "Identifier": {
        if (node.name === "undefined") return undefined;
        const ref = scope.find(node.name);
        if (!ref) this.fail("ReferenceError", `${node.name} is not defined`);
        return ref.value;
      }
      case "ThisExpression": return scope.find("this")?.value;
      case "TemplateLiteral": {
        let out = node.quasis[0].value.cooked;
        for (let i = 0; i < node.expressions.length; i++) {
          out += this.str(yield* this.eval(node.expressions[i], scope)) + node.quasis[i + 1].value.cooked;
        }
        return out;
      }
      case "FunctionExpression": case "ArrowFunctionExpression": {
        if (!node.id) return new UserFn(node, scope);
        const own = new Scope(scope);
        const fn = new UserFn(node, own);
        own.declare(node.id.name, fn);
        return fn;
      }
      case "ArrayExpression": return yield* this.evalList(node.elements, scope);
      case "ObjectExpression": {
        const out = record({});
        for (const p of node.properties) {
          if (p.type === "SpreadElement") {
            const from = yield* this.eval(p.argument, scope);
            if (isRecord(from) || Array.isArray(from)) Object.assign(out, from);
            continue;
          }
          const key = yield* this.key(p, p.key, scope);
          out[key] = yield* this.evalNamed(p.value, key, scope);
        }
        return out;
      }
      case "SequenceExpression": {
        let last;
        for (const e of node.expressions) last = yield* this.eval(e, scope);
        return last;
      }
      case "ConditionalExpression": return yield* this.eval((yield* this.eval(node.test, scope)) ? node.consequent : node.alternate, scope);
      case "LogicalExpression": {
        const left = yield* this.eval(node.left, scope);
        return this.shortCircuits(node.operator, left) ? left : yield* this.eval(node.right, scope);
      }
      case "UnaryExpression": return yield* this.unary(node, scope);
      case "BinaryExpression": {
        const left = yield* this.eval(node.left, scope);
        return this.binary(node.operator, left, yield* this.eval(node.right, scope));
      }
      case "UpdateExpression": {
        const old = Number(this.prim(yield* this.eval(node.argument, scope)));
        const next = node.operator === "++" ? old + 1 : old - 1;
        yield* this.store(node.argument, next, scope);
        return node.prefix ? next : old;
      }
      case "AssignmentExpression": {
        if (node.operator === "=") {
          const value = yield* this.evalNamed(node.right, node.left.name, scope);
          yield* this.bind(node.left, value, scope, null);
          return value;
        }
        const op = node.operator.slice(0, -1);
        const old = yield* this.eval(node.left, scope);
        const logical = ["&&", "||", "??"].includes(op);
        if (logical && this.shortCircuits(op, old)) return old;
        const right = yield* this.eval(node.right, scope);
        const value = logical ? right : this.binary(op, old, right);
        yield* this.store(node.left, value, scope);
        return value;
      }
      case "ChainExpression": return (yield* this.member(node.expression, scope)).value;
      case "MemberExpression": case "CallExpression": return (yield* this.member(node, scope)).value;
      case "NewExpression": {
        const ctor = yield* this.eval(node.callee, scope);
        const args = yield* this.evalList(node.arguments, scope);
        if (!ctor?.construct) throw new ProgramError(`new ${this.text(node.callee)} can't be visualized yet.`, node.loc.start.line);
        return ctor.construct(args, node.loc.start.line);
      }
      case "AwaitExpression": {
        const value = yield* this.eval(node.argument, scope);
        return yield { value, line: node.loc.start.line };
      }
    }
    throw new ProgramError(`${node.type} can't be visualized yet.`, node.loc.start.line);
  }

  shortCircuits(op, left) {
    return op === "&&" ? !left : op === "||" ? Boolean(left) : !isNil(left);
  }

  *evalList(nodes, scope) {
    const out = [];
    for (const n of nodes) {
      if (!n) out.push(undefined);
      else if (n.type === "SpreadElement") out.push(...this.iterate(yield* this.eval(n.argument, scope)));
      else out.push(yield* this.eval(n, scope));
    }
    return out;
  }

  /** Member access and calls. `skipped` carries a ?. short-circuit along the chain. */
  *member(node, scope) {
    if (node.type === "MemberExpression") {
      const base = yield* this.member(node.object, scope);
      if (base.skipped || (node.optional && isNil(base.value))) return { skipped: true };
      return { value: this.get(base.value, yield* this.key(node, node.property, scope)), self: base.value };
    }
    if (node.type === "CallExpression") {
      const callee = yield* this.member(node.callee, scope);
      if (callee.skipped || (node.optional && isNil(callee.value))) return { skipped: true };
      const args = yield* this.evalList(node.arguments, scope);
      const fn = callee.value;
      if (!isFn(fn)) this.fail("TypeError", `${this.text(node.callee)} is not a function`);
      const at = node.callee.type === "MemberExpression" ? node.callee.property : node;
      const line = at.loc.start.line;
      let label = this.text(node);
      if (fn instanceof UserFn && fn.name) label = `${fn.name}()`;
      else if (callee.self instanceof SimPromise) label = `.${fn.name}()`;
      return { value: this.call(fn, args, { label, line }, callee.self) };
    }
    return { value: yield* this.eval(node, scope) };
  }

  *unary(node, scope) {
    const arg = node.argument;
    if (node.operator === "typeof") {
      if (arg.type === "Identifier" && !scope.find(arg.name)) return "undefined";
      const v = yield* this.eval(arg, scope);
      return isFn(v) ? "function" : typeof v;
    }
    if (node.operator === "delete") {
      if (arg.type !== "MemberExpression") return false;
      const obj = yield* this.eval(arg.object, scope);
      const key = yield* this.key(arg, arg.property, scope);
      return isRecord(obj) ? delete obj[key] : false;
    }
    const v = yield* this.eval(arg, scope);
    switch (node.operator) {
      case "!": return !v;
      case "-": return -this.prim(v);
      case "+": return +this.prim(v);
      case "~": return ~this.prim(v);
    }
  }

  str(v) { return String(this.prim(v)); }
  prim(v) {
    if (Array.isArray(v)) return v.map((x) => (isNil(x) ? "" : this.str(x))).join(",");
    if (v instanceof SimPromise) return "[object Promise]";
    if (isRecord(v)) return "[object Object]";
    return v !== null && typeof v === "object" ? format(v) : v;
  }

  binary(op, a, b) {
    if (op === "===") return a === b;
    if (op === "!==") return a !== b;
    if (op === "instanceof") {
      if (a instanceof SimPromise) return b?.name === "Promise";
      return a instanceof SimError && (b?.name === "Error" || b?.name === a.name);
    }
    if (op === "in") return isRecord(b) || Array.isArray(b) ? Object.hasOwn(b, this.str(a)) : this.fail("TypeError", "Cannot use 'in' on that value");
    const bothObjects = a !== null && b !== null && typeof a === "object" && typeof b === "object";
    if (op === "==") return bothObjects ? a === b : this.prim(a) == this.prim(b);
    if (op === "!=") return bothObjects ? a !== b : this.prim(a) != this.prim(b);
    const x = this.prim(a), y = this.prim(b);
    switch (op) {
      case "+": return x + y;
      case "-": return x - y;
      case "*": return x * y;
      case "/": return x / y;
      case "%": return x % y;
      case "**": return x ** y;
      case "<": return x < y;
      case ">": return x > y;
      case "<=": return x <= y;
      case ">=": return x >= y;
      case "&": return x & y;
      case "|": return x | y;
      case "^": return x ^ y;
      case "<<": return x << y;
      case ">>": return x >> y;
      case ">>>": return x >>> y;
    }
  }

  *store(target, value, scope) {
    if (target.type === "Identifier") return this.assign(target.name, value, scope);
    const obj = yield* this.eval(target.object, scope);
    const key = yield* this.key(target, target.property, scope);
    if (isRecord(obj)) obj[key] = value;
    else if (Array.isArray(obj) && (key === "length" || /^\d+$/.test(key))) {
      if (Number(key === "length" ? value : key) > 10_000) this.fail("RangeError", "That array is too long to visualize");
      obj[key] = value;
    } else this.fail("TypeError", `Cannot set '${key}' on ${format(obj, true)}`);
  }

  // Only own data and the methods listed at the top are reachable. Host
  // prototypes never are, so visualized code cannot get at the real page.
  get(obj, key) {
    if (isNil(obj)) this.fail("TypeError", `Cannot read properties of ${obj} (reading '${key}')`);
    if (isRecord(obj)) return obj[key];
    if (obj instanceof NativeFn) return key === "name" ? obj.name : obj.props[key];
    if (obj instanceof UserFn) return key === "name" ? obj.name : undefined;
    if (obj instanceof SimError) return key === "name" || key === "message" ? obj[key] : undefined;
    if (obj instanceof SimPromise) return this.promiseMethod(key);
    if (Array.isArray(obj) || typeof obj === "string") {
      if (key === "length" || /^\d+$/.test(key)) return obj[key];
      return Array.isArray(obj) ? this.arrayMethod(key) : this.plainMethod(String.prototype, key, STRING_METHODS);
    }
    if (typeof obj === "number") return this.plainMethod(Number.prototype, key, NUMBER_METHODS);
    return undefined;
  }

  plainMethod(proto, key, allowed) {
    if (!allowed.has(key)) return undefined;
    return new NativeFn(key, (self, args) => {
      const size = key === "repeat" ? args[0] * self.length : key.startsWith("pad") ? args[0] : 0;
      if (size > 10_000) this.fail("RangeError", "That string is too long to visualize");
      try {
        return proto[key].apply(self, args.map((a) => this.prim(a)));
      } catch (e) {
        this.fail(e.name, e.message);
      }
    });
  }

  arrayMethod(key) {
    if (ARRAY_METHODS.has(key)) {
      return new NativeFn(key, (self, args) => {
        if (key === "join") return self.map((x) => (isNil(x) ? "" : this.str(x))).join(args[0]);
        return Array.prototype[key].apply(self, args);
      });
    }
    if (!ARRAY_CALLBACKS.has(key)) return undefined;
    return new NativeFn(key, (self, [fn, ...rest], frame) => {
      if (!isFn(fn)) this.fail("TypeError", `${format(fn, true)} is not a function`);
      const each = (...args) => this.call(fn, args, { label: this.fnLabel(fn), line: this.fnLine(fn) ?? frame?.line });
      return Array.prototype[key].call(self, each, ...rest);
    });
  }

  promiseMethod(key) {
    const method = (handlers) => new NativeFn(key, (p, args, frame) => {
      const pending = p.state === "pending";
      const out = this.then(p, ...handlers(args, frame), frame?.line);
      if (frame) {
        this.step(frame, pending ? `${frame.label} saves a callback for later. The promise is still pending.` : `The promise is already settled, so ${frame.label} queues a microtask.`,
          pending ? "Nothing is queued until the promise settles." : "It doesn't run right now, even though the value is ready.");
      }
      return out;
    });
    if (key === "then") return method(([ok, bad]) => [ok, bad]);
    if (key === "catch") return method(([bad]) => [undefined, bad]);
    if (key !== "finally") return undefined;
    return method(([fn], frame) => {
      if (!isFn(fn)) return [fn, fn];
      const wrap = (after) => {
        const handler = new NativeFn(fn.name, (_, [v]) => this.then(this.toPromise(this.call(fn, [])), after(v), undefined, frame?.line));
        handler.node = fn.node; // so it is labelled with the user's source
        return handler;
      };
      return [
        wrap((v) => new NativeFn("pass value along", () => v)),
        wrap((e) => new NativeFn("pass error along", () => { throw new Thrown(e); })),
      ];
    });
  }

  // ---- built-ins -------------------------------------------------------

  installGlobals(scope) {
    const define = (name, value) => scope.declare(name, value);
    const native = (name, call) => define(name, new NativeFn(name, call));
    const needFn = (fn) => { if (!isFn(fn)) this.fail("TypeError", "The callback must be a function"); };

    const log = (level) => new NativeFn(level, (_, args, frame) => {
      const text = args.map((a) => format(a)).join(" ");
      this.print(level, text, frame?.line);
      const note = `console.${level} prints ${text ? `"${shorten(text, 60)}"` : "an empty line"}.`;
      if (frame) this.step(frame, note, "");
      else this.emit(note);
    });
    define("console", record({ log: log("log"), info: log("info"), warn: log("warn"), error: log("error") }));

    const timer = (name, repeat) => native(name, (_, [fn, ms, ...args], frame) => {
      needFn(fn);
      const delay = Math.max(repeat ? 1 : 0, Number(ms) || 0);
      const item = { id: this.nextId++, kind: "timer", label: this.fnLabel(fn), line: this.fnLine(fn) ?? frame?.line, delay };
      const arm = () => {
        item.start = this.clock;
        item.due = this.clock + delay;
        this.waiting.push(item);
      };
      item.run = () => {
        this.call(fn, args);
        if (repeat && !item.cleared) arm();
      };
      this.timers.set(item.id, item);
      arm();
      if (frame) this.step({ ...frame, label: `${name}(…, ${delay})` }, `${name} hands the callback to the browser, which starts a ${delay} ms timer.`, "The code carries on without waiting for it.");
      return item.id;
    });
    timer("setTimeout", false);
    timer("setInterval", true);

    const cancel = (name) => native(name, (_, [id], frame) => {
      if (name === "cancelAnimationFrame") this.frames = this.frames.filter((f) => f.id !== id);
      else if (this.timers.has(id)) {
        const item = this.timers.get(id);
        item.cleared = true;
        this.waiting = this.waiting.filter((w) => w !== item);
        this.tasks = this.tasks.filter((t) => t !== item);
      }
      if (frame) this.step(frame, `${name} cancels the callback.`, "");
    });
    cancel("clearTimeout");
    cancel("clearInterval");
    cancel("cancelAnimationFrame");

    native("queueMicrotask", (_, [fn], frame) => {
      needFn(fn);
      this.queueMicro(this.fnLabel(fn), this.fnLine(fn) ?? frame?.line, () => void this.call(fn, []));
      if (frame) this.step(frame, "queueMicrotask adds the callback to the microtask queue.", "It runs as soon as the call stack is empty.");
    });

    native("requestAnimationFrame", (_, [fn], frame) => {
      needFn(fn);
      const item = { id: this.nextId++, kind: "frame", label: this.fnLabel(fn), line: this.fnLine(fn) ?? frame?.line, fn };
      this.frames.push(item);
      if (frame) this.step(frame, "requestAnimationFrame saves the callback for the next screen refresh.", `Here the screen refreshes every ${FRAME_MS} ms.`);
      return item.id;
    });

    native("fetch", (_, [target], frame) => {
      const url = this.str(target);
      const p = new SimPromise();
      const body = record({ id: 1, name: "Ada", url });
      const response = record({
        ok: true, status: 200, url,
        json: new NativeFn("json", () => this.toPromise(record(body))),
        text: new NativeFn("text", () => this.toPromise(JSON.stringify(body))),
      });
      this.waiting.push({
        id: this.nextId++, kind: "fetch", label: `response ${shorten(url, 24)}`, line: frame?.line, start: this.clock, due: this.clock + FETCH_MS,
        run: () => {
          const queued = this.resolve(p, response);
          this.emit("The response resolves the fetch promise.", queued ? "The code waiting on it joins the microtask queue." : "");
        },
      });
      if (frame) this.step(frame, "fetch hands the request to the browser and returns a pending promise.", `This is a pretend request that always takes ${FETCH_MS} ms.`);
      return p;
    });

    native("block", (_, [ms], frame) => {
      const wait = Math.max(0, Number(ms) || 0);
      this.clock += wait;
      if (frame) this.step(frame, `block(${wait}) keeps the call stack busy for ${wait} ms.`, "No timer, click or paint can get through until it returns.");
    });

    // Reading the time moves the clock, so busy-wait loops on Date.now() end.
    const now = new NativeFn("now", () => ++this.clock);
    define("Date", record({ now }));
    define("performance", record({ now }));

    const button = record({
      addEventListener: new NativeFn("addEventListener", (_, [type, fn], frame) => {
        needFn(fn);
        if (type !== "click") this.fail("TypeError", "Only click events can be visualized");
        this.listeners.push({ fn, line: this.fnLine(fn) ?? frame?.line });
        if (frame) this.step({ ...frame, label: "addEventListener(…)" }, "addEventListener registers a click callback.", "The Click me button on this page is now live. Press it whenever you like.");
      }),
      click: new NativeFn("click", (_, __, frame) => {
        if (frame) this.step(frame, "button.click() runs the listeners right now.", "A click from code is an ordinary function call. It skips the task queue.");
        this.dispatchClick(false);
      }),
    });
    const findButton = new NativeFn("querySelector", () => button);
    define("button", button);
    define("document", record({ querySelector: findButton, getElementById: findButton }));

    this.installPromise(define);

    for (const name of ["Error", "TypeError", "RangeError"]) {
      const make = ([message]) => new SimError(name, message === undefined ? "" : this.str(message));
      const ctor = new NativeFn(name, (_, args) => make(args));
      ctor.construct = make;
      define(name, ctor);
    }
    const math = record({ PI: Math.PI, E: Math.E });
    for (const m of ["abs", "ceil", "floor", "round", "max", "min", "pow", "random", "sign", "sqrt", "trunc"]) {
      math[m] = new NativeFn(m, (_, args) => Math[m](...args.map((a) => this.prim(a))));
    }
    define("Math", math);
    define("JSON", record({
      stringify: new NativeFn("stringify", (_, [v, , space]) => {
        try {
          return JSON.stringify(v, (k, x) => (isFn(x) ? undefined : x instanceof SimPromise || x instanceof SimError ? {} : x), this.prim(space));
        } catch (e) {
          this.fail("TypeError", e.message.split("\n")[0]);
        }
      }),
    }));
    define("Object", record({
      keys: new NativeFn("keys", (_, [o]) => Object.keys(o ?? {})),
      values: new NativeFn("values", (_, [o]) => Object.values(o ?? {})),
      entries: new NativeFn("entries", (_, [o]) => Object.entries(o ?? {})),
    }));
    native("Number", (_, [v]) => Number(this.prim(v)));
    native("String", (_, [v]) => this.str(v));
    native("Boolean", (_, [v]) => Boolean(v));
    native("parseInt", (_, [v, radix]) => parseInt(this.str(v), radix));
    native("parseFloat", (_, [v]) => parseFloat(this.str(v)));
    define("NaN", NaN);
    define("Infinity", Infinity);
  }

  installPromise(define) {
    const P = new NativeFn("Promise", () => this.fail("TypeError", "Promise constructor cannot be invoked without 'new'"));
    P.construct = ([executor], line) => {
      if (!isFn(executor)) this.fail("TypeError", `Promise resolver ${format(executor, true)} is not a function`);
      const p = new SimPromise();
      const { resolve, reject } = this.resolvers(p);
      try {
        this.call(executor, [resolve, reject], {
          label: "new Promise(…)", line,
          note: "new Promise runs its function right away.",
          why: "Creating a promise is ordinary code. Only its callbacks are delayed.",
        });
      } catch (e) {
        if (!(e instanceof Thrown)) throw e;
        reject.call(undefined, [e.value]);
      }
      return p;
    };
    P.props.resolve = new NativeFn("resolve", (_, [v]) => this.toPromise(v));
    P.props.reject = new NativeFn("reject", (_, [v]) => {
      const p = new SimPromise();
      this.settle(p, "rejected", v);
      return p;
    });

    // Each combinator says what to do per settled item and, optionally, once
    // every item has been collected. Both return how many microtasks they queued.
    const combine = (name, onItem, onAll) => {
      P.props[name] = new NativeFn(name, (_, [list], frame) => {
        const out = new SimPromise();
        const items = this.iterate(list).map((x) => this.toPromise(x));
        const results = new Array(items.length);
        let left = items.length;
        if (!left) onAll?.(out, results);
        items.forEach((p, i) => this.subscribe(p, {
          label: `Promise.${name} item ${i + 1}`,
          line: frame?.line,
          host: (state, v) => this.settledNote(onItem(out, state, v, (value) => {
            results[i] = value;
            return --left === 0 ? onAll(out, results) : 0;
          })),
        }));
        return out;
      });
    };
    const fulfil = (out, v) => this.settle(out, "fulfilled", v);
    combine("all", (out, s, v, collect) => (s === "fulfilled" ? collect(v) : this.settle(out, s, v)), fulfil);
    combine("allSettled", (out, s, v, collect) => collect(record(s === "fulfilled" ? { status: s, value: v } : { status: s, reason: v })), fulfil);
    combine("race", (out, s, v) => this.settle(out, s, v));
    combine("any", (out, s, v, collect) => (s === "fulfilled" ? this.settle(out, s, v) : collect(v)),
      (out) => this.settle(out, "rejected", new SimError("AggregateError", "All promises were rejected")));
    define("Promise", P);
  }
}

/**
 * Run a program and return every snapshot.
 * `clicks` lists the step numbers after which the user clicked the button.
 */
export function simulate(source, clicks = []) {
  let ast;
  try {
    ast = parse(source, { ecmaVersion: 2023, locations: true, allowAwaitOutsideFunction: true });
  } catch (e) {
    throw new ProgramError(e.message.replace(/ \(\d+:\d+\)$/, "") + ".", e.loc?.line);
  }
  checkSupported(ast, false);
  return new Simulation(source, clicks).run(ast);
}
