// Fails when any mutated file scores under the floor in a Stryker JSON report (Q3/S7: every scoped module at 90 % or more).
// Score = detected / (detected + survived + no coverage); ignored and compile-error mutants are not counted.
import { readFileSync } from 'node:fs';

export const FLOOR = 90;
const DETECTED = new Set(['Killed', 'Timeout']);
const COUNTED = new Set(['Killed', 'Timeout', 'Survived', 'NoCoverage']);

/**
 * @param {{ files: Record<string, { mutants: Array<{ status: string }> }> }} report
 * @returns {Array<{ file: string, score: number, counted: number }>}
 */
export function scores(report) {
  return Object.entries(report.files).map(([file, { mutants }]) => {
    const counted = mutants.filter((m) => COUNTED.has(m.status));
    const detected = counted.filter((m) => DETECTED.has(m.status)).length;
    return {
      file,
      counted: counted.length,
      score: counted.length ? (100 * detected) / counted.length : 100,
    };
  });
}

/**
 * The incremental cache keeps files that were once mutated and no longer are (a service split into a facade and parts); only the files
 * the Stryker config still mutates count.
 * @param {Parameters<typeof scores>[0]} report @param {string[]} mutate @returns {Parameters<typeof scores>[0]}
 */
export function inScope(report, mutate) {
  return {
    files: Object.fromEntries(Object.entries(report.files).filter(([f]) => mutate.includes(f))),
  };
}

/** @param {Parameters<typeof scores>[0]} report @param {number} [floor] @returns {string[]} */
export function belowFloor(report, floor = FLOOR) {
  return scores(report)
    .filter((s) => s.score < floor)
    .map((s) => `${s.file}: ${s.score.toFixed(2)} % is under ${floor} % (${s.counted} mutants)`);
}

if (process.argv[1] === import.meta.filename) {
  const path = process.argv[2] ?? 'backend/reports/mutation/mutation.json';
  const mutate = JSON.parse(readFileSync('backend/stryker.config.json', 'utf8')).mutate;
  const report = inScope(JSON.parse(readFileSync(path, 'utf8')), mutate);
  for (const s of scores(report)) console.log(`${s.score.toFixed(2).padStart(6)} %  ${s.file}`);
  const bad = belowFloor(report);
  if (bad.length) {
    console.error(bad.join('\n'));
    process.exit(1);
  }
}
