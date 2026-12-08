import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const { chromium } = require('./node_modules/playwright-core');

function resolveEdgeExe() {
  for (const base of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
    if (!base) continue;
    const cand = path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (fs.existsSync(cand)) return cand;
  }
  throw new Error('msedge.exe not found');
}

function createMeetFixtureServer() {
  const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Meet & Camera Rigor Harness</title>
  <style>
    body { margin: 0; background: #202124; color: #e8eaed; font-family: system-ui, sans-serif; }
    #grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding: 8px; width: 1280px; }
    .tile { position: relative; background: #3c4043; border-radius: 8px; overflow: hidden; border: 2px solid transparent; }
    .tile.speaking { border-color: #8ab4f8; }
    video { width: 100%; height: 280px; object-fit: cover; display: block; background: #000; }
    #captions { padding: 8px 16px; font-size: 14px; min-height: 24px; color: #bdc1c6; }
  </style>
</head>
<body>
  <div id="grid">
    <div class="tile" id="t0"><video id="v0" autoplay muted playsinline></video></div>
    <div class="tile" id="t1"><video id="v1" autoplay muted playsinline></video></div>
    <div class="tile" id="t2"><video id="v2" autoplay muted playsinline></video></div>
    <div class="tile" id="t3"><video id="v3" autoplay muted playsinline></video></div>
  </div>
  <div id="captions"></div>
  <canvas id="blurCanvas" width="320" height="180" style="display:none"></canvas>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/meet.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (u.pathname === '/blank.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body style="background:#111;color:#ccc">Tab</body></html>');
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  return server;
}

async function measureRealCamera(page, meetUrl, { width, height, durationMs = 4000 }) {
  await page.goto(meetUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
  return page.evaluate(async ({ w, h, dur }) => {
    const v = document.getElementById('v0');
    const tEnum0 = performance.now();
    const devices = await navigator.mediaDevices.enumerateDevices();
    const enumerateDevicesMs = Math.round(performance.now() - tEnum0);
    const videoInputs = devices.filter((d) => d.kind === 'videoinput');
    const preferred = videoInputs.find((d) => /streaming\s*webcam|fake/i.test(d.label)) || videoInputs[0];
    if (!preferred) {
      return { ok: false, error: 'no_video_input', enumerateDevicesMs, deviceCount: videoInputs.length };
    }

    async function acquireOnce(timeoutMs = 10000) {
      const t0 = performance.now();
      const constraints = {
        audio: false,
        video: {
          width: { ideal: w },
          height: { ideal: h },
          frameRate: { ideal: 30 }
        }
      };
      let stream;
      try {
        stream = await Promise.race([
          navigator.mediaDevices.getUserMedia(constraints),
          new Promise((_, rej) => setTimeout(() => rej(new Error('getUserMedia_timeout_10s')), timeoutMs))
        ]);
      } catch (err) {
        return { ok: false, error: String(err?.name || '') + ': ' + String(err?.message || err), elapsedMs: Math.round(performance.now() - t0) };
      }
      const getUserMediaMs = Math.round(performance.now() - t0);
      v.srcObject = stream;
      const track = stream.getVideoTracks()[0];
      const settings = track.getSettings ? track.getSettings() : {};

      let ttffMs = null;
      const frameTimes = [];
      let active = true;
      const firstFramePromise = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 7000);
        const cb = (now) => {
          if (!active) return;
          if (ttffMs === null) {
            ttffMs = Math.round(performance.now() - t0);
            clearTimeout(timer);
            resolve(ttffMs);
          }
          frameTimes.push(now);
          v.requestVideoFrameCallback(cb);
        };
        v.requestVideoFrameCallback(cb);
      });
      try { await v.play(); } catch {}
      const gotFirst = await firstFramePromise;
      if (gotFirst === null) {
        active = false;
        stream.getTracks().forEach((t) => t.stop());
        v.srcObject = null;
        return { ok: false, error: 'first_frame_timeout_7s', getUserMediaMs, actualW: settings.width || 0, actualH: settings.height || 0 };
      }
      return { ok: true, stream, getUserMediaMs, ttffMs, frameTimes, settings, stopSampling: () => { active = false; } };
    }

    const r1 = await acquireOnce(10000);
    if (!r1.ok) {
      return { ...r1, enumerateDevicesMs, deviceLabel: preferred.label || 'unknown' };
    }

    const q0 = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };
    await new Promise((r) => setTimeout(r, dur));
    r1.stopSampling();
    const q1 = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };

    const gaps = [];
    for (let i = 1; i < r1.frameTimes.length; i++) {
      gaps.push(r1.frameTimes[i] - r1.frameTimes[i - 1]);
    }
    gaps.sort((a, b) => a - b);
    const spanSec = r1.frameTimes.length >= 2 ? (r1.frameTimes[r1.frameTimes.length - 1] - r1.frameTimes[0]) / 1000 : 1;
    const fps = r1.frameTimes.length >= 2 ? Number(((r1.frameTimes.length - 1) / Math.max(0.5, spanSec)).toFixed(1)) : 0;
    const p95GapMs = gaps.length ? Number(gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * 0.95))].toFixed(1)) : 0;
    const maxGapMs = gaps.length ? Number(gaps[gaps.length - 1].toFixed(1)) : 0;

    // Stop camera & immediately re-acquire (simulating Meet camera off -> on toggle)
    r1.stream.getTracks().forEach((t) => t.stop());
    v.srcObject = null;
    await new Promise((r) => setTimeout(r, 150));

    const r2 = await acquireOnce(10000);
    const reacquireMs = r2.ok ? r2.ttffMs : -1;
    if (r2.ok) {
      r2.stopSampling();
      r2.stream.getTracks().forEach((t) => t.stop());
      v.srcObject = null;
    }

    return {
      ok: true,
      deviceLabel: preferred.label || 'unknown',
      enumerateDevicesMs,
      getUserMediaMs: r1.getUserMediaMs,
      ttffMs: r1.ttffMs,
      reacquireMs,
      actualRes: `${r1.settings.width || 0}x${r1.settings.height || 0}`,
      fps,
      p95GapMs,
      maxGapMs,
      totalFrames: q1.totalVideoFrames - q0.totalVideoFrames,
      droppedFrames: q1.droppedVideoFrames - q0.droppedVideoFrames
    };
  }, { w: width, h: height, dur: durationMs });
}

