# Event loop visualizer

Write JavaScript and watch the event loop run it, one step at a time.

The event loop is drawn as a transit map. A train circles the loop and stops at
three stations: run one task, run every microtask, paint if it's time. Each queue
is a line feeding its station, and the call stack sits inside the loop.

![The visualizer partway through an example](docs/screenshot.jpg)

## Run it

You need Node 20 or newer. There is nothing to install or build.

```
npm start
```

Then open http://localhost:5173. Run the tests with `npm test`.

## What you can do

- Edit the code, or pick one of the eight examples. The map follows your program.
- Play, step forward, step back, or drag the slider to any moment.
- Press **Click me** at any step to fire a real click task at that exact moment,
  even while the script is blocking.
- Hover a callback to see its line in the code. Select a console line to jump to
  the step that printed it.
- Use the left and right arrow keys to step, and space to play or pause.

## How it works

`src/engine.js` is a small JavaScript interpreter with its own event loop and a
virtual clock. It runs the program once, records a snapshot after each event, and
the page plays the snapshots back. A button click re-runs the program with the
click inserted at that step.

Your code never runs as real JavaScript in the page. Parsing is done by
[acorn](https://github.com/acornjs/acorn), copied into `vendor/`.

The tests run the same snippets here and in Node and compare the output order,
including the extra microtask turns that `await` and returned promises cost.

## What it supports

Functions, closures, `async`/`await`, promises and their combinators, timers,
`queueMicrotask`, `requestAnimationFrame`, loops, destructuring, `try`/`catch`,
and common array and string methods.

Three stand-ins for the outside world:

- `block(ms)` keeps the call stack busy, like a slow loop would.
- `fetch(url)` is pretend. It always answers after 100 ms with a sample user.
- `button` is the **Click me** button. Use `button.addEventListener("click", fn)`.

## Simplifications

- Code takes no time to run unless you call `block(ms)`.
- All tasks share one queue. Real browsers have several and may reorder them.
- The screen refreshes every 16 ms. Nested timers are not held to the browser's
  4 ms minimum.
- Classes, generators, regular expressions and modules are not supported yet.
- Programs stop after 1,200 steps, so endless loops are safe to try.

## License

MIT
