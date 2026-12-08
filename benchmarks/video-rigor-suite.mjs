import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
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

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ensureMediaFixtures(fixtureDir) {
  fs.mkdirSync(fixtureDir, { recursive: true });
  const mp4Path = path.join(fixtureDir, 'rigor_1080p60.mp4');
  const hlsM3u8 = path.join(fixtureDir, 'rigor_hls.m3u8');
  const ptsM3u8 = path.join(fixtureDir, 'rigor_pts_offset.m3u8');

  if (!fs.existsSync(mp4Path)) {
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=60:duration=20',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-g', '60', '-keyint_min', '60', '-b:v', '4200k', '-maxrate', '4800k', '-bufsize', '8400k',
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart',
      mp4Path
    ], { stdio: 'pipe' });
  }

  if (!fs.existsSync(hlsM3u8)) {
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', mp4Path,
      '-c', 'copy',
      '-hls_time', '2',
      '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(fixtureDir, 'seg_%03d.ts'),
      hlsM3u8
    ], { stdio: 'pipe' });
  }

  if (!fs.existsSync(ptsM3u8)) {
    // Deliberate 0.04s initial PTS priming offset (reproduces frozen t=0 HAVE_METADATA HLS streams)
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', mp4Path,
      '-c', 'copy',
      '-output_ts_offset', '0.04',
      '-hls_time', '2',
      '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(fixtureDir, 'pts_seg_%03d.ts'),
      ptsM3u8
    ], { stdio: 'pipe' });
  }

  return { mp4Path, hlsM3u8, ptsM3u8 };
}

/**
 * Deterministic programmable Wi-Fi Jitter & Chaos Media Server.
 * Every stack gets the exact same seeded jitter waveform so comparisons are 100% scientific.
 *
 * Profiles:
 *   - clean:    0ms RTT, unlimited rate
 *   - jitter5x: 35ms base RTT, 5x-6x spikes (180-240ms) every 3rd req, 10% 650ms roam spike,
 *               220ms mid-body airtime stalls, 14 Mbps cap (3x 1080p60 bitrate)
 *   - chaos5x:  jitter5x + deterministic 1800ms hung-first-byte blackout on req #2 and #6
 */