async function measureWebRtc4TileCall(page, meetUrl, durationMs = 6000) {
  await page.goto(meetUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
  return page.evaluate(async (dur) => {
    const longTasks = [];
    let po = null;
    try {
      po = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.duration >= 50) longTasks.push(e.duration);
        }
      });
      po.observe({ type: 'longtask', buffered: false });
    } catch {}

    // Create 4 synthetic animated 720p30 participant streams (deterministic across stacks)
    const canvases = [];
    const streams = [];
    for (let i = 0; i < 4; i++) {
      const c = document.createElement('canvas');
      c.width = i === 0 ? 1280 : 640;
      c.height = i === 0 ? 720 : 360;
      const ctx2d = c.getContext('2d');
      canvases.push({ c, ctx2d, phase: i * 1.3 });
      streams.push(c.captureStream(30));
    }

    let animRunning = true;
    const blurCanvas = document.getElementById('blurCanvas');
    const blurCtx = blurCanvas.getContext('2d');
    function tickCanvas(now) {
      if (!animRunning) return;
      const t = now * 0.002;
      for (let i = 0; i < canvases.length; i++) {
        const { c, ctx2d, phase } = canvases[i];
        ctx2d.fillStyle = `hsl(${(t * 40 + i * 90) % 360}, 45%, 24%)`;
        ctx2d.fillRect(0, 0, c.width, c.height);
        ctx2d.fillStyle = '#fff';
        ctx2d.beginPath();
        ctx2d.arc(
          c.width * 0.5 + Math.cos(t + phase) * c.width * 0.25,
          c.height * 0.5 + Math.sin(t * 1.3 + phase) * c.height * 0.22,
          c.height * 0.14,
          0,
          Math.PI * 2
        );
        ctx2d.fill();
        ctx2d.font = '24px monospace';
        ctx2d.fillText(`Tile ${i} t=${now.toFixed(0)}`, 16, 36);
      }
      // Lightweight background-blur proxy workload
      blurCtx.filter = 'blur(4px)';
      blurCtx.drawImage(canvases[0].c, 0, 0, 320, 180);
      requestAnimationFrame(tickCanvas);
    }
    requestAnimationFrame(tickCanvas);

    // Connect 4 loopback RTCPeerConnection pairs
    const tCall0 = performance.now();
    const pairs = [];
    const videos = [0, 1, 2, 3].map((i) => document.getElementById(`v${i}`));
    const firstFrames = [null, null, null, null];
    const frameTimes = [[], [], [], []];
    let sampling = true;

    for (let i = 0; i < 4; i++) {
      const pc1 = new RTCPeerConnection();
      const pc2 = new RTCPeerConnection();
      pc1.onicecandidate = (e) => { if (e.candidate) pc2.addIceCandidate(e.candidate).catch(() => {}); };
      pc2.onicecandidate = (e) => { if (e.candidate) pc1.addIceCandidate(e.candidate).catch(() => {}); };
      pc2.ontrack = (e) => {
        videos[i].srcObject = e.streams[0];
        videos[i].play().catch(() => {});
        const cb = (now) => {
          if (!sampling) return;
          if (firstFrames[i] === null) firstFrames[i] = Math.round(performance.now() - tCall0);
          frameTimes[i].push(now);
          videos[i].requestVideoFrameCallback(cb);
        };
        videos[i].requestVideoFrameCallback(cb);
      };
      for (const track of streams[i].getTracks()) {
        pc1.addTrack(track, streams[i]);
      }
      const offer = await pc1.createOffer();
      await pc1.setLocalDescription(offer);
      await pc2.setRemoteDescription(offer);
      const answer = await pc2.createAnswer();
      await pc2.setLocalDescription(answer);
      await pc1.setRemoteDescription(answer);
      pairs.push({ pc1, pc2 });
    }

    const iceConnectMs = Math.round(performance.now() - tCall0);

    // Simulate Google Meet live UI DOM churn (active speaker border + live captions every 80ms)
    const captionsEl = document.getElementById('captions');
    const tiles = [0, 1, 2, 3].map((i) => document.getElementById(`t${i}`));
    let tick = 0;
    const churnTimer = setInterval(() => {
      tick++;
      tiles.forEach((el, idx) => el.classList.toggle('speaking', idx === (tick % 4)));
      captionsEl.textContent = `Speaker ${(tick % 4) + 1}: Live caption update #${tick} during WebRTC call`;
    }, 80);

    await new Promise((r) => setTimeout(r, dur));
    sampling = false;
    animRunning = false;
    clearInterval(churnTimer);
    if (po) po.disconnect();

    let totalEncTime = 0, totalEncFrames = 0, totalDecTime = 0, totalDecFrames = 0, totalDropped = 0;
    for (const { pc1, pc2 } of pairs) {
      const s1 = await pc1.getStats();
      s1.forEach((st) => {
        if (st.type === 'outbound-rtp' && st.kind === 'video') {
          totalEncTime += Number(st.totalEncodeTime || 0);
          totalEncFrames += Number(st.framesEncoded || 0);
        }
      });
      const s2 = await pc2.getStats();
      s2.forEach((st) => {
        if (st.type === 'inbound-rtp' && st.kind === 'video') {
          totalDecTime += Number(st.totalDecodeTime || 0);
          totalDecFrames += Number(st.framesDecoded || 0);
          totalDropped += Number(st.framesDropped || 0);
        }
      });
      pc1.close();
      pc2.close();
    }
    streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));

    const tileFps = frameTimes.map((arr) => {
      if (arr.length < 2) return 0;
      const span = (arr[arr.length - 1] - arr[0]) / 1000;
      return (arr.length - 1) / Math.max(0.5, span);
    });
    const allGaps = [];
    for (const arr of frameTimes) {
      for (let i = 1; i < arr.length; i++) allGaps.push(arr[i] - arr[i - 1]);
    }
    allGaps.sort((a, b) => a - b);

    return {
      iceConnectMs,
      allTilesTtffMs: Math.max(...firstFrames.map((x) => x ?? -1)),
      avgTileFps: Number((tileFps.reduce((a, b) => a + b, 0) / tileFps.length).toFixed(1)),
      p95GapMs: allGaps.length ? Number(allGaps[Math.min(allGaps.length - 1, Math.floor(allGaps.length * 0.95))].toFixed(1)) : 0,
      framesDropped: totalDropped,
      avgEncodeMs: totalEncFrames ? Number(((totalEncTime / totalEncFrames) * 1000).toFixed(2)) : 0,
      avgDecodeMs: totalDecFrames ? Number(((totalDecTime / totalDecFrames) * 1000).toFixed(2)) : 0,
      longTasksCount: longTasks.length,
      longTasksTotalMs: Math.round(longTasks.reduce((a, b) => a + b, 0)),
      jsHeapMB: performance.memory ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(1)) : 0
    };
  }, durationMs);
}

