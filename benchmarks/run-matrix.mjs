import { runSuite01 } from './suites/01-baseline-fails.mjs';
import { runSuite02 } from './suites/02-shield-proxy.mjs';
import { runSuite03 } from './suites/03-quarantine-cname.mjs';
import { runSuite04 } from './suites/04-extension-ux.mjs';
import { runSuite05 } from './suites/05-vault-and-pin.mjs';
import { generateScorecard } from './report-generator.mjs';

const SUITES = [
  { name: '01-baseline-fails', fn: runSuite01 },
  { name: '02-shield-proxy', fn: runSuite02 },
  { name: '03-quarantine-cname', fn: runSuite03 },
  { name: '04-extension-ux', fn: runSuite04 },
  { name: '05-vault-and-pin', fn: runSuite05 }
];

async function main() {
  const start = Date.now();
  const results = [];

  for (const s of SUITES) {
    console.log(`\n=== Running suite: ${s.name} ===`);
    try {
      const res = await s.fn();
      results.push(res);
      for (const cell of res.cells) {
        console.log(`  [${cell.passed ? 'PASS' : 'FAIL'}] ${cell.id}: ${cell.detail}`);
      }
    } catch (err) {
      console.error(`  [FAIL] ${s.name} threw error: ${err?.stack || err}`);
      results.push({
        suite: s.name,
        passed: false,
        cells: [],
        metrics: {},
        error: String(err?.message || err)
      });
    }
  }

  const allPassed = results.every((r) => r.passed && !r.error);
  const summary = {
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - start,
    allPassed,
    suites: results
  };

  const { mdPath, htmlPath } = generateScorecard(summary);
  console.log(`\n=== Matrix Complete (${allPassed ? 'ALL PASS' : 'FAILED'}) in ${(summary.durationMs / 1000).toFixed(2)}s ===`);
  console.log(`Scorecard MD:   ${mdPath}`);
  console.log(`Scorecard HTML: ${htmlPath}`);

  process.exitCode = allPassed ? 0 : 1;
}

main();
