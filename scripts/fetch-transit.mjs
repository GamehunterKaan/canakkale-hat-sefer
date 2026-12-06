/** Hourly transit refresh from ulasim.canakkale.bel.tr. Imports are side-effect free for offline tests. */
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { refreshTransit } from './lib/transit-refresh.mjs';

async function main() {
  if (process.argv.includes('--self-test')) {
    await import('../test/transit-test.mjs');
    return;
  }
  if (process.argv.length > 2) throw new Error('Usage: node scripts/fetch-transit.mjs [--self-test]');
  const result = await refreshTransit();
  for (const error of result.report.errors) console.error(error);
  for (const warning of result.report.warnings) console.warn('warning: ' + warning);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const sources = result.report.sources.map(s => `- ${s.state === 'ok' ? '✅' : '❌'} [${s.label}](${s.url})`).join('\n');
    const upcoming = result.report.upcoming.map(u => `- ${u.line}: new ${u.gun} timetable from ${u.from} ([PDF](${u.url}))`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Transit data verification: ${result.ok ? 'passed' : 'FAILED'}\n\n` +
      `[Municipality lines page](${result.report.sourcePage})\n\n${sources}\n\n` +
      [...upcoming, ...result.report.errors.map(e => `- ${e.replace(/\n/g, '; ')}`)].join('\n') + '\n');
  }
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exitCode = 1; });
}