function createJitterMediaServer(fixtureDir) {
  let profile = 'clean';
  let rng = mulberry32(42);
  let reqCounter = 0;

  const hlsJsCandidate = path.join(fixtureDir, 'hls.min.js');

  function resetProfile(nextProfile, seed = 20261208) {
    profile = nextProfile;
    rng = mulberry32(seed);
    reqCounter = 0;
  }

  async function writeThrottled(res, buf, curProfile, reqIdx) {
    if (curProfile === 'clean') {
      res.end(buf);
      return;
    }
    const bytesPerSec = 1_750_000; // ~14 Mbps realistic Wi-Fi single-stream ceiling
    const chunkSize = 64 * 1024;
    let offset = 0;
    let chunkNo = 0;
    while (offset < buf.length && !res.destroyed) {
      const slice = buf.subarray(offset, Math.min(offset + chunkSize, buf.length));
      offset += slice.length;
      chunkNo++;
      const ok = res.write(slice);
      if (!ok) {
        await new Promise((r) => res.once('drain', r));
      }
      // Pace chunks + inject realistic 5x Wi-Fi airtime pause bursts
      let waitMs = Math.round((slice.length / bytesPerSec) * 1000);
      if (chunkNo % 6 === 0) {
        waitMs += 140 + Math.round(rng() * 100); // 140-240ms Wi-Fi airtime contention burst
      }
      if (curProfile === 'chaos5x' && reqIdx % 4 === 2 && chunkNo === 4) {
        waitMs += 450; // mid-stream TCP retransmit pause
      }
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    if (!res.destroyed) res.end();
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const p = u.pathname;

    if (p === '/player.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html><body style="margin:0;background:#111;color:#eee">
        <video id="v" controls muted playsinline style="width:1280px;height:720px;background:#000"></video>
        <script src="/hls.min.js"></script>
      </body></html>`);
      return;
    }

    if (p === '/hls.min.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(fs.existsSync(hlsJsCandidate) ? fs.readFileSync(hlsJsCandidate) : '');
      return;
    }

    const cleanName = path.basename(p);
    const fullPath = path.join(fixtureDir, cleanName);
    if (!fullPath.startsWith(fixtureDir) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const curProfile = profile;
    const reqIdx = ++reqCounter;
    if (curProfile !== 'clean') {
      let ttfbMs = 35 + Math.round(rng() * 20); // 35-55ms base Wi-Fi RTT
      if (reqIdx % 3 === 0) {
        ttfbMs = 180 + Math.round(rng() * 65); // 5x-6x Wi-Fi jitter spike
      } else if (rng() < 0.12) {
        ttfbMs = 550 + Math.round(rng() * 150); // occasional Wi-Fi BSSID/interference spike
      }
      if (curProfile === 'chaos5x' && (reqIdx === 2 || reqIdx === 6)) {
        ttfbMs = 1800; // deterministic 1.8s hung-first-byte TCP blackout
      }
      await new Promise((r) => setTimeout(r, ttfbMs));
    }

    const stat = fs.statSync(fullPath);
    const ext = path.extname(cleanName).toLowerCase();
    const ct = ext === '.mp4'
      ? 'video/mp4'
      : ext === '.m3u8'
        ? 'application/vnd.apple.mpegurl'
        : ext === '.ts'
          ? 'video/mp2t'
          : 'application/octet-stream';

    const cacheCtrl = curProfile === 'nostore5x' ? 'no-store' : 'public, max-age=60';
    const range = req.headers.range;
    if (range && ext === '.mp4') {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
        const len = end - start + 1;
        const fd = fs.openSync(fullPath, 'r');
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, start);
        fs.closeSync(fd);
        res.writeHead(206, {
          'Content-Type': ct,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': String(len),
          'Cache-Control': cacheCtrl
        });
        await writeThrottled(res, buf, curProfile, reqIdx);
        return;
      }
    }

    const buf = fs.readFileSync(fullPath);
    res.writeHead(200, {
      'Content-Type': ct,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(buf.length),
      'Cache-Control': cacheCtrl
    });
    await writeThrottled(res, buf, curProfile, reqIdx);
  });

  return { server, resetProfile };
}

async function ensureHlsJs(fixtureDir) {
  const dest = path.join(fixtureDir, 'hls.min.js');
  if (fs.existsSync(dest) && fs.statSync(dest).size > 50_000) return;
  const resp = await fetch('https://cdn.jsdelivr.net/npm/hls.js@1.5.18/dist/hls.min.js');
  if (!resp.ok) throw new Error(`Failed to fetch hls.js: HTTP ${resp.status}`);
  fs.writeFileSync(dest, Buffer.from(await resp.arrayBuffer()));
}

async function measureLocalVideo(page, { baseUrl, kind, file, durationMs = 7000, seekPlan = null, fullscreenTest = false, forceZeroStart = false }) {
  await page.goto(`${baseUrl}/player.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  return page.evaluate(async (opts) => {
    const v = document.getElementById('v');
    const tStart = performance.now();
    let ttffMs = null;
    const frameTimes = [];
    const mediaTimes = [];
    let outOfOrder = 0;
    let lastMt = -1;
    let waitingCount = 0;
    let waitBuf = 0;
    let maxGapFsExitMs = 0;

    v.addEventListener('waiting', () => {
      waitingCount++;
      if (v.buffered.length && v.buffered.end(v.buffered.length - 1) - v.currentTime >= 1.0) {
        waitBuf++;
      }
    });

    if (opts.kind === 'hls') {
      const hls = new window.Hls({
        enableWorker: true,
        startPosition: opts.forceZeroStart ? 0 : -1,
        maxBufferHole: opts.forceZeroStart ? 0.001 : 0.5
      });
      hls.loadSource(`${opts.baseUrl}/${opts.file}`);
      hls.attachMedia(v);
      await new Promise((r) => {
        hls.on(window.Hls.Events.MANIFEST_PARSED, r);
        setTimeout(r, 3000);
      });
      if (opts.forceZeroStart) {
        v.currentTime = 0;
      }
    } else {
      v.src = `${opts.baseUrl}/${opts.file}`;
    }

    let active = true;
    let trackFsGap = false;
    let lastFrameNow = performance.now();
    const onFrame = (now, meta) => {
      if (!active) return;
      if (ttffMs === null) ttffMs = Math.round(now - tStart);
      const gap = now - lastFrameNow;
      if (trackFsGap && gap > maxGapFsExitMs) maxGapFsExitMs = Math.round(gap);
      lastFrameNow = now;
      frameTimes.push(now);
      if (typeof meta?.mediaTime === 'number') {
        if (lastMt >= 0 && meta.mediaTime + 0.002 < lastMt && !opts.seekPlan) {
          outOfOrder++;
        }
        lastMt = meta.mediaTime;
        mediaTimes.push(meta.mediaTime);
      }
      v.requestVideoFrameCallback(onFrame);
    };
    v.requestVideoFrameCallback(onFrame);

    try { await v.play(); } catch {}

    const seekResumeMs = [];
    if (opts.seekPlan && Array.isArray(opts.seekPlan)) {
      await new Promise((r) => setTimeout(r, 1500));
      for (const tgt of opts.seekPlan) {
        const s0 = performance.now();
        v.currentTime = tgt;
        await new Promise((r) => {
          let done = false;
          const finish = () => { if (!done) { done = true; r(); } };
          v.addEventListener('seeked', finish, { once: true });
          setTimeout(finish, 3000);
        });
        seekResumeMs.push(Math.round(performance.now() - s0));
        await new Promise((r) => setTimeout(r, 1100));
      }
    } else if (opts.fullscreenTest) {
      await new Promise((r) => setTimeout(r, 2000));
      try { await v.requestFullscreen(); } catch {}
      await new Promise((r) => setTimeout(r, 1800));
      trackFsGap = true;
      lastFrameNow = performance.now();
      try { if (document.fullscreenElement) await document.exitFullscreen(); } catch {}
      await new Promise((r) => setTimeout(r, 2200));
      trackFsGap = false;
    } else {
      await new Promise((r) => setTimeout(r, opts.durationMs));
    }

    active = false;
    const gaps = [];
    for (let i = 1; i < frameTimes.length; i++) gaps.push(frameTimes[i] - frameTimes[i - 1]);
    gaps.sort((a, b) => a - b);
    const p95GapMs = gaps.length ? Number(gaps[Math.floor(gaps.length * 0.95)].toFixed(1)) : 0;
    const maxGapMs = gaps.length ? Number(gaps[gaps.length - 1].toFixed(1)) : 0;
    const spanSec = frameTimes.length >= 2 ? (frameTimes[frameTimes.length - 1] - frameTimes[0]) / 1000 : 1;
    const fps = frameTimes.length >= 2 ? Number((frameTimes.length / Math.max(0.5, spanSec)).toFixed(1)) : 0;
    const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };

    return {
      ttffMs: ttffMs ?? -1,
      fps,
      p95GapMs,
      maxGapMs,
      maxGapFsExitMs,
      tEnd: Number((v.currentTime || 0).toFixed(2)),
      rs: v.readyState,
      totalF: q.totalVideoFrames,
      droppedF: q.droppedVideoFrames,
      waitingCount,
      waitBuf,
      outOfOrder,
      seekResumeMs
    };
  }, { baseUrl, kind, file, durationMs, seekPlan, fullscreenTest, forceZeroStart });
}

async function measureYouTubeTabReturn(ctx) {
  const page = await ctx.newPage();
  await page.goto('https://www.youtube.com/watch?v=aqz-KE-bpKQ', { waitUntil: 'domcontentloaded', timeout: 25000 });
  await page.waitForSelector('video', { state: 'attached', timeout: 18000 });
  await page.waitForTimeout(800);

  const protoInfo = await page.evaluate(async () => {
    const v = document.querySelector('video');
    v.muted = true;
    try { await v.play(); } catch {}
    const dl = performance.now() + 6000;
    while ((v.readyState < 2 || v.currentTime < 1.5) && performance.now() < dl) {
      if (v.paused) { try { await v.play(); } catch {} }
      await new Promise((r) => setTimeout(r, 100));
    }
    const entries = performance.getEntriesByType('resource')
      .filter((e) => e.name.includes('googlevideo.com'))
      .map((e) => e.nextHopProtocol || 'unknown');
    return { protocols: [...new Set(entries)] };
  });

  const other = await ctx.newPage();
  await other.goto('about:blank');
  await other.bringToFront();
  await other.waitForTimeout(5500);
  await page.bringToFront();

  const ret = await page.evaluate(async () => {
    const v = document.querySelector('video');
    const t0 = performance.now();
    const ctAtReturn = v.currentTime;
    let firstFrameMs = null;
    let minMt = ctAtReturn;
    let maxGapMs = 0;
    let lastNow = t0;
    let frames = 0;
    let active = true;
    const q0 = v.getVideoPlaybackQuality();
    const cb = (now, meta) => {
      if (!active) return;
      const gap = now - lastNow;
      if (gap > maxGapMs) maxGapMs = gap;
      lastNow = now;
      if (firstFrameMs === null) firstFrameMs = Math.round(now - t0);
      if (typeof meta?.mediaTime === 'number' && meta.mediaTime < minMt) minMt = meta.mediaTime;
      frames++;
      v.requestVideoFrameCallback(cb);
    };
    v.requestVideoFrameCallback(cb);
    await new Promise((r) => setTimeout(r, 3500));
    active = false;
    const q1 = v.getVideoPlaybackQuality();
    return {
      firstFrameMs: firstFrameMs ?? -1,
      maxGapAfterReturnMs: Math.round(maxGapMs),
      wentBackwardsSec: Number(Math.max(0, ctAtReturn - minMt).toFixed(3)),
      fpsAfterReturn: Number((frames / 3.5).toFixed(1)),
      droppedF: q1.droppedVideoFrames - q0.droppedVideoFrames
    };
  });
  await other.close().catch(() => {});
  await page.close().catch(() => {});
  return { ...protoInfo, ...ret };
}

async function measureTabChurnDuringPlayback(ctx, baseUrl) {
  const vidPage = await ctx.newPage();
  await vidPage.goto(`${baseUrl}/player.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await vidPage.evaluate(async (u) => {
    const v = document.getElementById('v');
    v.src = `${u}/rigor_1080p60.mp4`;
    v.loop = true;
    try { await v.play(); } catch {}
    window.__churnFrames = 0;
    const cb = () => { window.__churnFrames++; v.requestVideoFrameCallback(cb); };
    v.requestVideoFrameCallback(cb);
  }, baseUrl);
  await vidPage.waitForTimeout(800);

  const openTimes = [];
  const switchTimes = [];
  const closeTimes = [];
  const tabs = [];
  const fStart = await vidPage.evaluate(() => window.__churnFrames);
  const tStart = Date.now();
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    const p = await ctx.newPage();
    await p.goto('about:blank');
    openTimes.push(Date.now() - t0);
    tabs.push(p);

    const s0 = Date.now();
    await vidPage.bringToFront();
    switchTimes.push(Date.now() - s0);
    await vidPage.waitForTimeout(150);
  }
  for (const p of tabs) {
    const c0 = Date.now();
    await p.close();
    closeTimes.push(Date.now() - c0);
  }
  await vidPage.waitForTimeout(400);
  const fEnd = await vidPage.evaluate(() => window.__churnFrames);
  const elapsedSec = Math.max(0.5, (Date.now() - tStart) / 1000);
  await vidPage.close().catch(() => {});
  const avg = (arr) => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;
  return {
    avgTabOpenMs: avg(openTimes),
    avgTabSwitchMs: avg(switchTimes),
    avgTabCloseMs: avg(closeTimes),
    videoFpsDuringChurn: Number(((fEnd - fStart) / elapsedSec).toFixed(1))
  };
}

async function measurePublicVideo(ctx, url, { clickPlaySelector = null, hlsUrl = null, mp4Url = null, baseUrl = null, durationMs = 5500 } = {}) {
  const page = await ctx.newPage();
  try {
    if ((hlsUrl || mp4Url) && baseUrl) {
      await page.goto(`${baseUrl}/player.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
      return await page.evaluate(async ({ hSrc, mSrc, dur }) => {
        const v = document.getElementById('v');
        const t0 = performance.now();
        let ttffMs = null;
        const frames = [];
        let waitingCount = 0;
        let waitBuf = 0;
        v.addEventListener('waiting', () => {
          waitingCount++;
          if (v.buffered.length && v.buffered.end(v.buffered.length - 1) - v.currentTime >= 1.0) waitBuf++;
        });
        if (hSrc) {
          const hls = new window.Hls({ enableWorker: true });
          hls.loadSource(hSrc);
          hls.attachMedia(v);
        } else {
          v.src = mSrc;
        }
        let active = true;
        const cb = (now) => {
          if (!active) return;
          if (ttffMs === null) ttffMs = Math.round(now - t0);
          frames.push(now);
          v.requestVideoFrameCallback(cb);
        };
        v.requestVideoFrameCallback(cb);
        try { await v.play(); } catch {}
        const q0 = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };
        await new Promise((r) => setTimeout(r, dur));
        active = false;
        const q1 = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };
        const span = frames.length >= 2 ? (frames[frames.length - 1] - frames[0]) / 1000 : 1;
        return {
          ttffMs: ttffMs ?? -1,
          fps: frames.length >= 2 ? Number((frames.length / Math.max(0.5, span)).toFixed(1)) : 0,
          tEnd: Number((v.currentTime || 0).toFixed(2)),
          rs: v.readyState,
          totalF: q1.totalVideoFrames - q0.totalVideoFrames,
          droppedF: q1.droppedVideoFrames - q0.droppedVideoFrames,
          waitingCount,
          waitBuf
        };
      }, { hSrc: hlsUrl, mSrc: mp4Url, dur: durationMs });
    }

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    const hasVid = await page.waitForSelector('video', { state: 'attached', timeout: 14000 }).then(() => true).catch(() => false);
    if (!hasVid) return { skipped: true, reason: 'no video element rendered' };
    if (clickPlaySelector) {
      await page.locator(clickPlaySelector).first().click({ timeout: 2500 }).catch(() => {});
    }
    return await page.evaluate(async (dur) => {
      const v = document.querySelector('video');
      v.muted = true;
      const t0 = performance.now();
      let ttffMs = null;
      const frames = [];
      let waitingCount = 0;
      let waitBuf = 0;
      v.addEventListener('waiting', () => {
        waitingCount++;
        if (v.buffered.length && v.buffered.end(v.buffered.length - 1) - v.currentTime >= 1.0) waitBuf++;
      });
      let active = true;
      const cb = (now) => {
        if (!active) return;
        if (ttffMs === null) ttffMs = Math.round(now - t0);
        frames.push(now);
        v.requestVideoFrameCallback(cb);
      };
      v.requestVideoFrameCallback(cb);
      try { await v.play(); } catch {}
      const q0 = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };
      await new Promise((r) => setTimeout(r, dur));
      active = false;
      const q1 = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };
      const span = frames.length >= 2 ? (frames[frames.length - 1] - frames[0]) / 1000 : 1;
      const protos = [...new Set(performance.getEntriesByType('resource')
        .filter((e) => /googlevideo|vimeocdn|twimg|googleapis|mux\.dev/i.test(e.name))
        .map((e) => e.nextHopProtocol || 'unknown'))];
      return {
        protocols: protos,
        ttffMs: ttffMs ?? -1,
        fps: frames.length >= 2 ? Number((frames.length / Math.max(0.5, span)).toFixed(1)) : 0,
        tEnd: Number((v.currentTime || 0).toFixed(2)),
        rs: v.readyState,
        totalF: q1.totalVideoFrames - q0.totalVideoFrames,
        droppedF: q1.droppedVideoFrames - q0.droppedVideoFrames,
        waitingCount,
        waitBuf
      };
    }, durationMs);
  } finally {
    await page.close().catch(() => {});
  }
}

