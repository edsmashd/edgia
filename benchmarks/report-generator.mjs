import fs from 'node:fs';
import path from 'node:path';
import { ensureReportsDir } from './lib/harness.mjs';

const SCREENSHOTS = [
  { file: 'baseline-ads.png', title: 'Baseline Stock Edge — Ads & Trackers Exposed' },
  { file: 'edgier-ads.png', title: 'Edgier Shield + Companion — Scrubbed & Blocked' },
  { file: 'baseline-cookies.png', title: 'Baseline Stock Edge — 5 CMP Banners Visible' },
  { file: 'edgier-cookies.png', title: 'Edgier Companion — Smart Cookie Hybrid Dismissed' },
  { file: 'quarantine-interstitial.png', title: 'Edgier Shield — NRD Quarantine Interstitial' },
  { file: 'edgier-newtab.png', title: 'Edgier Companion — New Tab Live Telemetry' },
  { file: 'phish-warning.png', title: 'Edgier Vault — Lookalike Phish Domain Mismatch Warning' },
  { file: 'private-pin-curtain.png', title: 'Edgier Private Session — PIN Lock Curtain' }
];

function fmtBytes(b) {
  if (b === null || b === undefined) return 'n/a';
  return `${(b / 1024).toFixed(2)} KB (${b} B)`;
}

