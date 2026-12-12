export const EXAMPLES = [
  {
    id: "timer-vs-promise",
    name: "Timer or promise first?",
    code: `console.log("1. script starts");

setTimeout(() => {
  console.log("4. timeout");
}, 0);

Promise.resolve().then(() => {
  console.log("3. promise");
});

console.log("2. script ends");
`,
  },
  {
    id: "await",
    name: "What await really does",
    code: `async function main() {
  console.log("2. main starts");
  await null;
  console.log("4. main continues");
}

console.log("1. before main");
main();
console.log("3. after main");
`,
  },
  {
    id: "queue-jumping",
    name: "Microtasks jump the queue",
    code: `setTimeout(() => {
  console.log("first timer");
  queueMicrotask(() => console.log("microtask"));
}, 0);

setTimeout(() => console.log("second timer"), 0);

Promise.resolve()
  .then(() => console.log("then 1"))
  .then(() => console.log("then 2"));
`,
  },
  {
    id: "blocking",
    name: "A late timer",
    code: `// block(ms) keeps the call stack busy,
// like a slow loop would.
setTimeout(() => {
  console.log("I asked for 10 ms");
}, 10);

block(50);
console.log("busy for 50 ms");
`,
  },
  {
    id: "fetch",
    name: "Waiting for the network",
    code: `async function loadUser() {
  const response = await fetch("/user/1");
  const user = await response.json();
  console.log("loaded", user.name);
}

loadUser();
console.log("still responsive");
setTimeout(() => console.log("timer"), 40);
`,
  },
  {
    id: "frames",
    name: "Painting the screen",
    code: `requestAnimationFrame(() => {
  console.log("frame callback");
  Promise.resolve().then(() =>
    console.log("microtask before paint")
  );
});

setTimeout(() => console.log("task"), 0);
setTimeout(() => console.log("after paint"), 20);
`,
  },
  {
    id: "clicks",
    name: "Your clicks are tasks",
    code: `// Press "Click me" at any step,
// even while the script is blocking.
button.addEventListener("click", () => {
  console.log("clicked");
  queueMicrotask(() => console.log("microtask"));
});

block(100);
setTimeout(() => console.log("timer"), 30);
console.log("ready for clicks");
`,
  },
  {
    id: "starvation",
    name: "Starving the loop",
    code: `// This microtask always queues another one,
// so the timer never gets its turn.
setTimeout(() => console.log("never runs"), 0);

function again() {
  queueMicrotask(again);
}

again();
`,
  },
];
