import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from '../fixture-server.mjs';
import {
  assert,
  EDGE_EXE,
  ensureReportsDir,
  findFreePort,
  launchEdgierEdge,
  navigateWithMetrics,
  startShield
} from '../lib/harness.mjs';

export async function runSuite04() {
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

    // 1. Smart Cookie Hybrid: 4 Tier-1 CMPs + 1 Tier-2 Stubborn + cookie hygiene
    const tier1Cmps = ['onetrust', 'cookiebot', 'quantcast', 'didomi'];
    const tier1Results = [];

    for (const cmp of tier1Cmps) {
      const url = `https://app.test.local:${fixtureServer.httpsPort}/cmp-banners.html?cmp=${cmp}`;
      await page.goto(url, { waitUntil: 'load', timeout: 15000 });
      await page.waitForFunction(
        (name) => {
          const box = document.querySelector(`[data-cmp="${name}"]`);
          if (!box) return false;
          const cs = window.getComputedStyle(box);
          return cs.display === 'none' || box.offsetHeight === 0;
        },
        cmp,
        { timeout: 6000 }
      );
      const actions = await page.evaluate(() => window.__CMP_ACTIONS || []);
      const rejected = actions.some((a) => a.cmp === cmp && a.isReject === true);
      assert(rejected, `Tier-1 CMP ${cmp} was not dismissed via Reject button: ${JSON.stringify(actions)}`);
      tier1Results.push({ cmp, rejected });
    }

    // Tier-2 stubborn modal (no reject button -> fallback clicks Accept & hides + drops tracker cookies)
    const stubbornUrl = `https://app.test.local:${fixtureServer.httpsPort}/cmp-banners.html?cmp=stubborn`;
    const cmpMetrics = await navigateWithMetrics(page, stubbornUrl);
    metrics.cmpPage = cmpMetrics;

    await page.waitForFunction(
      () => {
        const box = document.querySelector('[data-cmp="stubborn"]');
        if (!box) return false;
        const cs = window.getComputedStyle(box);
        return cs.display === 'none' || box.offsetHeight === 0;
      },
      null,
      { timeout: 6000 }
    );
    // Allow async chrome.cookies.remove in Service Worker to complete
    await page.waitForTimeout(400);

    await page.screenshot({ path: path.join(reportsDir, 'edgier-cookies.png'), fullPage: true });

    const cookies = await browser.context.cookies(`https://app.test.local:${fixtureServer.httpsPort}`);
    const cookieNames = new Set(cookies.map((c) => c.name));
    const sessionAuth = cookies.find((c) => c.name === 'session_auth');

    const cookieHygieneOk =
      tier1Results.length === 4 &&
      sessionAuth?.value === 'valid_user' &&
      !cookieNames.has('_ga') &&
      !cookieNames.has('OptanonConsent');

    assert(
      cookieHygieneOk,
      `Cookie hygiene check failed: cookies=${JSON.stringify(cookies)}, tier1=${JSON.stringify(tier1Results)}`
    );
    cells.push({
      id: '04.smart-cookie-hybrid',
      label: 'Smart Cookie Hybrid dismisses all 5 CMPs (Tier-1 reject + Tier-2 stubborn) & preserves session_auth while clearing _ga/OptanonConsent',
      passed: cookieHygieneOk,
      detail: `tier1=${tier1Results.length}/4 rejected, session_auth=${sessionAuth?.value}, remaining=[${Array.from(cookieNames).join(',')}]`
    });

    // 2. Google Preferred Default Account Pinner
    await browser.sw.evaluate(async () => {
      await chrome.storage.local.set({
        edgier_google_config: {
          enabled: true,
          defaultEmail: 'preferred@gmail.com',
          services: {},
          customHosts: {
            'google.test.local': 'preferred@gmail.com'
          }
        }
      });
    });
    await page.waitForTimeout(150);

    const googleBase = `https://google.test.local:${fixtureServer.httpsPort}`;
    await page.goto(`${googleBase}/google-mock.html`, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch((err) => {
      if (!String(err?.message || err).includes('ERR_ABORTED')) throw err;
    });
    await page.waitForFunction(
      () => {
        try {
          const u = new URL(window.location.href);
          return (
            document.readyState === 'complete' &&
            u.searchParams.get('authuser') === 'preferred@gmail.com'
          );
        } catch {
          return false;
        }
      },
      null,
      { timeout: 8000 }
    );
    const pinnedUrl = page.url();

    // Verify loop-guards on /u/1/ and /AccountChooser
    await page.goto(`${googleBase}/u/1/`, { waitUntil: 'load', timeout: 15000 });
    await page.waitForTimeout(400);
    const u1Parsed = new URL(page.url());
    const u1Safe = u1Parsed.pathname === '/u/1/' && !u1Parsed.searchParams.has('authuser');

    await page.goto(`${googleBase}/AccountChooser`, { waitUntil: 'load', timeout: 15000 });
    await page.waitForTimeout(400);
    const chooserParsed = new URL(page.url());
    const chooserSafe =
      chooserParsed.pathname === '/AccountChooser' && !chooserParsed.searchParams.has('authuser');

    const googlePinOk =
      new URL(pinnedUrl).searchParams.get('authuser') === 'preferred@gmail.com' &&
      u1Safe &&
      chooserSafe;

    assert(googlePinOk, `Google pinner check failed: pinned=${pinnedUrl}, u1=${u1Parsed.href}, chooser=${chooserParsed.href}`);
    cells.push({
      id: '04.google-account-pinner',
      label: 'Google Account Pinner adds ?authuser=preferred@gmail.com and never loops on /u/1/ or /AccountChooser',
      passed: googlePinOk,
      detail: `pinned=${pinnedUrl}, u1Safe=${u1Safe}, chooserSafe=${chooserSafe}`
    });

    // 3. Zap & Learn interactive picker + Shield persistence + 0ms pre-paint reload hide
    const zapUrl = `https://app.test.local:${fixtureServer.httpsPort}/zap-target.html`;
    await page.goto(zapUrl, { waitUntil: 'load', timeout: 15000 });

    const beforeZapVisible = await page.evaluate(() => {
      const el = document.getElementById('annoying-promo-modal');
      return Boolean(el && window.getComputedStyle(el).display !== 'none' && el.offsetHeight > 0);
    });
    assert(beforeZapVisible, 'Expected #annoying-promo-modal to be visible before Zap');

    // Trigger Zap picker on the active tab via Service Worker
    await browser.sw.evaluate(async (targetUrl) => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t) => t.url && t.url.startsWith(targetUrl));
      if (!tab?.id) throw new Error('Could not find zap target tab');
      await chrome.tabs.sendMessage(tab.id, { type: 'EDGIER_START_ZAP' });
    }, zapUrl);

    await page.waitForSelector('[data-edgier-zap-overlay="1"]', { state: 'attached', timeout: 5000 });
    const modalBox = await page.locator('#annoying-promo-modal').boundingBox();
    assert(modalBox && modalBox.width > 0 && modalBox.height > 0, 'Missing #annoying-promo-modal bounding box');

    // Click inside #annoying-promo-modal's 18px padding corner so elementsFromPoint hits the modal itself
    const zapX = modalBox.x + modalBox.width - 8;
    const zapY = modalBox.y + 8;
    await page.mouse.move(zapX, zapY);
    await page.waitForTimeout(100);
    await page.mouse.click(zapX, zapY);

    await page.waitForFunction(() => {
      const el = document.getElementById('annoying-promo-modal');
      return el && window.getComputedStyle(el).display === 'none';
    }, null, { timeout: 5000 });

    // Wait briefly for POST /v1/rules/zap to persist on Shield
    await page.waitForTimeout(300);
    const zapRulesRes = await shield.apiFetch('/v1/rules/zap');
    const savedRule = (zapRulesRes.data?.rules || []).find(
      (r) => r.domain === 'app.test.local' && r.selector === '#annoying-promo-modal'
    );
    assert(Boolean(savedRule), `Expected Zap rule persisted in Shield API: ${JSON.stringify(zapRulesRes.data)}`);

    // Full page reload: verify 0ms pre-paint hiding immediately on DOMContentLoaded
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
    const hiddenPrePaint = await page.evaluate(() => {
      const styleEl = document.getElementById('edgier-cosmetic-zap');
      const el = document.getElementById('annoying-promo-modal');
      const cs = el ? window.getComputedStyle(el) : null;
      return {
        hasZapStyle: Boolean(styleEl && styleEl.textContent.includes('#annoying-promo-modal')),
        display: cs?.display,
        offsetHeight: el?.offsetHeight
      };
    });

    const zapOk =
      hiddenPrePaint.hasZapStyle &&
      hiddenPrePaint.display === 'none' &&
      hiddenPrePaint.offsetHeight === 0;
    assert(zapOk, `Zap reload persistence failed: ${JSON.stringify(hiddenPrePaint)}`);
    cells.push({
      id: '04.zap-and-learn',
      label: 'Zap & Learn hides #annoying-promo-modal, syncs POST /v1/rules/zap, and hides pre-paint on reload',
      passed: zapOk,
      detail: `selector="${savedRule.selector}", reloadDisplay=${hiddenPrePaint.display}`
    });

    // 4. -AgentMode CDP endpoint responds on /json/version
    const cdpPort = await findFreePort();
    const cdpProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgier-agent-cdp-'));
    let cdpChild = null;
    try {
      cdpChild = spawn(
        EDGE_EXE,
        [
          '--headless=new',
          '--no-first-run',
          '--no-default-browser-check',
          `--user-data-dir=${cdpProfileDir}`,
          `--remote-debugging-port=${cdpPort}`,
          '--remote-debugging-address=127.0.0.1',
          'about:blank'
        ],
        { windowsHide: true, stdio: 'ignore' }
      );

      let cdpVersion = null;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
          if (r.ok) {
            cdpVersion = await r.json();
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      const agentModeOk = Boolean(cdpVersion?.Browser && cdpVersion?.webSocketDebuggerUrl);
      assert(agentModeOk, `AgentMode CDP /json/version did not respond cleanly: ${JSON.stringify(cdpVersion)}`);
      cells.push({
        id: '04.agent-mode-cdp',
        label: 'Edge -AgentMode (--remote-debugging-port & --remote-debugging-address=127.0.0.1) serves /json/version',
        passed: agentModeOk,
        detail: `Browser="${cdpVersion.Browser}", port=${cdpPort}`
      });
    } finally {
      if (cdpChild && !cdpChild.killed) {
        try { cdpChild.kill('SIGKILL'); } catch {}
        await new Promise((r) => setTimeout(r, 500));
      }
      fs.rmSync(cdpProfileDir, { recursive: true, force: true });
    }

    return {
      suite: '04-extension-ux',
      passed: cells.every((c) => c.passed),
      cells,
      metrics
    };
  } finally {
    if (browser) await browser.close();
    if (shield) await shield.stop();
    await fixtureServer.close();
  }
}
