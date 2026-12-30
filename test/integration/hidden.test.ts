import { afterEach, expect, it } from 'vitest';
import type { FrameEvent } from '../../src/watch.js';
import { createHarness, type Harness } from './harness.js';

let h: Harness | null = null;
afterEach(async () => {
  await h?.cleanup();
  h = null;
});

const PAGE = 'src/pages/Interact.vue';
const MODAL = 'src/components/ConfirmModal.vue';

it('records a mounted component that v-show hides as hidden, and not once it is shown (v0.14)', async () => {
  h = await createHarness();
  await h.start();
  const page = (e: FrameEvent) => e.frame.route === '/manage/interact';
  h.edit(PAGE, (s) => s.replace('v-if="modalOpen"', 'v-show="modalOpen"'));
  const hidden = (await h.waitForFrame(page, 20_000)).frame;
  expect(hidden.renderedFiles).toEqual(expect.arrayContaining([PAGE, MODAL]));
  expect(hidden.hiddenFiles).toEqual([MODAL]);

  const from = h.frames.length;
  h.edit(PAGE, (s) => s.replace('v-show="modalOpen"', 'v-show="true"'));
  const shown = (await h.waitForFrame(page, 20_000, { from })).frame;
  expect(shown.renderedFiles).toContain(MODAL);
  expect(shown.hiddenFiles).toBeUndefined();
});
