// A CPU hog standing in for a busy Django: N busy threads, one JSON line per second with the
// iterations completed in that second. Plain JS so it runs in the same image:
//   node bench/load/hog.mjs <threads> <seconds>
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

if (isMainThread) {
  const threads = Number(process.argv[2] ?? 2);
  const seconds = Number(process.argv[3] ?? 30);
  let counter = 0;
  for (let i = 0; i < threads; i++) {
    const w = new Worker(new URL(import.meta.url));
    w.on('message', (n) => { counter += n; });
  }
  let last = 0;
  let tick = 0;
  const timer = setInterval(() => {
    const now = counter;
    console.log(JSON.stringify({ t: Date.now(), iterations: now - last }));
    last = now;
    if (++tick >= seconds) {
      clearInterval(timer);
      process.exit(0);
    }
  }, 1000);
} else {
  let x = 1.0001;
  for (;;) {
    for (let k = 0; k < 200_000; k++) x = x * 1.0000001 + Math.sin(k);
    parentPort.postMessage(200_000);
  }
}
