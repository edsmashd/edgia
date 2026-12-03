import path from 'node:path';
import { startFixtureServer } from '../fixture-server.mjs';
import {
  assert,
  ensureReportsDir,
  EXTENSION_ID,
  launchEdgierEdge,
  startShield
} from '../lib/harness.mjs';

export async function runSuite05() {
  const reportsDir = ensureReportsDir();
  const fixtureServer = await startFixtureServer();
  let shield = null;
  let browser = null;

  const cells = [];

  try {
    shield = await startShield({ fixtureServer });

    // 1. Initialize & populate Vault via Control API
    const legOrigin = `https://app.test.local:${fixtureServer.httpsPort}`;
    const phishOrigin = `https://app.test.local.phish.local:${fixtureServer.httpsPort}`;

    const initRes = await shield.apiFetch('/v1/vault/init', {
      method: 'POST',
      body: { master_password: 'EdgierMasterPassword!99' }
    });
    assert(initRes.ok && initRes.data?.locked === false, `Vault init failed: ${JSON.stringify(initRes)}`);

    const addRes = await shield.apiFetch('/v1/vault/entry', {
      method: 'POST',
      body: {
        origin: legOrigin,
        username: 'alice@test.local',
        password: 'S3cr3tVaultPass!'
      }
    });
    assert(addRes.ok && addRes.data?.entry?.username === 'alice@test.local', `Vault entry failed: ${JSON.stringify(addRes)}`);

    browser = await launchEdgierEdge({ shield });
    const normalPage = await browser.context.newPage();

    // 2. Exact origin autofill on https://app.test.local:<port>/login-and-phish.html
    await normalPage.goto(`${legOrigin}/login-and-phish.html`, { waitUntil: 'load', timeout: 15000 });
    const pill = normalPage.locator('[data-edgier-vault-ui="1"]');
    await pill.waitFor({ state: 'visible', timeout: 8000 });

    const pillBox = await pill.boundingBox();
    assert(pillBox && pillBox.width > 20 && pillBox.height > 10, 'Vault autofill pill missing bounding box');
    // Click near the left-center where the single pill button sits
    await normalPage.mouse.click(pillBox.x + 60, pillBox.y + pillBox.height / 2);

    await normalPage.waitForFunction(() => {
      const u = document.getElementById('username')?.value;
      const p = document.getElementById('password')?.value;
      return u === 'alice@test.local' && p === 'S3cr3tVaultPass!';
    }, null, { timeout: 6000 });

    const filledCreds = await normalPage.evaluate(() => ({
      username: document.getElementById('username')?.value,
      password: document.getElementById('password')?.value
    }));
    const autofillOk =
      filledCreds.username === 'alice@test.local' &&
      filledCreds.password === 'S3cr3tVaultPass!';

    assert(autofillOk, `Vault autofill failed: ${JSON.stringify(filledCreds)}`);
    cells.push({
      id: '05.vault-exact-autofill',
      label: 'Vault autofill pill appears & fills exact credentials on legitimate origin',
      passed: autofillOk,
      detail: `origin=${legOrigin}, username=${filledCreds.username}`
    });

    // 3. Lookalike / subdomain phishing origin:
    //    - evil.app.test.local triggers vault.rs subdomain mismatch (has_subdomain_warning: true)
    //    - app.test.local.phish.local also tested for 0-credential isolation
    const subPhishOrigin = `https://evil.app.test.local:${fixtureServer.httpsPort}`;
    const phishApiQuery = await shield.apiFetch('/v1/vault/query', {
      method: 'POST',
      body: { origin: subPhishOrigin, include_secret: true }
    });
    assert(
      phishApiQuery.ok &&
        phishApiQuery.data?.has_subdomain_warning === true &&
        (phishApiQuery.data?.exact_matches || []).length === 0,
      `Expected has_subdomain_warning=true and 0 matches from API, got ${JSON.stringify(phishApiQuery)}`
    );

    await normalPage.goto(`${subPhishOrigin}/login-and-phish.html`, { waitUntil: 'load', timeout: 15000 });
    const warnBadge = normalPage.locator('[data-edgier-vault-ui="1"]');
    await warnBadge.waitFor({ state: 'visible', timeout: 8000 });
    const warnBox = await warnBadge.boundingBox();
    assert(warnBox && warnBox.width > 50 && warnBox.height > 15, 'Phishing warning badge missing bounding box');

    await normalPage.screenshot({ path: path.join(reportsDir, 'phish-warning.png'), fullPage: true });

    // Even clicking the badge must fill 0 credentials
    await normalPage.mouse.click(warnBox.x + 40, warnBox.y + warnBox.height / 2);
    await normalPage.waitForTimeout(250);

    const subPhishCreds = await normalPage.evaluate(() => ({
      username: document.getElementById('username')?.value || '',
      password: document.getElementById('password')?.value || ''
    }));

    // Also verify prefix-lookalike app.test.local.phish.local fills 0 credentials
    await normalPage.goto(`${phishOrigin}/login-and-phish.html`, { waitUntil: 'load', timeout: 15000 });
    await normalPage.waitForTimeout(300);
    const prefixPhishCreds = await normalPage.evaluate(() => ({
      username: document.getElementById('username')?.value || '',
      password: document.getElementById('password')?.value || ''
    }));

    const phishGuardOk =
      phishApiQuery.data.has_subdomain_warning === true &&
      subPhishCreds.username === '' &&
      subPhishCreds.password === '' &&
      prefixPhishCreds.username === '' &&
      prefixPhishCreds.password === '';

    assert(phishGuardOk, `Phishing origin leaked credentials: ${JSON.stringify({ subPhishCreds, prefixPhishCreds })}`);
    cells.push({
      id: '05.phish-subdomain-warning',
      label: 'Subdomain/lookalike origin triggers has_subdomain_warning=true, red warning badge & 0 credentials filled',
      passed: phishGuardOk,
      detail: `subdomain=${subPhishOrigin} (has_subdomain_warning=true), prefixPhish=${phishOrigin} (filled=0/0)`
    });

    // 4. Private-Session PIN Lock Curtain (Marked-Private window vs Normal window)
    const pinSetRes = await shield.apiFetch('/v1/pin/set', {
      method: 'POST',
      body: { pin: '4242' }
    });
    assert(pinSetRes.ok && pinSetRes.data?.configured === true, `Failed to set PIN: ${JSON.stringify(pinSetRes)}`);

    // Keep normalPage on a safe page in Window 1
    const safeUrl = `${legOrigin}/zap-target.html`;
    await normalPage.goto(safeUrl, { waitUntil: 'load', timeout: 15000 });

    // Use options page to create Window 2 and mark it Private via Service Worker messages
    const extPage = await browser.context.newPage();
    await extPage.goto(`chrome-extension://${EXTENSION_ID}/options/options.html`, {
      waitUntil: 'load',
      timeout: 15000
    });

    const [privPage] = await Promise.all([
      browser.context.waitForEvent('page', { timeout: 10000 }),
      extPage.evaluate(async (targetUrl) => {
        const win = await chrome.windows.create({ url: targetUrl, focused: true });
        window.__CREATED_PRIV_WIN_ID = win.id;
      }, safeUrl)
    ]);
    await privPage.waitForLoadState('load', { timeout: 15000 });

    const markRes = await extPage.evaluate(async () => {
      return chrome.runtime.sendMessage({
        type: 'EDGIER_MARK_WINDOW_PRIVATE',
        windowId: window.__CREATED_PRIV_WIN_ID,
        marked: true
      });
    });
    assert(markRes?.ok && markRes?.isPrivate === true, `Failed to mark Window 2 private: ${JSON.stringify(markRes)}`);
    await privPage.waitForTimeout(150);

    // Trigger lock via Ctrl+Shift+L in Private Window 2
    await privPage.bringToFront();
    await privPage.keyboard.press('Control+Shift+L');
    await privPage.waitForSelector('[data-edgier-lock-curtain="1"]', { state: 'visible', timeout: 6000 });

    const lockedState = await privPage.evaluate(() => ({
      hasCurtain: Boolean(document.querySelector('[data-edgier-lock-curtain="1"]')),
      bodyInert: Boolean(document.body?.inert)
    }));
    await privPage.screenshot({ path: path.join(reportsDir, 'private-pin-curtain.png'), fullPage: true });

    // Also invoke EDGIER_LOCK_PRIVATE_NOW globally and prove Normal Window 1 stays 100% unlocked
    await extPage.evaluate(async () => {
      return chrome.runtime.sendMessage({ type: 'EDGIER_LOCK_PRIVATE_NOW' });
    });
    await normalPage.waitForTimeout(200);
    const normalWindowState = await normalPage.evaluate(() => ({
      hasCurtain: Boolean(document.querySelector('[data-edgier-lock-curtain="1"]')),
      bodyInert: Boolean(document.body?.inert)
    }));

    assert(
      lockedState.hasCurtain && lockedState.bodyInert,
      `Private window curtain did not activate: ${JSON.stringify(lockedState)}`
    );
    assert(
      !normalWindowState.hasCurtain && !normalWindowState.bodyInert,
      `Normal window was improperly locked: ${JSON.stringify(normalWindowState)}`
    );

    // Wrong PIN must keep curtain locked
    await privPage.bringToFront();
    await privPage.waitForTimeout(100);
    await privPage.keyboard.type('9999');
    await privPage.keyboard.press('Enter');
    await privPage.waitForTimeout(450);

    const stillLockedAfterWrong = await privPage.evaluate(() =>
      Boolean(document.querySelector('[data-edgier-lock-curtain="1"]'))
    );
    assert(stillLockedAfterWrong, 'Wrong PIN unlocked the private curtain!');

    // Valid PIN 4242 must unlock
    await privPage.keyboard.type('4242');
    await privPage.keyboard.press('Enter');
    await privPage.waitForFunction(() => {
      return (
        !document.querySelector('[data-edgier-lock-curtain="1"]') &&
        document.body?.inert === false
      );
    }, null, { timeout: 6000 });

    const pinLockOk =
      lockedState.hasCurtain &&
      lockedState.bodyInert &&
      !normalWindowState.hasCurtain &&
      !normalWindowState.bodyInert &&
      stillLockedAfterWrong;

    cells.push({
      id: '05.private-pin-curtain',
      label: 'Private PIN curtain locks Marked-Private window, rejects wrong PIN, unlocks with 4242, leaves normal window unlocked',
      passed: pinLockOk,
      detail: `curtainInert=${lockedState.bodyInert}, wrongPinRejected=${stillLockedAfterWrong}, normalUnlocked=${!normalWindowState.hasCurtain}`
    });

    await extPage.close();
    await privPage.close();

    return {
      suite: '05-vault-and-pin',
      passed: cells.every((c) => c.passed),
      cells,
      metrics: {}
    };
  } finally {
    if (browser) await browser.close();
    if (shield) await shield.stop();
    await fixtureServer.close();
  }
}