function fmtHeap(b) {
  if (b === null || b === undefined) return 'n/a';
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function generateScorecard(runSummary) {
  const reportsDir = ensureReportsDir();
  const { generatedAt, durationMs, suites, allPassed } = runSummary;

  const totalCells = suites.reduce((acc, s) => acc + s.cells.length, 0);
  const passedCells = suites.reduce(
    (acc, s) => acc + s.cells.filter((c) => c.passed).length,
    0
  );

  const s01 = suites.find((s) => s.suite === '01-baseline-fails')?.metrics || {};
  const s02 = suites.find((s) => s.suite === '02-shield-proxy')?.metrics || {};
  const s04 = suites.find((s) => s.suite === '04-extension-ux')?.metrics || {};

  const stockAds = s01.adsPage || {};
  const edgierAds = s02.adsPage || {};
  const stockCmp = s01.cmpPage || {};
  const edgierCmp = s04.cmpPage || {};

  const perfRows = [
    {
      metric: 'Ads Fixture — Network Requests',
      stock: stockAds.requestCount ?? 'n/a',
      edgier: edgierAds.requestCount ?? 'n/a'
    },
    {
      metric: 'Ads Fixture — Transferred Bytes',
      stock: fmtBytes(stockAds.responseBytes),
      edgier: fmtBytes(edgierAds.responseBytes)
    },
    {
      metric: 'Ads Fixture — DOMContentLoaded (ms)',
      stock: stockAds.domContentLoadedMs ?? 'n/a',
      edgier: edgierAds.domContentLoadedMs ?? 'n/a'
    },
    {
      metric: 'Ads Fixture — Load Event (ms)',
      stock: stockAds.loadEventMs ?? 'n/a',
      edgier: edgierAds.loadEventMs ?? 'n/a'
    },
    {
      metric: 'Ads Fixture — Wall Load (ms)',
      stock: stockAds.wallLoadMs ?? 'n/a',
      edgier: edgierAds.wallLoadMs ?? 'n/a'
    },
    {
      metric: 'Ads Fixture — JS Heap Used',
      stock: fmtHeap(stockAds.jsHeapBytes),
      edgier: fmtHeap(edgierAds.jsHeapBytes)
    },
    {
      metric: 'Ads Fixture — Server Ad Hits',
      stock: s01.serverStats?.adScriptHits ?? 'n/a',
      edgier: s02.serverStats?.adScriptHits ?? 'n/a'
    },
    {
      metric: 'Ads Fixture — Server Pixel Hits',
      stock: s01.serverStats?.pixelHits ?? 'n/a',
      edgier: s02.serverStats?.pixelHits ?? 'n/a'
    },
    {
      metric: 'CMP Fixture — Wall Load (ms)',
      stock: stockCmp.wallLoadMs ?? 'n/a',
      edgier: edgierCmp.wallLoadMs ?? 'n/a'
    }
  ];

  // Markdown Scorecard
  const md = [];
  md.push('# Project Edgier — Proof Matrix Scorecard');
  md.push('');
  md.push(`- **Overall Verdict:** ${allPassed ? 'PASS' : 'FAIL'} (${passedCells}/${totalCells} cells passed)`);
  md.push(`- **Generated At:** ${generatedAt}`);
  md.push(`- **Total Duration:** ${(durationMs / 1000).toFixed(2)}s`);
  md.push('');
  md.push('## Cell-by-Cell Matrix');
  md.push('');
  md.push('| Suite | Cell ID | Check | Status | Observed Detail |');
  md.push('| :--- | :--- | :--- | :--- | :--- |');
  for (const s of suites) {
    if (s.error && s.cells.length === 0) {
      md.push(`| ${s.suite} | ${s.suite}.error | Suite execution | FAIL | ${s.error.replaceAll('|', '\\|')} |`);
    }
    for (const c of s.cells) {
      md.push(
        `| ${s.suite} | \`${c.id}\` | ${c.label.replaceAll('|', '\\|')} | ${c.passed ? 'PASS' : 'FAIL'} | ${String(c.detail || '').replaceAll('|', '\\|')} |`
      );
    }
    if (s.error && s.cells.length > 0) {
      md.push(`| ${s.suite} | ${s.suite}.error | Suite tail error | FAIL | ${s.error.replaceAll('|', '\\|')} |`);
    }
  }
  md.push('');
  md.push('## Stock Edge vs Edgier Performance & Telemetry');
  md.push('');
  md.push('| Metric | Stock Edge (Baseline) | Edgier (Shield + Companion) |');
  md.push('| :--- | :--- | :--- |');
  for (const r of perfRows) {
    md.push(`| ${r.metric} | ${r.stock} | ${r.edgier} |`);
  }
  md.push('');
  md.push('## Visual Evidence');
  md.push('');
  for (const shot of SCREENSHOTS) {
    const exists = fs.existsSync(path.join(reportsDir, shot.file));
    md.push(`- **${shot.title}:** \`${shot.file}\` (${exists ? 'captured' : 'missing'})`);
  }
  md.push('');

  const mdPath = path.join(reportsDir, 'SCORECARD.md');
  fs.writeFileSync(mdPath, md.join('\n'), 'utf8');

  // HTML Scorecard
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Project Edgier — Proof Matrix Scorecard</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0e14;
      --card: #141923;
      --border: #263042;
      --text: #e6edf3;
      --muted: #94a3b8;
      --ok: #22c55e;
      --fail: #ef4444;
      --accent: #38bdf8;
    }
    body {
      margin: 0;
      padding: 32px;
      background: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, Segoe UI, sans-serif;
    }
    .wrap { max-width: 1120px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 16px;
      margin-bottom: 24px;
    }
    .verdict {
      padding: 8px 16px;
      border-radius: 999px;
      font-weight: 700;
      font-size: 14px;
      background: ${allPassed ? 'rgba(34,197,94,0.15)' : 'rgba(239,68,68,0.15)'};
      color: ${allPassed ? 'var(--ok)' : 'var(--fail)'};
      border: 1px solid ${allPassed ? 'rgba(34,197,94,0.4)' : 'rgba(239,68,68,0.4)'};
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px;
      margin-bottom: 24px;
    }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td {
      text-align: left;
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th { color: var(--muted); font-weight: 600; }
    .badge-pass { color: var(--ok); font-weight: 700; }
    .badge-fail { color: var(--fail); font-weight: 700; }
    code { font-family: ui-monospace, Consolas, monospace; color: var(--accent); }
    .gallery {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 16px;
    }
    figure {
      margin: 0;
      background: #0f131b;
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }
    figure img { width: 100%; display: block; }
    figcaption { padding: 10px 12px; font-size: 12px; color: var(--muted); }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1 style="margin:0 0 6px;">Project Edgier — Proof Matrix Scorecard</h1>
        <div style="color:var(--muted);font-size:13px;">Generated ${escapeHtml(generatedAt)} • Duration ${(durationMs / 1000).toFixed(2)}s</div>
      </div>
      <div class="verdict">${allPassed ? 'PASS' : 'FAIL'} • ${passedCells}/${totalCells} Cells</div>
    </header>

    <section class="card">
      <h2 style="margin-top:0;">Cell-by-Cell Verification Matrix</h2>
      <table>
        <thead>
          <tr><th>Suite</th><th>Cell ID</th><th>Check</th><th>Status</th><th>Observed Detail</th></tr>
        </thead>
        <tbody>
          ${suites
            .map((s) => {
              const rows = s.cells.map(
                (c) => `<tr>
                  <td>${escapeHtml(s.suite)}</td>
                  <td><code>${escapeHtml(c.id)}</code></td>
                  <td>${escapeHtml(c.label)}</td>
                  <td class="${c.passed ? 'badge-pass' : 'badge-fail'}">${c.passed ? 'PASS' : 'FAIL'}</td>
                  <td><code>${escapeHtml(c.detail)}</code></td>
                </tr>`
              );
              if (s.error) {
                rows.push(`<tr>
                  <td>${escapeHtml(s.suite)}</td>
                  <td><code>${escapeHtml(s.suite)}.error</code></td>
                  <td>Suite execution</td>
                  <td class="badge-fail">FAIL</td>
                  <td><code>${escapeHtml(s.error)}</code></td>
                </tr>`);
              }
              return rows.join('\n');
            })
            .join('\n')}
        </tbody>
      </table>
    </section>

    <section class="card">
      <h2 style="margin-top:0;">Stock Edge vs Edgier Performance &amp; Telemetry</h2>
      <table>
        <thead>
          <tr><th>Metric</th><th>Stock Edge (Baseline)</th><th>Edgier (Shield + Companion)</th></tr>
        </thead>
        <tbody>
          ${perfRows
            .map(
              (r) => `<tr>
                <td>${escapeHtml(r.metric)}</td>
                <td>${escapeHtml(r.stock)}</td>
                <td>${escapeHtml(r.edgier)}</td>
              </tr>`
            )
            .join('\n')}
        </tbody>
      </table>
    </section>

    <section class="card">
      <h2 style="margin-top:0;">Captured Visual Evidence</h2>
      <div class="gallery">
        ${SCREENSHOTS.filter((s) => fs.existsSync(path.join(reportsDir, s.file)))
          .map(
            (s) => `<figure>
              <img src="${escapeHtml(s.file)}" alt="${escapeHtml(s.title)}" />
              <figcaption>${escapeHtml(s.title)} (<code>${escapeHtml(s.file)}</code>)</figcaption>
            </figure>`
          )
          .join('\n')}
      </div>
    </section>
  </div>
</body>
</html>`;

  const htmlPath = path.join(reportsDir, 'SCORECARD.html');
  fs.writeFileSync(htmlPath, html, 'utf8');

  return { mdPath, htmlPath };
}