async function measureRealWin32XClose(dir, ctx) {
  const page = await ctx.newPage();
  await page.goto('https://www.youtube.com/watch?v=aqz-KE-bpKQ', { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForSelector('video', { state: 'attached', timeout: 14000 }).catch(() => {});
  const playing = await page.evaluate(async () => {
    const v = document.querySelector('video');
    if (!v) return false;
    v.muted = true;
    try { await v.play(); } catch {}
    const dl = performance.now() + 5000;
    while ((v.readyState < 2 || v.currentTime < 0.8) && performance.now() < dl) {
      if (v.paused) { try { await v.play(); } catch {} }
      await new Promise((r) => setTimeout(r, 100));
    }
    return !v.paused && v.currentTime >= 0.3;
  });
  const ps = `
    Add-Type -TypeDefinition @'
    using System;
    using System.Runtime.InteropServices;
    using System.Text;
    public static class WinCloseProbeRigor {
      public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
      [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
      [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
      [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
      [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
      [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
      [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
      public static IntPtr FindMainWindow(uint targetPid) {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, l) => {
          if (!IsWindowVisible(h)) return true;
          uint p; GetWindowThreadProcessId(h, out p);
          if (p != targetPid) return true;
          var sb = new StringBuilder(64);
          GetClassName(h, sb, 64);
          if (sb.ToString() == "Chrome_WidgetWin_1") { found = h; return false; }
          return true;
        }, IntPtr.Zero);
        return found;
      }
    }
'@
    $profileDir = '${dir.replace(/'/g, "''")}'
    $browserProc = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($profileDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -notlike '*--type=*' } |
      Select-Object -First 1
    if (-not $browserProc) { Write-Output '{"error":"no_browser_proc"}'; exit 0 }
    $hwnd = [WinCloseProbeRigor]::FindMainWindow([uint32]$browserProc.ProcessId)
    if ($hwnd -eq [IntPtr]::Zero) { Write-Output '{"error":"no_visible_hwnd"}'; exit 0 }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $posted = [WinCloseProbeRigor]::PostMessageW($hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
    $vanishMs = -1
    while ($sw.ElapsedMilliseconds -lt 4000) {
      if (-not [WinCloseProbeRigor]::IsWindow($hwnd) -or -not [WinCloseProbeRigor]::IsWindowVisible($hwnd)) {
        $vanishMs = $sw.ElapsedMilliseconds
        break
      }
      Start-Sleep -Milliseconds 15
    }
    Write-Output ("{""posted"":$($posted.ToString().ToLower()),""windowVanishMs"":$vanishMs,""hung"":$(($vanishMs -lt 0 -or $vanishMs -gt 1500).ToString().ToLower())}")
  `;
  const raw = execFileSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20000 }).trim();
  return { playing, ...JSON.parse(raw.split('\n').pop()) };
}

