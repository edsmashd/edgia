import path from 'node:path';
import { startFixtureServer } from '../fixture-server.mjs';
import {
  assert,
  ensureReportsDir,
  EXTENSION_ID,
  launchEdgierEdge,
  navigateWithMetrics,
  startShield
} from '../lib/harness.mjs';

export async function runSuite02() {
  const reportsDir = ensureReportsDir();
  const fixtureServer = await startFixtureServer();
  let shield = null;
  let browser = null;

  const cells = [];
  const metrics = {};

  try {
    shield = await startShield({ fixtureServer });
    browser = await launchEdgierEdge({ shield });
    const page = await browser.context.newPage();

    // 1. Scrub mode: ads, 1x1 pixel, Shadow-HTML inline script, cosmetic ad box
    fixtureServer.resetStats();
    const adsUrl = `https://app.test.local:${fixtureServer.httpsPort}/ads-and-trackers.html`;
    const adsMetrics = await navigateWithMetrics(page, adsUrl);
    metrics.adsPage = adsMetrics;

    const scrubEval = await page.evaluate(() => {
      const box = document.getElementById('cosmetic-ad-box');
      const cs = box ? window.getComputedStyle(box) : null;
      return {
        extAdLoaded: window.__EXT_AD_LOADED,
        inlineAdExecuted: window.__AD_EXECUTED,
        cnameLoaded: window.__CNAME_LOADED,
        cosmeticHidden: Boolean(box && cs && (cs.display === 'none' || cs.visibility === 'hidden'))
      };
    });
    const srvStats = fixtureServer.getStats();

    await page.screenshot({ path: path.join(reportsDir, 'edgier-ads.png'), fullPage: true });

    const adsBlockedOk =
      srvStats.adScriptHits === 0 &&
      srvStats.pixelHits === 0 &&
      scrubEval.extAdLoaded === undefined &&
      scrubEval.inlineAdExecuted === undefined &&
      scrubEval.cosmeticHidden;

    assert(
      adsBlockedOk,
      `Scrub mode failed to block ads/pixels/inline script: ${JSON.stringify({ srvStats, scrubEval })}`
    );
    cells.push({
      id: '02.ads-pixel-shadow-scrub',
      label: 'Scrub mode blocks ad.js (0 hits), p.gif (0 hits), strips <script data-edgier-ad>, hides cosmetic banner',
      passed: adsBlockedOk,
      detail: `adHits=${srvStats.adScriptHits}, pixelHits=${srvStats.pixelHits}, inlineExec=${String(scrubEval.inlineAdExecuted)}, cosmeticHidden=${scrubEval.cosmeticHidden}`
    });

    // 2. Query param stripping: utm_source & fbclid stripped, real=keep preserved
    await page.click('#tracked-nav-link');
    await page.waitForLoadState('load');
    const landingStats = fixtureServer.getStats();
    const clientSearch = await page.evaluate(() => window.__CLIENT_SEARCH);
    const paramsStrippedOk =
      landingStats.trackerParamHits === 0 &&
      landingStats.lastLandingQuery === '?real=keep' &&
      clientSearch === '?real=keep';

    assert(
      paramsStrippedOk,
      `Query param stripping failed: server=${landingStats.lastLandingQuery}, client=${clientSearch}`
    );
    cells.push({
      id: '02.tracker-param-strip',
      label: 'Shield strips utm_source & fbclid while preserving real=keep',
      passed: paramsStrippedOk,
      detail: `serverQuery=${landingStats.lastLandingQuery}, clientSearch=${clientSearch}`
    });

    // 3. Toggle passthrough via PATCH /v1/config and verify inline Shadow-HTML script executes, then restore scrub
    const patchPass = await shield.apiFetch('/v1/config', {
      method: 'PATCH',
      body: { proxy_mode: 'passthrough' }
    });
    assert(patchPass.ok && patchPass.data?.proxy_mode === 'passthrough', 'PATCH /v1/config passthrough failed');

    await page.goto(adsUrl, { waitUntil: 'load', timeout: 15000 });
    const passEval = await page.evaluate(() => ({
      inlineAdExecuted: window.__AD_EXECUTED
    }));
    const passthroughOk = passEval.inlineAdExecuted === true;
    assert(passthroughOk, `Expected passthrough mode to allow inline script, got ${JSON.stringify(passEval)}`);

    const patchScrub = await shield.apiFetch('/v1/config', {
      method: 'PATCH',
      body: { proxy_mode: 'scrub' }
    });
    assert(patchScrub.ok && patchScrub.data?.proxy_mode === 'scrub', 'PATCH /v1/config scrub restore failed');

    cells.push({
      id: '02.passthrough-toggle',
      label: 'PATCH /v1/config toggles passthrough (inline script executes) and restores scrub mode',
      passed: passthroughOk && patchScrub.data?.proxy_mode === 'scrub',
      detail: `passthroughInlineExec=${passEval.inlineAdExecuted}, restored=${patchScrub.data?.proxy_mode}`
    });

    // 4. Minimal New Tab + Security Inspector Pane (popup.html) telemetry & actions
    const newtabUrl = `chrome-extension://${EXTENSION_ID}/newtab/newtab.html`;
    await page.goto(newtabUrl, { waitUntil: 'load', timeout: 15000 });
    const newtabCheck = await page.evaluate(() => {
      const inp = document.getElementById('q');
      return {
        hasInput: Boolean(inp),
        placeholder: inp?.getAttribute('placeholder') || '',
        hasSlopTelemetry: Boolean(document.getElementById('s-blocked'))
      };
    });
    await page.screenshot({ path: path.join(reportsDir, 'edgier-newtab.png'), fullPage: true });

    const popupUrl = `chrome-extension://${EXTENSION_ID}/popup/popup.html`;
    await page.goto(popupUrl, { waitUntil: 'load', timeout: 15000 });
    await page.waitForFunction(
      () => {
        const badge = document.getElementById('shield-status')?.textContent || '';
        const blocked = Number(document.getElementById('s-blocked')?.textContent || '0');
        return badge.includes('Online') && blocked > 0;
      },
      null,
      { timeout: 8000 }
    );
    const newtabData = await page.evaluate(() => ({
      shieldBadge: document.getElementById('shield-status')?.textContent,
      blocked: Number(document.getElementById('s-blocked')?.textContent || '0'),
      scrubbed: Number(document.getElementById('s-scrubbed')?.textContent || '0'),
      savedKb: document.getElementById('s-saved')?.textContent,
      eventsCount: document.querySelectorAll('#events-list li').length
    }));
    await page.screenshot({ path: path.join(reportsDir, 'edgier-inspector-popup.png'), fullPage: true });

    const newtabOk =
      newtabCheck.hasInput &&
      newtabCheck.placeholder.includes('DuckDuckGo') &&
      !newtabCheck.hasSlopTelemetry &&
      String(newtabData.shieldBadge).includes('Online') &&
      newtabData.blocked > 0 &&
      newtabData.eventsCount > 0;
    assert(newtabOk, `Newtab + Inspector verification failed: ${JSON.stringify({ newtabCheck, newtabData })}`);
    cells.push({
      id: '02.newtab-telemetry',
      label: 'Minimal New Tab (DuckDuckGo/URL) + Security Inspector Pane displays live telemetry & actions',
      passed: newtabOk,
      detail: `newtab=minimal(DDG), shield="${newtabData.shieldBadge}", blocked=${newtabData.blocked}, scrubbed=${newtabData.scrubbed}, savedKB=${newtabData.savedKb}, events=${newtabData.eventsCount}`
    });

    return {
      suite: '02-shield-proxy',
      passed: cells.every((c) => c.passed),
      cells,
      metrics: {
        ...metrics,
        newtabData,
        serverStats: srvStats
      }
    };
  } finally {
    if (browser) await browser.close();
    if (shield) await shield.stop();
    await fixtureServer.close();
  }
}