async function measureLiveMeetLanding(ctx, runs = 2) {
  const results = [];
  for (let r = 0; r < runs; r++) {
    const page = await ctx.newPage();
    let reqCount = 0;
    let failedCount = 0;
    let transferBytes = 0;
    page.on('request', () => { reqCount++; });
    page.on('requestfailed', () => { failedCount++; });
    page.on('response', async (resp) => {
      try {
        const cl = Number(resp.headers()['content-length'] || 0);
        if (cl > 0) transferBytes += cl;
      } catch {}
    });

    await page.addInitScript(() => {
      window.__lt = [];
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (e.duration >= 50) window.__lt.push(e.duration);
          }
        }).observe({ type: 'longtask', buffered: true });
      } catch {}
    });

    const t0 = Date.now();
    await page.goto('https://meet.google.com/', { waitUntil: 'load', timeout: 25000 });
    const wallLoadMs = Date.now() - t0;
    await page.waitForTimeout(500);

    const nav = await page.evaluate(() => {
      const n = performance.getEntriesByType('navigation')[0];
      const fcp = performance.getEntriesByName('first-contentful-paint')[0];
      const lt = window.__lt || [];
      return {
        ttfbMs: n ? Math.round(n.responseStart - n.requestStart) : -1,
        dclMs: n ? Math.round(n.domContentLoadedEventEnd) : -1,
        loadMs: n ? Math.round(n.loadEventEnd) : -1,
        fcpMs: fcp ? Math.round(fcp.startTime) : -1,
        longTasksCount: lt.length,
        longTasksTotalMs: Math.round(lt.reduce((a, b) => a + b, 0)),
        jsHeapMB: performance.memory ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(1)) : 0
      };
    });

    results.push({
      run: r === 0 ? 'cold' : 'warm',
      wallLoadMs,
      ...nav,
      reqCount,
      failedCount,
      transferKB: Math.round(transferBytes / 1024)
    });
    await page.close().catch(() => {});
  }
  return results;
}