async function measureLiveX(ctx) {
  const page = await ctx.newPage();
  await page.goto('https://x.com/SpaceX/status/1845442658397049011', { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
  const hasVid = await page.waitForSelector('video', { state: 'attached', timeout: 14000 }).then(() => true).catch(() => false);
  if (!hasVid) {
    await page.close().catch(() => {});
    return { skipped: true, reason: 'X login gate or no video element rendered' };
  }
  await page.locator('[data-testid="playButton"], [aria-label*="Play" i], video').first().click({ timeout: 2500 }).catch(() => {});
  const res = await page.evaluate(async () => {
    const v = document.querySelector('video');
    v.muted = true;
    const t0 = performance.now();
    try { await v.play(); } catch {}
    let ttffMs = null;
    const frames = [];
    let waitingCount = 0;
    let waitBuf = 0;
    v.addEventListener('waiting', () => {
      waitingCount++;
      if (v.buffered.length && v.buffered.end(v.buffered.length - 1) - v.currentTime >= 1.0) waitBuf++;
    });
    let active = true;
    const cb = (now) => {
      if (!active) return;
      if (ttffMs === null) ttffMs = Math.round(now - t0);
      frames.push(now);
      v.requestVideoFrameCallback(cb);
    };
    v.requestVideoFrameCallback(cb);
    const q0 = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };
    await new Promise((r) => setTimeout(r, 6000));
    active = false;
    const q1 = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };
    const entries = performance.getEntriesByType('resource')
      .filter((e) => e.name.includes('twimg.com'))
      .map((e) => e.nextHopProtocol || 'unknown');
    return {
      protocols: [...new Set(entries)],
      ttffMs: ttffMs ?? -1,
      tEnd: Number((v.currentTime || 0).toFixed(2)),
      rs: v.readyState,
      fps: Number((frames.length / 6).toFixed(1)),
      totalF: q1.totalVideoFrames - q0.totalVideoFrames,
      droppedF: q1.droppedVideoFrames - q0.droppedVideoFrames,
      waitingCount,
      waitBuf
    };
  });
  await page.close().catch(() => {});
  return res;
}

