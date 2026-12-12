import { simulate, ProgramError } from "./engine.js";
import { EXAMPLES } from "./examples.js";

const $ = (id) => document.getElementById(id);
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const STOPS = { task: 300, micro: 60, render: 180, idle: 240 }; // degrees clockwise from the top
const ROW = 22;
const LANE_ROOM = 6;
const STACK_ROOM = 5;

const state = {
  trace: [],
  limited: false,
  step: 0,
  clicks: [], // steps after which the user clicked the button
  playing: null,
  angle: STOPS.task,
  error: null,
};

// ---- running the program -------------------------------------------------

function run() {
  try {
    Object.assign(state, simulate($("code").value, state.clicks), { error: null });
  } catch (e) {
    if (!(e instanceof ProgramError)) throw e;
    state.error = e;
    pause();
  }
}

function restart() {
  state.clicks = [];
  state.step = 0;
  run();
  show();
}

// ---- playback ------------------------------------------------------------

function goTo(step) {
  if (state.error) return;
  const target = Math.max(0, Math.min(step, state.trace.length - 1));
  const back = target < state.step;
  state.step = target;
  show(back);
}

function play() {
  if (state.error) return;
  if (state.step >= state.trace.length - 1) goTo(0);
  const beat = () => {
    goTo(state.step + 1);
    if (state.step >= state.trace.length - 1) pause();
    else state.playing = setTimeout(beat, Number($("speed").value));
  };
  clearTimeout(state.playing);
  state.playing = setTimeout(beat, 150);
  $("play").textContent = "Pause";
  $("say").setAttribute("aria-live", "off");
}

function pause() {
  clearTimeout(state.playing);
  state.playing = null;
  $("play").textContent = "Play";
  $("say").setAttribute("aria-live", "polite");
}

function userStep(step) {
  pause();
  goTo(step);
}

/** A click changes everything after this step, so later clicks are forgotten. */
function clickButton() {
  const wasAtEnd = state.step === state.trace.length - 1;
  state.clicks = [...state.clicks.filter((c) => c < state.step), state.step];
  run();
  goTo(state.step + 1);
  if (wasAtEnd && !state.playing) play();
}

// ---- drawing a snapshot --------------------------------------------------

function el(tag, { text, ...attributes } = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attributes)) if (v !== undefined) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  node.append(...children);
  return node;
}

const itemAttributes = (item) => ({
  "data-id": item.id,
  "data-line": item.line,
  title: item.line ? `${item.label}, line ${item.line}` : item.label,
});

function drawLane(id, items, detail) {
  const shown = items.length > LANE_ROOM ? items.slice(0, LANE_ROOM - 1) : items;
  const rows = shown.map((item) => {
    const row = el("li", itemAttributes(item), el("span", { text: item.label }));
    if (detail) row.append(el("small", { text: detail(item) }));
    return row;
  });
  if (shown.length < items.length) rows.push(el("li", { class: "more", text: `and ${items.length - shown.length} more` }));
  $(id).querySelector("b").textContent = items.length;
  $(id).querySelector("ol").replaceChildren(...rows);
}

function drawStack(stack) {
  const frames = stack.slice().reverse();
  const shown = frames.length > STACK_ROOM ? frames.slice(0, STACK_ROOM - 1) : frames;
  const rows = shown.map((f) => el("li", { ...itemAttributes(f), text: f.label }));
  if (shown.length < frames.length) rows.push(el("li", { class: "more", text: `and ${frames.length - shown.length} more below` }));
  if (!rows.length) rows.push(el("li", { class: "empty", text: "Empty" }));
  $("stack").replaceChildren(...rows);
}

function drawConsole(lines) {
  const rows = lines.map((l) => {
    const jump = el("button", { type: "button", "data-step": l.step, title: "Go to the step that printed this", text: l.text || " " });
    return el("li", { class: l.step === state.step ? `${l.level} now` : l.level }, jump);
  });
  if (!rows.length) rows.push(el("li", { class: "empty", text: "Nothing printed yet." }));
  $("console").replaceChildren(...rows);
  $("console").scrollTop = $("console").scrollHeight;
}

