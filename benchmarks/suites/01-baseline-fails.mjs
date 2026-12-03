import path from 'node:path';
import { startFixtureServer } from '../fixture-server.mjs';
import {
  assert,
  ensureReportsDir,
  launchStockEdge,
  navigateWithMetrics
} from '../lib/harness.mjs';

export async function runSuite01() {
  const reportsDir = ensureReportsDir();
  const fixtureServer = await startFixtureServer();
  let browser = null;

  const cells = [];
  const metrics = {};

  try {
    browser = await launchStockEdge({ fixtureServer });
    const page = await browser.context.newPage();

    // 1. Ads, Pixels, Inline Shadow-HTML Script, CNAME, Cosmetic Banner
    fixtureServer.resetStats();
    const adsUrl = `https://app.test.local:${fixtureServer.httpsPort}/ads-and-trackers.html`;
    const adsMetrics = await navigateWithMetrics(page, adsUrl);
    metrics.adsPage = adsMetrics;

    const adsEval = await page.evaluate(() => {
      const box = document.getElementById('cosmetic-ad-box');
      const cs = box ? window.getComputedStyle(box) : null;
      return {
        extAdLoaded: Boolean(window.__EXT_AD_LOADED),
        inlineAdExecuted: Boolean(window.__AD_EXECUTED),
        cnameLoaded: Boolean(window.__CNAME_LOADED),
        cosmeticVisible: Boolean(box && cs && cs.display !== 'none' && box.offsetHeight > 0)
      };
    });
    const srvStats = fixtureServer.getStats();

    await page.screenshot({ path: path.join(reportsDir, 'baseline-ads.png'), fullPage: true });

    const baselineAdExposed =
      srvStats.adScriptHits >= 1 &&
      srvStats.pixelHits >= 1 &&
      srvStats.cnameHits >= 1 &&
      adsEval.extAdLoaded &&
      adsEval.inlineAdExecuted &&
      adsEval.cnameLoaded &&
      adsEval.cosmeticVisible;

    assert(baselineAdExposed, `Expected Stock Edge to fail ad/tracker checks: ${JSON.stringify({ srvStats, adsEval })}`);
    cells.push({
      id: '01.ads-and-trackers',
      label: 'Stock Edge exposes ads, 1x1 pixel, inline ad script, CNAME script & cosmetic banner',
      passed: baselineAdExposed,
      detail: `adHits=${srvStats.adScriptHits}, pixelHits=${srvStats.pixelHits}, cnameHits=${srvStats.cnameHits}, inlineExec=${adsEval.inlineAdExecuted}`
    });

    // 2. Tracking Query Params reach server untouched
    await page.click('#tracked-nav-link');
    await page.waitForLoadState('load');
    const landingStats = fixtureServer.getStats();
    const clientSearch = await page.evaluate(() => window.__CLIENT_SEARCH);
    const paramsLeaked =
      landingStats.trackerParamHits >= 1 &&
      String(landingStats.lastLandingQuery).includes('utm_source=evil') &&
      String(landingStats.lastLandingQuery).includes('fbclid=12345') &&
      String(clientSearch).includes('utm_source=evil');

    assert(paramsLeaked, `Expected Stock Edge to leak tracking query params: ${JSON.stringify(landingStats)}`);
    cells.push({
      id: '01.tracker-params',
      label: 'Stock Edge sends utm_source & fbclid to server untouched',
      passed: paramsLeaked,
      detail: `serverQuery=${landingStats.lastLandingQuery}`
    });

    // 3. CMP Banners remain visible in Stock Edge
    const cmpUrl = `https://app.test.local:${fixtureServer.httpsPort}/cmp-banners.html`;
    const cmpMetrics = await navigateWithMetrics(page, cmpUrl);
    metrics.cmpPage = cmpMetrics;
    await page.waitForTimeout(400);

    const visibleCmps = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('[data-cmp]')).filter((el) => {
        const cs = window.getComputedStyle(el);
        return cs.display !== 'none' && el.offsetHeight > 0;
      }).length;
    });
    await page.screenshot({ path: path.join(reportsDir, 'baseline-cookies.png'), fullPage: true });

    assert(visibleCmps === 5, `Expected all 5 CMP banners visible in Stock Edge, got ${visibleCmps}`);
    cells.push({
      id: '01.cmp-banners',
      label: 'Stock Edge leaves all 5 CMP banners visible',
      passed: visibleCmps === 5,
      detail: `visibleCmps=${visibleCmps}/5`
    });

    // 4. No Vault autofill / phishing warning on lookalike login page
    const phishUrl = `https://app.test.local.phish.local:${fixtureServer.httpsPort}/login-and-phish.html`;
    await navigateWithMetrics(page, phishUrl);
    const hasVaultUi = await page.evaluate(() => Boolean(document.querySelector('[data-edgier-vault-ui]')));
    assert(!hasVaultUi, 'Expected no Edgier Vault UI in Stock Edge');
    cells.push({
      id: '01.no-vault-phish-guard',
      label: 'Stock Edge has no Vault autofill or phishing domain-mismatch warning',
      passed: !hasVaultUi,
      detail: `vaultUiPresent=${hasVaultUi}`
    });

    return {
      suite: '01-baseline-fails',
      passed: cells.every((c) => c.passed),
      cells,
      metrics: {
        ...metrics,
        serverStats: srvStats
      }
    };
  } finally {
    if (browser) await browser.close();
    await fixtureServer.close();
  }
}
