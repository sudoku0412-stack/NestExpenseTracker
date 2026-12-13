import { performance } from 'perf_hooks';

/**
 * Steady timing for the "scales roughly linearly" checks.
 *
 * Timing one call at each size is at the mercy of a single GC pause or a
 * busy CI runner: the small input takes ~1 ms, so one 60 ms hiccup on the
 * large input turns a healthy 8x into 40x+ and fails the build (this is
 * what broke main on Dec 12 in pdfExport.perf.test.ts).
 *
 * medianMs runs the function once untimed to warm up the JIT, then times
 * it `runs` times and returns the median, so one outlier can't decide the
 * result. A real O(n^2) regression is slow on every run, so it still
 * shows up in the median.
 */
export function medianMs(fn: () => unknown, runs = 5): number {
  fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}
