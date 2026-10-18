// Reads the three containment phases and prints how much each side keeps.
//   node containment-report.mjs <hog-alone.log> <hog-with.log> <closed-alone.json> <closed-with.json>
import { readFileSync } from 'node:fs';

const [, , hogAlone, hogWith, rAlone, rWith] = process.argv;
const hogLines = (f) => readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
const lastResult = (f) => {
  const l = readFileSync(f, 'utf8').split('\n').filter((x) => x.startsWith('RESULT ')).pop();
  if (!l) throw new Error(`no RESULT line in ${f}`);
  return JSON.parse(l.slice(7));
};
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

const alone = lastResult(rAlone);
const withHog = lastResult(rWith);
const h0 = hogLines(hogAlone).slice(2).map((x) => x.iterations); // skip warm-up seconds
const inWindow = hogLines(hogWith).filter((x) => x.t >= withHog.windowStart && x.t <= withHog.windowEnd).map((x) => x.iterations);
if (inWindow.length < 5) throw new Error(`only ${inWindow.length} hog samples inside the renderer window`);

const out = {
  hogAloneItPerSec: Math.round(mean(h0)),
  hogWithRendererItPerSec: Math.round(mean(inWindow)),
  hogRetained: +(mean(inWindow) / mean(h0)).toFixed(3),
  rendererAlonePerMin: alone.perMin,
  rendererWithHogPerMin: withHog.perMin,
  rendererKept: +(withHog.perMin / alone.perMin).toFixed(3),
  hogSamplesInWindow: inWindow.length,
};
console.log(JSON.stringify(out, null, 1));
