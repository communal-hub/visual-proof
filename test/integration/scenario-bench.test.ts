import fs from 'node:fs';
import path from 'node:path';
import { it } from 'vitest';
import { createHarness } from './harness.js';
/**
 * One save under eight claimed booking scenarios of 20 steps (fixed waits, slow endpoints, a debounced search). Run with
 * `VP_BENCH=1 npx vitest run --project integration test/integration/scenario-bench.test.ts`; `VP_BENCH_CONFIG='{"pace":"real"}'`
 * waits like v0.15 did.
 */
const places = ['Riverside Hall', 'Riverside Kitchen', 'Council Room'];
const text = (i: number) => `goto /manage/wizard
wait .place
click .place:has-text("${places[i % 3]}")
wait 600
click [data-test=to-times]
wait .day
click .day>>nth=${i}
wait .slot
click .slot>>nth=${i % 4}
wait 1000
click [data-test=to-owner]
wait 1500
fill [data-test=owner] Riley
wait 1000
click .person:has-text("Riley Admin")
wait 600
click [data-test=to-summary]
wait [data-test=total]
wait 1500
still summary
`;
it.runIf(process.env.VP_BENCH)('8 claimed scenarios', async () => {
  const N = 8;
  const h = await createHarness({ config: JSON.parse(process.env.VP_BENCH_CONFIG ?? '{}') });
  try {
    fs.mkdirSync(path.join(h.dir, '.visual-proof/sidecars'), { recursive: true });
    for (let i = 0; i < N; i++) fs.writeFileSync(path.join(h.dir, `.visual-proof/sidecars/w${i}.vp`), text(i));
    h.commitAll('s');
    fs.mkdirSync(h.dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(h.dirs.statusDir, 'claim.md'), Array.from({ length: N }, (_, i) => `- sidecar w${i} / summary: x`).join('\n') + '\n');
    await h.start();
    for (let n = 1; n <= 1; n++) {
      const from = h.frames.length, t = Date.now();
      h.edit('src/pages/Wizard.vue', (s) => s.replace(/<h1>Book a place.*<\/h1>/, `<h1>Book a place ${n}</h1>`));
      const got = () => h.frames.slice(from).filter((f) => f.frame.route.startsWith('sidecar:') && f.signals.text.includes(`Book a place ${n}`));
      let first = 0;
      while (got().length < N) { if (!first && got().length) first = Date.now() - t; await new Promise((r) => setTimeout(r, 20)); }
      process.stderr.write(`first ${first} ms, all ${N}: ${Date.now() - t} ms, clean ${got().filter((f) => f.frame.status === 'clean').length}\n`);
    }
  } finally { await h.cleanup(); }
}, 175_000);
