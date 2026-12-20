/**
 * Seed and number of runs for a file of random tests. Every run draws another seed and prints it; `FC_SEED=<seed>`
 * repeats a run, `FC_RUNS` sets how many cases it tries.
 */
export function randomRuns(file: string, defaultRuns: number): { seed: number; runs: number } {
  const seed = Number(process.env['FC_SEED'] || Date.now() % 2 ** 31)
  const runs = Number(process.env['FC_RUNS'] || defaultRuns)
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(runs)) throw new Error('FC_SEED and FC_RUNS must be numbers')
  console.log(`${file} seed: ${seed} (repeat with FC_SEED=${seed})`)
  return { seed, runs }
}
