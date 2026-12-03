import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BENCHMARKS_DIR = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(BENCHMARKS_DIR, '..');
export const EXT_DIR = path.join(REPO_ROOT, 'extension');
export const SHIELD_EXE = path.join(REPO_ROOT, 'shield', 'target', 'release', 'edgier-shield.exe');
export const REPORTS_DIR = path.join(BENCHMARKS_DIR, 'reports');
export const EDGE_EXE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
export const EXTENSION_ID = 'ednpmdiblmigkopkilpfnmmokcdpeiin';

export function ensureReportsDir() {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  return REPORTS_DIR;
}

export async function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(apiBase, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${apiBase}/health`);
      if (res.ok) {
        const json = await res.json();
        if (json?.ok) return json;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for edgier-shield /health at ${apiBase}`);
}

export async function startShield({ fixtureServer, extraEnv = {} } = {}) {
  if (!fs.existsSync(SHIELD_EXE)) {
    throw new Error(`Missing edgier-shield.exe at ${SHIELD_EXE}`);
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgier-shield-data-'));
  const proxyPort = await findFreePort();
  const apiPort = await findFreePort();
  const apiBase = `http://127.0.0.1:${apiPort}`;

  const env = {
    ...process.env,
    EDGIER_DATA_DIR: dataDir,
    EDGIER_PROXY_PORT: String(proxyPort),
    EDGIER_API_PORT: String(apiPort),
    EDGIER_TEST_CNAME_MAP: JSON.stringify({
      'metrics.test.local': 'tracker.evil.local'
    }),
    RUST_LOG: 'warn',
    ...extraEnv
  };

  if (fixtureServer) {
    env.EDGIER_TEST_UPSTREAM_CA = fixtureServer.caPemPath;
    env.EDGIER_RDAP_BASE_URL = fixtureServer.rdapBaseUrl;
    env.EDGIER_TEST_HOST_MAP = JSON.stringify(fixtureServer.hostMap);
  }

  let logs = '';
  const child = spawn(SHIELD_EXE, [], {
    cwd: path.dirname(SHIELD_EXE),
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout?.on('data', (d) => { logs += d.toString(); });
  child.stderr?.on('data', (d) => { logs += d.toString(); });

  try {
    await waitForHealth(apiBase, 10000);
  } catch (err) {
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw new Error(`${err.message}\nShield logs:\n${logs}`);
  }

  const token = fs.readFileSync(path.join(dataDir, 'auth.token'), 'utf8').trim();
  const caSpki = fs.readFileSync(path.join(dataDir, 'ca', 'edgier-ca.spki'), 'utf8').trim();

  async function apiFetch(route, options = {}) {
    const url = route.startsWith('http') ? route : `${apiBase}${route}`;
    const headers = { ...(options.headers || {}) };
    if (!options.skipAuth) {
      headers.Authorization = `Bearer ${token}`;
    }
    let body = options.body;
    if (body !== undefined && typeof body !== 'string') {
      body = JSON.stringify(body);
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    }
    const resp = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body
    });
    const text = await resp.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { ok: resp.ok, status: resp.status, data };
  }

  async function stop() {
    if (!child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {}
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 2500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  return {
    dataDir,
    proxyPort,
    apiPort,
    apiBase,
    token,
    caSpki,
    apiFetch,
    stop,
    getLogs: () => logs
  };
}

export async function launchStockEdge({ fixtureServer } = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgier-stock-edge-'));
  const spkiList = [fixtureServer.caSpkiB64, fixtureServer.serverSpkiB64].filter(Boolean).join(',');
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: EDGE_EXE,
    headless: false,
    viewport: { width: 1280, height: 800 },
    args: [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--host-resolver-rules=MAP *.test.local 127.0.0.1, MAP *.app.test.local 127.0.0.1, MAP *.phish.local 127.0.0.1, MAP *.evil.local 127.0.0.1, MAP app-test.local 127.0.0.1, MAP mail.google.com 127.0.0.1',
      `--ignore-certificate-errors-spki-list=${spkiList}`
    ]
  });

  return {
    context,
    userDataDir,
    async close() {
      try {
        await context.close();
      } finally {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      }
    }
  };
}

export async function getExtensionServiceWorker(context) {
  let sw = context.serviceWorkers().find((w) => w.url().includes(EXTENSION_ID));
  if (!sw) {
    sw = await context.waitForEvent('serviceworker', {
      timeout: 12000,
      predicate: (w) => w.url().includes(EXTENSION_ID)
    });
  }
  return sw;
}

export async function launchEdgierEdge({ shield, extraArgs = [], seedAuth = true } = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgier-edge-profile-'));
  const args = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--process-per-site',
    `--proxy-server=http://127.0.0.1:${shield.proxyPort}`,
    '--proxy-bypass-list=<-loopback>;127.0.0.1;localhost',
    `--ignore-certificate-errors-spki-list=${shield.caSpki}`,
    `--disable-extensions-except=${EXT_DIR}`,
    `--load-extension=${EXT_DIR}`,
    ...extraArgs
  ];

  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: EDGE_EXE,
    headless: false,
    viewport: { width: 1280, height: 800 },
    args
  });

  const sw = await getExtensionServiceWorker(context);

  if (seedAuth) {
    await sw.evaluate(
      async ({ apiBase, token }) => {
        await chrome.storage.local.set({ edgier_api_base: apiBase });
        await chrome.storage.session.set({ auth_token: token });
      },
      { apiBase: shield.apiBase, token: shield.token }
    );
    await new Promise((r) => setTimeout(r, 250));
    await sw.evaluate(
      async ({ apiBase, token }) => {
        await chrome.storage.local.set({ edgier_api_base: apiBase });
        await chrome.storage.session.set({ auth_token: token });
      },
      { apiBase: shield.apiBase, token: shield.token }
    );
  }

  return {
    context,
    sw,
    userDataDir,
    async close() {
      try {
        await context.close();
      } finally {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      }
    }
  };
}

export async function navigateWithMetrics(page, url) {
  let requestCount = 0;
  let responseBytes = 0;

  const onReq = () => { requestCount += 1; };
  const onResp = async (resp) => {
    try {
      const headers = resp.headers();
      const cl = Number(headers['content-length']);
      if (Number.isFinite(cl) && cl > 0) {
        responseBytes += cl;
      } else {
        const buf = await resp.body().catch(() => null);
        if (buf) responseBytes += buf.length;
      }
    } catch {
      // ignore aborted/blocked responses
    }
  };

  page.on('request', onReq);
  page.on('response', onResp);

  const t0 = performance.now();
  await page.goto(url, { waitUntil: 'load', timeout: 15000 });
  const wallLoadMs = Math.round(performance.now() - t0);

  await page.waitForTimeout(200);
  page.off('request', onReq);
  page.off('response', onResp);

  const navTiming = await page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    const heapBytes = performance.memory ? performance.memory.usedJSHeapSize : null;
    return {
      domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
      loadEventMs: nav ? Math.round(nav.loadEventEnd) : null,
      jsHeapBytes: heapBytes
    };
  });

  return {
    requestCount,
    responseBytes,
    wallLoadMs,
    ...navTiming
  };
}

export function assert(cond, message) {
  if (!cond) {
    throw new Error(`Assertion failed: ${message}`);
  }
}
