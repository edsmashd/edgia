import fs from 'node:fs';
import path from 'node:path';
import { startFixtureServer } from '../fixture-server.mjs';
import {
  assert,
  ensureReportsDir,
  launchEdgierEdge,
  startShield
} from '../lib/harness.mjs';

export async function runSuite03() {
  const reportsDir = ensureReportsDir();
  const fixtureServer = await startFixtureServer();
  let shield = null;
  let browser = null;

  const cells = [];

  try {
    shield = await startShield({ fixtureServer });
    browser = await launchEdgierEdge({ shield });
    const page = await browser.context.newPage();

    // 1. CNAME Uncloaking: metrics.test.local -> tracker.evil.local
    fixtureServer.resetStats();
    const adsUrl = `https://app.test.local:${fixtureServer.httpsPort}/ads-and-trackers.html`;
    await page.goto(adsUrl, { waitUntil: 'load', timeout: 15000 });
    await page.waitForTimeout(200);

    const cnameEval = await page.evaluate(() => Boolean(window.__CNAME_LOADED));
    const statsRes = await shield.apiFetch('/v1/stats');
    const srvStats = fixtureServer.getStats();

    const cnameOk =
      srvStats.cnameHits === 0 &&
      !cnameEval &&
      (statsRes.data?.cnames_uncloaked ?? 0) >= 1;

    assert(
      cnameOk,
      `CNAME uncloaking failed: srvStats=${JSON.stringify(srvStats)}, cnameEval=${cnameEval}, apiStats=${JSON.stringify(statsRes.data)}`
    );
    cells.push({
      id: '03.cname-uncloak',
      label: 'CNAME uncloaking (metrics.test.local -> tracker.evil.local) blocks request & increments cnames_uncloaked',
      passed: cnameOk,
      detail: `cnameHits=${srvStats.cnameHits}, cnames_uncloaked=${statsRes.data?.cnames_uncloaked}`
    });

    // 2. NRD <30d Quarantine Interstitial + Proceed Once
    const nrdFreshUrl = `https://nrd-fresh.test.local:${fixtureServer.httpsPort}/`;
    await page.goto(nrdFreshUrl, { waitUntil: 'load', timeout: 15000 });

    const interstitialInfo = await page.evaluate(() => {
      const main = document.querySelector('[data-edgier-quarantine="true"]');
      if (!main) return null;
      return {
        host: main.querySelector('[data-field="host"]')?.textContent?.trim(),
        reason: main.querySelector('[data-field="reason"]')?.textContent?.trim(),
        ageDays: main.querySelector('[data-field="domain_age_days"]')?.textContent?.trim(),
        hasToken: Boolean(document.querySelector('input[name="token"]')?.value)
      };
    });

    await page.screenshot({ path: path.join(reportsDir, 'quarantine-interstitial.png'), fullPage: true });

    const interstitialOk =
      Boolean(interstitialInfo) &&
      interstitialInfo.host === 'nrd-fresh.test.local' &&
      interstitialInfo.reason === 'nrd' &&
      Number(interstitialInfo.ageDays) <= 3 &&
      interstitialInfo.hasToken &&
      fixtureServer.getStats().nrdFreshHits === 0;

    assert(interstitialOk, `Quarantine interstitial failed: ${JSON.stringify(interstitialInfo)}`);
    cells.push({
      id: '03.nrd-interstitial',
      label: 'NRD <30d (nrd-fresh.test.local) renders dark Quarantine Interstitial with domain age & reason',
      passed: interstitialOk,
      detail: `host=${interstitialInfo?.host}, reason=${interstitialInfo?.reason}, ageDays=${interstitialInfo?.ageDays}`
    });

    // Click Proceed Once -> single-use HMAC token -> redirects and loads page
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'load', timeout: 15000 }),
      page.click('#edgier-proceed-once')
    ]);

    const loadedHeading = await page.locator('#nrd-loaded').textContent();
    const afterProceedStats = fixtureServer.getStats();
    const proceedOk =
      String(loadedHeading).includes('nrd-fresh.test.local') &&
      afterProceedStats.nrdFreshHits >= 1;

    assert(proceedOk, `Proceed Once failed to load page: heading=${loadedHeading}`);
    cells.push({
      id: '03.quarantine-proceed-once',
      label: 'Clicking "Proceed Once" consumes single-use HMAC token and loads page',
      passed: proceedOk,
      detail: `nrdFreshHits=${afterProceedStats.nrdFreshHits}, heading="${loadedHeading}"`
    });

    // 3. Block Forever on nrd-block.test.local
    const nrdBlockUrl = `https://nrd-block.test.local:${fixtureServer.httpsPort}/`;
    await page.goto(nrdBlockUrl, { waitUntil: 'load', timeout: 15000 });
    await page.waitForSelector('#edgier-block-forever');

    await Promise.all([
      page.waitForNavigation({ waitUntil: 'load', timeout: 15000 }),
      page.click('#edgier-block-forever')
    ]);
    const blockConfirmText = await page.locator('body').innerText();
    assert(
      blockConfirmText.includes('Blocked Forever'),
      `Expected Blocked Forever confirmation, got: ${blockConfirmText}`
    );

    // Subsequent navigation must stay blocked (never hit upstream server, reason=blocklist)
    await page.goto(nrdBlockUrl, { waitUntil: 'load', timeout: 15000 });
    const subsequentReason = await page.evaluate(
      () => document.querySelector('[data-field="reason"]')?.textContent?.trim() || ''
    );
    const overridesPath = path.join(shield.dataDir, 'rules', 'blocklist-overrides.json');
    const overridesJson = JSON.parse(fs.readFileSync(overridesPath, 'utf8'));
    const postBlockStats = fixtureServer.getStats();

    const blockForeverOk =
      postBlockStats.nrdBlockHits === 0 &&
      subsequentReason === 'blocklist' &&
      Array.isArray(overridesJson.block_forever) &&
      overridesJson.block_forever.includes('nrd-block.test.local');

    assert(
      blockForeverOk,
      `Block Forever verification failed: nrdBlockHits=${postBlockStats.nrdBlockHits}, reason=${subsequentReason}`
    );
    cells.push({
      id: '03.quarantine-block-forever',
      label: '"Block Forever" persists override & blocks subsequent requests (0 upstream hits)',
      passed: blockForeverOk,
      detail: `nrdBlockHits=${postBlockStats.nrdBlockHits}, subsequentReason=${subsequentReason}`
    });

    return {
      suite: '03-quarantine-cname',
      passed: cells.every((c) => c.passed),
      cells,
      metrics: {
        cnamesUncloaked: statsRes.data?.cnames_uncloaked ?? 0,
        quarantinedTotal: (await shield.apiFetch('/v1/stats')).data?.quarantined_total ?? 0
      }
    };
  } finally {
    if (browser) await browser.close();
    if (shield) await shield.stop();
    await fixtureServer.close();
  }
}