const movingItems = () => [...$("stage").querySelectorAll("[data-id]")];
const positions = () => new Map(movingItems().map((n) => [n.dataset.id, n.getBoundingClientRect()]));

/** Callbacks keep their id as they move, so each can travel from its old place. */
function animateFrom(before, duration) {
  if (reducedMotion.matches) return;
  const moves = movingItems().map((n) => [n, before.get(n.dataset.id), n.getBoundingClientRect()]);
  for (const [n, from, to] of moves) {
    if (!from) {
      n.animate([{ opacity: 0, transform: "scale(0.9)" }, { opacity: 1, transform: "none" }], { duration: duration / 2, easing: "ease-out" });
      continue;
    }
    const dx = from.left + from.width / 2 - to.left - to.width / 2;
    const dy = from.top + from.height / 2 - to.top - to.height / 2;
    if (Math.hypot(dx, dy) < 1) continue;
    n.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration, easing: "cubic-bezier(0.4, 0, 0.1, 1)" });
  }
}

/** The train only ever travels clockwise, unless you step back. */
function moveTrain(phase, back) {
  const turn = (degrees) => ((degrees % 360) + 360) % 360;
  state.angle += back ? -turn(state.angle - STOPS[phase]) : turn(STOPS[phase] - state.angle);
  $("orbit").style.transform = `rotate(${state.angle}deg)`;
}

function setBand(band, line) {
  band.hidden = !line;
  if (line) band.style.setProperty("--at", line - 1);
}

function followLine(line) {
  if (!line || document.activeElement === $("code")) return;
  const box = $("editor");
  const top = (line - 1) * ROW;
  if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - 2 * ROW) box.scrollTop = top - box.clientHeight / 2;
}

function show(back = false) {
  const { error, trace, step } = state;
  for (const id of ["restart", "back", "play", "next", "scrub"]) $(id).disabled = Boolean(error);
  $("stage").classList.toggle("stale", Boolean(error));
  $("band").classList.toggle("bad", Boolean(error));
  $("problem").hidden = !error;
  setBand($("peek"), null);
  if (error) {
    $("problem").textContent = error.line ? `Line ${error.line}: ${error.message}` : error.message;
    $("note").textContent = "This code can't run yet.";
    $("why").textContent = "Fix the problem shown under the editor and the map will update.";
    $("click").disabled = true;
    setBand($("band"), error.line);
    return;
  }

  const s = trace[step];
  const last = trace.length - 1;
  const stopped = state.limited && step === last;
  const duration = Math.min(450, Number($("speed").value) * 0.7);
  document.documentElement.style.setProperty("--move", `${duration}ms`);

  $("note").textContent = stopped ? `Stopped here after ${trace.length.toLocaleString("en")} steps.` : s.note;
  $("why").textContent = stopped ? "This program never finishes by itself." : s.why;
  $("clock").textContent = s.clock;

  const before = positions();
  drawStack(s.stack);
  drawLane("lane-tasks", s.tasks);
  drawLane("lane-micro", s.micro);
  drawLane("lane-waiting", s.waiting, (w) => `${Math.max(0, w.due - s.clock)} ms left`);
  drawLane("lane-frames", s.frames);
  drawLines();
  animateFrom(before, duration);
  moveTrain(s.phase, back);
  $("stage").classList.toggle("idle", s.phase === "idle");

  drawConsole(s.console);
  setBand($("band"), s.line);
  followLine(s.line);

  $("click").disabled = !s.listeners || stopped;
  $("click").title = s.listeners ? "" : "Turns on once the code calls button.addEventListener";
  $("restart").disabled = $("back").disabled = step === 0;
  $("next").disabled = step === last;
  $("scrub").max = last;
  $("scrub").value = step;
  $("count").textContent = `${step} of ${last}`;
}

