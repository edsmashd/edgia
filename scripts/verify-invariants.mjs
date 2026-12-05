#!/usr/bin/env node
/**
 * Permanent Make-No-Mistakes invariant & performance-preservation verifier for Edgia.
 * Runs in <1s with zero network calls; exits 0 only when 100% of checks pass.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');

const results = [];

function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail: detail || 'ok' });
  } catch (err) {
    results.push({ name, ok: false, detail: err?.message || String(err) });
  }
}

async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || 'ok' });
  } catch (err) {
    results.push({ name, ok: false, detail: err?.message || String(err) });
  }
}

function walkFiles(dir, exts, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((e) => entry.name.toLowerCase().endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

// 1. Root CI workflow present and wired to Rust + Extension + Invariants
check('ci_workflow_present', () => {
  const ciPath = path.join(REPO, '.github', 'workflows', 'ci.yml');
  if (!fs.existsSync(ciPath)) throw new Error('Missing .github/workflows/ci.yml');
  const txt = fs.readFileSync(ciPath, 'utf8');
  for (const req of ['cargo test', 'unit.test.mjs', 'verify-invariants.mjs']) {
    if (!txt.includes(req)) throw new Error(`CI workflow missing required check: ${req}`);
  }
  return 'ci.yml runs cargo test + unit.test.mjs + verify-invariants.mjs';
});

// 2. Launcher Service Worker cache version-stamp guard (prevents stale SW bytecode across restarts)
check('launcher_sw_cache_guard', () => {
  const launchPs = fs.readFileSync(path.join(REPO, 'launcher', 'edgier-launch.ps1'), 'utf8');
  if (!launchPs.includes('Service Worker') || !launchPs.includes('sw-version.stamp')) {
    throw new Error('launcher/edgier-launch.ps1 missing Service Worker version-stamp cache invalidation guard');
  }
  return 'edgier-launch.ps1 tracks manifest version in sw-version.stamp and purges stale SW cache on bump';
});

// 3. Zero non-test .unwrap() calls in proxy.rs hot paths
check('proxy_no_non_test_unwrap', () => {
  const lines = fs.readFileSync(path.join(REPO, 'shield', 'crates', 'edgier_core', 'src', 'proxy.rs'), 'utf8').split(/\r?\n/);
  let inTest = false;
  const bad = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*#\[cfg\(test\)\]/.test(lines[i])) inTest = true;
    if (!inTest && lines[i].includes('.unwrap()')) {
      bad.push(`proxy.rs:${i + 1}`);
    }
  }
  if (bad.length > 0) {
    throw new Error(`Found ${bad.length} non-test .unwrap() calls in proxy.rs (${bad.slice(0, 5).join(', ')})`);
  }
  return '0 non-test .unwrap() calls in proxy.rs';
});

// 4. Service worker guarded listeners + clean Node boot
await checkAsync('sw_guarded_listeners_and_boot', async () => {
  const swPath = path.join(REPO, 'extension', 'background', 'service-worker.js');
  const swText = fs.readFileSync(swPath, 'utf8');
  if (/chrome\.windows\.onFocusChanged\.addListener/.test(swText)) {
    throw new Error('Unguarded chrome.windows.onFocusChanged.addListener in service-worker.js');
  }
  const evt = () => ({ addListener() {} });
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      id: 'ednpmdiblmigkopkilpfnmmokcdpeiin',
      onInstalled: evt(),
      onStartup: evt(),
      onMessage: evt(),
      onMessageExternal: evt(),
      connectNative: () => ({ onMessage: evt(), onDisconnect: evt(), postMessage() {} })
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: evt()
    },
    tabs: {
      onCreated: evt(),
      onUpdated: evt(),
      onMoved: evt(),
      onRemoved: evt(),
      onActivated: evt(),
      query: async () => [],
      get: async () => null
    },
    windows: {
      onCreated: evt(),
      onRemoved: evt(),
      getAll: async () => []
    },
    webNavigation: {
      onCreatedNavigationTarget: evt(),
      onBeforeNavigate: evt(),
      onCommitted: evt()
    },
    cookies: {
      onChanged: evt(),
      getAllCookieStores: async () => []
    },
    commands: { onCommand: evt() },
    idle: { onStateChanged: evt() },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    declarativeNetRequest: { updateDynamicRules: async () => {} }
  };
  try {
    await import(`${pathToFileURL(swPath).href}?t=${Date.now()}`);
  } finally {
    globalThis.chrome = prevChrome;
  }
  return 'service-worker.js boots cleanly with minimal chrome mock';
});

// 5. Pure ASCII in all .ps1 and .cmd files
check('pure_ascii_scripts', () => {
  const files = walkFiles(REPO, ['.ps1', '.cmd']);
  const bad = [];
  for (const f of files) {
    const buf = fs.readFileSync(f);
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] > 127) {
        bad.push(path.relative(REPO, f));
        break;
      }
    }
  }
  if (bad.length > 0) throw new Error(`Non-ASCII bytes in: ${bad.join(', ')}`);
  return `${files.length} .ps1/.cmd files verified pure ASCII`;
});

// 6. Strict CRLF in all .reg files
check('crlf_reg_files', () => {
  const files = walkFiles(REPO, ['.reg']);
  const bad = [];
  for (const f of files) {
    const txt = fs.readFileSync(f, 'utf8');
    if (/(^|[^\r])\n/.test(txt)) bad.push(path.relative(REPO, f));
  }
  if (bad.length > 0) throw new Error(`Bare LF in .reg files: ${bad.join(', ')}`);
  return `${files.length} .reg files verified CRLF`;
});

// 7. Zero personal paths in tracked repo files
check('privacy_hygiene', () => {
  const res = spawnSync(
    'git',
    ['grep', '-I', '-i', '-P', '[A-Za-z]:\\\\Users\\\\(?!demo)|/Users/(?!demo)|/home/', '--', ':!*.png', ':!*.ico', ':!*.zip', ':!scripts/verify-invariants.mjs'],
    { cwd: REPO, encoding: 'utf8' }
  );
  const out = (res.stdout || '').trim();
  if (out) throw new Error(`Personal path leak detected:\n${out.split('\n').slice(0, 5).join('\n')}`);
  return '0 personal path leaks in tracked files';
});

// 8. Pass 4 Performance-Preservation Lock (zero perf regression invariants)
check('perf_pass4_lock', () => {
  const dnrPath = path.join(REPO, 'extension', 'background', 'dnr-adblock-rules.json');
  const rules = JSON.parse(fs.readFileSync(dnrPath, 'utf8'));
  if (!Array.isArray(rules) || rules.length < 3000) {
    throw new Error(`DNR ruleset regressed below 3000 rules (${rules?.length || 0})`);
  }
  const validTypes = new Set([
    'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
    'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other'
  ]);
  for (const r of rules) {
    for (const rt of r.condition?.resourceTypes || []) {
      if (!validTypes.has(rt)) throw new Error(`Invalid/main_frame DNR resourceType: ${rt}`);
    }
  }
  const proxyRs = fs.readFileSync(path.join(REPO, 'shield', 'crates', 'edgier_core', 'src', 'proxy.rs'), 'utf8');
  if (!proxyRs.includes('is_clean_static_cdn_host')) {
    throw new Error('proxy.rs missing Pass 3/4 static CDN direct TCP tunnel fast-path');
  }
  const darkJs = fs.readFileSync(path.join(REPO, 'extension', 'content', 'dark-exclude.js'), 'utf8');
  if (!darkJs.includes("document.readyState !== 'complete'") || !darkJs.includes('scheduleInlineStylesRebuild')) {
    throw new Error('dark-exclude.js missing Pass 4 deferred contrast rescue / idle inline-style rebuild');
  }
  return `DNR=${rules.length} rules + CDN tunnel + deferred dark-mode rescue locked`;
});

// 9. Dark Mode WCAG 2.1 AA (ISO/IEC 40500) Permanent Enforcement
await checkAsync('dark_mode_wcag_aa_enforcement', async () => {
  const darkJs = fs.readFileSync(path.join(REPO, 'extension', 'content', 'dark-exclude.js'), 'utf8');
  if (/Math\.min\([^,]+,\s*250\)/.test(darkJs)) {
    throw new Error('dark-exclude.js regressed to 250-element cap that abandons main page contrast rescue');
  }
  if (!darkJs.includes('createTreeWalker') || !darkJs.includes('evaluateElementContrast')) {
    throw new Error('dark-exclude.js missing full-page TreeWalker + container-first WCAG contrast rescue');
  }
  const engineMod = await import(pathToFileURL(path.join(REPO, 'extension', 'content', 'dark-color-engine.js')).href);
  const eng = engineMod.default || globalThis.__edgierDarkColor;
  for (const tok of ['--color-base', '--color-emphasized', '--color-subtle', '--bs-body-color', '--md-sys-color-on-surface', '--card-foreground']) {
    if (eng.inferCustomPropRole(tok) !== 'foreground') {
      throw new Error(`Design-system foreground token ${tok} not classified as foreground`);
    }
  }
  const darkSurface = eng.parseCssColor(eng.transformSurfaceColor('#ffffff'));
  for (const hex of ['#202122', '#000000', '#54595d', '#3366cc']) {
    const fg = eng.parseCssColor(eng.transformForegroundColor(hex));
    const cr = eng.contrastRatio(fg, darkSurface);
    if (cr < 4.5) {
      throw new Error(`Foreground ${hex} failed WCAG 2.1 AA contrast (${cr.toFixed(2)}:1 < 4.5:1)`);
    }
  }
  return 'WCAG 2.1 AA contrast >= 4.5:1 + design-system tokens + full-page chunked rescue verified';
});

const passed = results.filter((r) => r.ok).length;
const total = results.length;
const rate = +(passed / total).toFixed(4);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}: ${r.detail}`);
}
console.log(`INVARIANT_SUMMARY ${passed}/${total} (${rate})`);
process.exit(passed === total ? 0 : 1);