async function runStack(stackName, edgeArgs, loadExt, baseUrl, resetProfile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgia-rigor-${stackName}-`));
  const ctx = await chromium.launchPersistentContext(dir, {
    executablePath: resolveEdgeExe(),
    headless: false,
    viewport: { width: 1366, height: 820 },
    ignoreDefaultArgs: loadExt ? ['--disable-extensions'] : [],
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      ...edgeArgs
    ]
  });
  const out = {};
  const safeRun = async (key, fn) => {
    try {
      out[key] = await fn();
    } catch (e) {
      out[key] = { error: String(e?.message || e).slice(0, 180) };
    }
    console.log(`[${stackName}] ${key} => ${JSON.stringify(out[key])}`);
  };
  try {
    if (loadExt) await new Promise((r) => setTimeout(r, 1500));
    const page = await ctx.newPage();
    // Identical 600ms warm-up on BOTH stacks so cold browser/SW boot noise never skews T1
    await page.goto(`${baseUrl}/player.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForTimeout(600);

    resetProfile('clean', 101);
    await safeRun('T1_clean_mp4', () => measureLocalVideo(page, { baseUrl, kind: 'mp4', file: 'rigor_1080p60.mp4', durationMs: 5500 }));

    resetProfile('jitter5x', 202);
    await safeRun('T2_jitter5x_mp4', () => measureLocalVideo(page, { baseUrl, kind: 'mp4', file: 'rigor_1080p60.mp4', durationMs: 7500 }));

    resetProfile('chaos5x', 303);
    await safeRun('T3_chaos5x_blackout_mp4', () => measureLocalVideo(page, { baseUrl, kind: 'mp4', file: 'rigor_1080p60.mp4', durationMs: 8500 }));

    resetProfile('jitter5x', 404);
    await safeRun('T4_jitter5x_hls', () => measureLocalVideo(page, { baseUrl, kind: 'hls', file: 'rigor_hls.m3u8', durationMs: 7500 }));

    resetProfile('chaos5x', 454);
    await safeRun('T4b_chaos5x_blackout_hls', () => measureLocalVideo(page, { baseUrl, kind: 'hls', file: 'rigor_hls.m3u8', durationMs: 8500 }));

    resetProfile('nostore5x', 484);
    await safeRun('T4c_nostore5x_live_hls', () => measureLocalVideo(page, { baseUrl, kind: 'hls', file: 'rigor_hls.m3u8', durationMs: 7500 }));

    resetProfile('clean', 505);
    await safeRun('T5_pts_offset_deadlock', () => measureLocalVideo(page, { baseUrl, kind: 'hls', file: 'rigor_pts_offset.m3u8', durationMs: 4500, forceZeroStart: true }));

    resetProfile('jitter5x', 606);
    await safeRun('T6_jitter5x_multiseek', () => measureLocalVideo(page, { baseUrl, kind: 'mp4', file: 'rigor_1080p60.mp4', seekPlan: [5.0, 12.0, 3.0, 15.0, 8.0] }));

    resetProfile('clean', 707);
    await safeRun('T8_fullscreen_exit', () => measureLocalVideo(page, { baseUrl, kind: 'mp4', file: 'rigor_1080p60.mp4', fullscreenTest: true }));

    await page.close().catch(() => {});

    await safeRun('T7_youtube_tab_return', () => measureYouTubeTabReturn(ctx));
    await safeRun('T7b_youtube_video2_costa_rica', () => measurePublicVideo(ctx, 'https://www.youtube.com/watch?v=LXb3EKWsInQ', { durationMs: 5500 }));
    await safeRun('T9a_mux_public_hls', () => measurePublicVideo(ctx, null, { hlsUrl: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8', baseUrl, durationMs: 6000 }));
    await safeRun('T9b_vimeo_embed', () => measurePublicVideo(ctx, 'https://player.vimeo.com/video/76979871?muted=1&autoplay=1', { clickPlaySelector: 'button[aria-label*="Play" i], .vp-target', durationMs: 5500 }));
    await safeRun('T9c_gcs_public_mp4', () => measurePublicVideo(ctx, null, { mp4Url: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4', baseUrl, durationMs: 5500 }));
    await safeRun('T9d_live_x_video', () => measureLiveX(ctx));
    resetProfile('clean', 808);
    await safeRun('T12_tab_churn_smoothness', () => measureTabChurnDuringPlayback(ctx, baseUrl));
    await safeRun('T11_instant_x_close', () => measureRealWin32XClose(dir, ctx));
  } finally {
    await ctx.close().catch(() => {});
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  return out;
}

async function main() {
  const fixtureDir = path.join(os.tmpdir(), 'edgia-rigor-fixtures-v1');
  ensureMediaFixtures(fixtureDir);
  await ensureHlsJs(fixtureDir);

  const { server, resetProfile } = createJitterMediaServer(fixtureDir);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  // Use 127.0.0.1 — note Edgia bypasses 127.0.0.1 by default unless we omit it from test bypass list
  // so T1-T6 test BOTH Edgia proxy + media_accel AND Edgia extension on the exact jitter server!
  const baseUrl = `http://127.0.0.1:${port}`;

  const edgiaExts = [
    path.join(REPO_ROOT, 'extension'),
    path.join(REPO_ROOT, 'extension-dark-toggle'),
    path.join(REPO_ROOT, 'extension-close-tab')
  ].join(',');

  // Include <-loopback> (without 127.0.0.1) so T1-T6 local jitter streams route THROUGH edgier-shield
  // and live-test Happy Eyeballs + 900ms independent-socket media hedging + media_accel prefetch!
  const edgiaArgs = [
    '--enable-features=PlatformHEVCDecoderSupport,ParallelDownloading',
    '--disable-features=msEdgeRoundedContainers,msWindows11MicaTitlebar,TabHoverCardImages,BackgroundVideoTrackOptimization',
    '--proxy-server=http://127.0.0.1:18420',
    '--proxy-bypass-list=<-loopback>;*.googlevideo.com;*.googleusercontent.com;*.vimeocdn.com;*.twimg.com;*.nflxvideo.net;*.nflxso.net;*.nflxext.com;*.nflximg.net;cdn.jsdelivr.net;cdnjs.cloudflare.com;unpkg.com;*.ytimg.com;*.ggpht.com',
    `--disable-extensions-except=${edgiaExts}`,
    `--load-extension=${edgiaExts}`
  ];

  const stock = await runStack('STOCK_EDGE', [], false, baseUrl, resetProfile);
  const edgia = await runStack('EDGIA_LIVE', edgiaArgs, true, baseUrl, resetProfile);

  server.close();

  // T10: Live Host & Shield QoS Hygiene Gate
  let T10_qos_hygiene = { ok: false };
  try {
    const hResp = await fetch('http://127.0.0.1:18421/health');
    const health = await hResp.json();
    T10_qos_hygiene = {
      ok: Boolean(health?.ok && health?.desktop_name === 'Default'),
      desktop_name: health?.desktop_name || 'unknown',
      proxy_mode: health?.proxy_mode || 'unknown'
    };
  } catch (e) {
    T10_qos_hygiene = { ok: false, error: String(e?.message || e) };
  }

  const report = { generatedAt: new Date().toISOString(), stock, edgia, T10_qos_hygiene };
  const outPath = path.join(REPO_ROOT, 'benchmarks', 'reports', 'video-rigor-latest.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log('\n=== RIGOR SUITE COMPLETE ===');
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