async function runStack(stackName, edgeArgs, loadExt, baseUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgia-meet-rigor-${stackName}-`));
  const ctx = await chromium.launchPersistentContext(dir, {
    executablePath: resolveEdgeExe(),
    headless: false,
    viewport: { width: 1366, height: 820 },
    ignoreDefaultArgs: loadExt ? ['--disable-extensions'] : [],
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      ...edgeArgs
    ]
  });

  const out = {};
  const safeRun = async (key, fn) => {
    try {
      out[key] = await fn();
    } catch (e) {
      out[key] = { error: String(e?.message || e).slice(0, 200) };
    }
    console.log(`[${stackName}] ${key} => ${JSON.stringify(out[key])}`);
  };

  try {
    if (loadExt) await new Promise((r) => setTimeout(r, 1500));
    const page = await ctx.newPage();
    const meetFixtureHtml = await (await fetch(`${baseUrl}/meet.html`)).text();
    const meetOriginUrl = 'https://meet.google.com/rigor-test';
    await page.route(meetOriginUrl, (route) => route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: meetFixtureHtml
    }));

    // Warmup
    await page.goto(`${baseUrl}/blank.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForTimeout(400);

    await safeRun('M1_cam_720p30_meet_origin', () => measureRealCamera(page, meetOriginUrl, { width: 1280, height: 720, durationMs: 3500 }));
    await safeRun('M2_cam_1080p30_meet_origin', () => measureRealCamera(page, meetOriginUrl, { width: 1920, height: 1080, durationMs: 3500 }));
    await safeRun('M3_webrtc_4tile_meet_origin', () => measureWebRtc4TileCall(page, meetOriginUrl, 6000));
    await page.close().catch(() => {});
    await safeRun('M4_live_meet_landing', () => measureLiveMeetLanding(ctx, 3));
  } finally {
    await ctx.close().catch(() => {});
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  return out;
}

async function main() {
  const server = createMeetFixtureServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const extDirs = [
    path.join(REPO_ROOT, 'extension'),
    path.join(REPO_ROOT, 'extension-dark-toggle'),
    path.join(REPO_ROOT, 'extension-close-tab')
  ].join(',');

  // Read current launcher flags dynamically from edgier-launch.ps1 so the benchmark tests the real repo state
  const launcherSrc = fs.readFileSync(path.join(REPO_ROOT, 'launcher', 'edgier-launch.ps1'), 'utf8');
  const enMatch = launcherSrc.match(/\$features\s*=\s*@\(([^)]+)\)/);
  const disMatch = launcherSrc.match(/\$disableFeatures\s*=\s*@\(([^)]+)\)/);
  const parsePsArray = (m) => m ? m[1].match(/'([^']+)'/g)?.map((s) => s.slice(1, -1)) || [] : [];
  const enableFeatures = parsePsArray(enMatch);
  const disableFeatures = parsePsArray(disMatch);

  const edgierArgs = [
    `--load-extension=${extDirs}`,
    `--enable-features=${enableFeatures.join(',')}`,
    `--disable-features=${disableFeatures.join(',')}`
  ];

  console.log('=== MEET & CAMERA RIGOR BENCHMARK (ISOLATED EPHEMERAL PROFILES) ===');
  console.log('Edgier enable-features :', enableFeatures.join(','));
  console.log('Edgier disable-features:', disableFeatures.join(','));

  const stock = await runStack('stock-edge', [], false, baseUrl);
  const edgier = await runStack('edgier', edgierArgs, true, baseUrl);

  server.close();

  const reportDir = path.join(REPO_ROOT, 'benchmarks', 'reports');
  fs.mkdirSync(reportDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportPath = path.join(reportDir, `meet-camera-rigor-${stamp}.json`);
  fs.writeFileSync(reportPath, JSON.stringify({ timestamp: new Date().toISOString(), enableFeatures, disableFeatures, stock, edgier }, null, 2));
  console.log(`\nSaved report: ${reportPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