/** Join each queue to its stop on the loop, the way a transit map would. */
function drawLines() {
  const stage = $("stage").getBoundingClientRect();
  const box = (node) => {
    const b = node.getBoundingClientRect();
    return { left: b.left - stage.left, right: b.right - stage.left, top: b.top - stage.top, bottom: b.bottom - stage.top };
  };
  const list = (id) => box($(id).querySelector("ol"));
  const [tasks, micro, waiting, frames] = ["lane-tasks", "lane-micro", "lane-waiting", "lane-frames"].map(list);
  const loop = box(document.querySelector(".loop"));
  const r = 18;
  const stopY = loop.top + 92;
  const taskX = tasks.right - 5;
  const microX = micro.left + 5;
  const frameX = frames.left + 5;
  const renderX = loop.left + 170;
  const turnY = box($("lane-frames")).top + 2;
  const path = (color, d) => `<path d="${d}" stroke="var(--${color})"/>`;
  $("lines").innerHTML =
    path("task", `M${loop.left + 35} ${stopY}H${taskX + r}Q${taskX} ${stopY} ${taskX} ${stopY + r}V${tasks.top + 1}`) +
    path("micro", `M${loop.right - 35} ${stopY}H${microX - r}Q${microX} ${stopY} ${microX} ${stopY + r}V${micro.top + 1}`) +
    path("render", `M${renderX} ${loop.bottom - 14}V${turnY - r}Q${renderX} ${turnY} ${renderX + r} ${turnY}H${frameX - r}Q${frameX} ${turnY} ${frameX} ${turnY + r}V${frames.top + 1}`) +
    path("waiting", `M${taskX} ${waiting.top + 1}V${tasks.bottom}`);
}

// ---- editor --------------------------------------------------------------

// Groups, in order: comment, string, keyword, number, function call.
const TOKENS = /(\/\/.*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|`(?:\\.|[^`\\])*`?)|\b(async|await|break|case|catch|const|continue|default|do|else|finally|for|function|if|in|instanceof|let|new|null|of|return|switch|this|throw|true|false|try|typeof|undefined|var|while)\b|\b(\d[\d_.]*)\b|([A-Za-z_$][\w$]*)(?=\s*\()/g;

function paintCode() {
  const code = $("code").value;
  const out = [];
  let end = 0;
  for (const m of code.matchAll(TOKENS)) {
    const kind = "csknf"[m.slice(1).findIndex((g) => g !== undefined)];
    out.push(code.slice(end, m.index), el("span", { class: kind, text: m[0] }));
    end = m.index + m[0].length;
  }
  $("paint").replaceChildren(...out, code.slice(end) + "\n");
  $("numbers").textContent = code.split("\n").map((_, i) => i + 1).join("\n");
}

function load(id) {
  const example = EXAMPLES.find((e) => e.id === id);
  clearTimeout(typing);
  pause();
  $("code").value = example.code;
  $("example").value = id;
  $("editor").scrollTop = 0;
  paintCode();
  restart();
}

// ---- wiring --------------------------------------------------------------

let typing;

$("example").append(
  ...EXAMPLES.map((e) => el("option", { value: e.id, text: e.name })),
  el("option", { value: "own", text: "Your own code", disabled: "", hidden: "" }),
);
$("example").addEventListener("change", (e) => load(e.target.value));

$("code").addEventListener("input", () => {
  pause();
  paintCode();
  $("example").value = "own";
  clearTimeout(typing);
  typing = setTimeout(restart, 350);
});

$("play").addEventListener("click", () => (state.playing ? pause() : play()));
$("next").addEventListener("click", () => userStep(state.step + 1));
$("back").addEventListener("click", () => userStep(state.step - 1));
$("restart").addEventListener("click", () => userStep(0));
$("scrub").addEventListener("input", (e) => userStep(Number(e.target.value)));
$("click").addEventListener("click", clickButton);
$("console").addEventListener("click", (e) => {
  const line = e.target.closest("[data-step]");
  if (line) userStep(Number(line.dataset.step));
});

$("stage").addEventListener("mouseover", (e) => setBand($("peek"), Number(e.target.closest("[data-line]")?.dataset.line)));
$("stage").addEventListener("mouseleave", () => setBand($("peek"), null));

document.addEventListener("keydown", (e) => {
  if (e.target.closest("textarea, select, input") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "ArrowRight") userStep(state.step + 1);
  else if (e.key === "ArrowLeft") userStep(state.step - 1);
  else if (e.key === " " && !e.target.closest("button")) state.playing ? pause() : play();
  else return;
  e.preventDefault();
});

new ResizeObserver(drawLines).observe($("stage"));
document.fonts.ready.then(drawLines);

load(EXAMPLES[0].id);
