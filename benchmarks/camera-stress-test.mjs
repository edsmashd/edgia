import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

const HTML = `<!doctype html>
<html>
<body style="background:#202124;margin:0">
  <video id="v" autoplay muted playsinline style="width:640px;height:360px"></video>
  <video id="r" autoplay muted playsinline style="width:640px;height:360px"></video>
</body>
</html>`;

async function stressStack(label, extraArgs, loadExt = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgia-cam-stress-'));
  const ctx = await chromium.launchPersistentContext(dir, {
    executablePath: resolveEdgeExe(),
    headless: false,
    ignoreDefaultArgs: loadExt ? ['--disable-extensions'] : [],
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      ...extraArgs
    ]
  });

  if (loadExt) await new Promise((r) => setTimeout(r, 1500));
  const p = await ctx.newPage();
  const url = 'https://meet.google.com/cam-stress-test';
  await p.route(url, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HTML }));
  await p.goto(url, { waitUntil: 'domcontentloaded' });

  const results = await p.evaluate(async () => {
    const v = document.getElementById('v');
    const r = document.getElementById('r');
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const cam = devs.find((d) => /streaming\s*webcam/i.test(d.label)) || devs[0];
    if (!cam) return { error: 'no_cam', devs };

    async function tryOpen(w, h, fps, tag, exactRes = false) {
      const t0 = performance.now();
      try {
        const videoConstraint = {
          deviceId: { exact: cam.deviceId },
          width: exactRes ? { exact: w } : { ideal: w },
          height: exactRes ? { exact: h } : { ideal: h },
          frameRate: { ideal: fps }
        };
        const s = await Promise.race([
          navigator.mediaDevices.getUserMedia({ audio: false, video: videoConstraint }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout_8s')), 8000))
        ]);
        const gumMs = Math.round(performance.now() - t0);
        v.srcObject = s;
        const st = s.getVideoTracks()[0].getSettings();
        const ttffMs = await new Promise((resolve) => {
          const tm = setTimeout(() => resolve(-1), 6000);
          v.requestVideoFrameCallback(() => {
            clearTimeout(tm);
            resolve(Math.round(performance.now() - t0));
          });
          v.play().catch(() => {});
        });
        return {
          tag,
          ok: ttffMs > 0,
          gumMs,
          ttffMs,
          res: `${st.width || 0}x${st.height || 0}`,
          fps: Math.round(st.frameRate || 0),
          stream: s
        };
      } catch (e) {
        return { tag, ok: false, err: `${e.name}: ${e.message}`, elapsedMs: Math.round(performance.now() - t0) };
      }
    }

    const log = [];
    const tests = [
      { w: 1280, h: 720, fps: 30, gap: 30, tag: '1_cold_720p30' },
      { w: 1280, h: 720, fps: 30, gap: 30, tag: '2_rapid_30ms_toggle' },
      { w: 1280, h: 720, fps: 30, gap: 100, tag: '3_toggle_100ms' },
      { w: 1920, h: 1080, fps: 30, gap: 50, tag: '4_switch_1080p30' },
      { w: 1280, h: 720, fps: 30, gap: 30, tag: '5_switch_back_720p30' },
      { w: 3840, h: 2160, fps: 60, gap: 100, exactRes: true, tag: '6_overconstrained_4k60' },
      { w: 1920, h: 1080, fps: 30, gap: 150, tag: '7_1080p30_post_recover' },
      { w: 1280, h: 720, fps: 30, gap: 100, tag: '8_720p30_for_webrtc' }
    ];

    let lastStream = null;
    for (const t of tests) {
      const res = await tryOpen(t.w, t.h, t.fps, t.tag, Boolean(t.exactRes));
      const { stream, ...clean } = res;
      log.push(clean);
      if (t.tag === '8_720p30_for_webrtc' && stream) {
        lastStream = stream;
      } else if (stream) {
        stream.getTracks().forEach((tr) => tr.stop());
        v.srcObject = null;
        await new Promise((rs) => setTimeout(rs, t.gap));
      } else {
        await new Promise((rs) => setTimeout(rs, 200));
      }
    }

    let webrtc = null;
    if (lastStream) {
      const pc1 = new RTCPeerConnection();
      const pc2 = new RTCPeerConnection();
      pc1.onicecandidate = (e) => { if (e.candidate) pc2.addIceCandidate(e.candidate).catch(() => {}); };
      pc2.onicecandidate = (e) => { if (e.candidate) pc1.addIceCandidate(e.candidate).catch(() => {}); };
      const frames = [];
      let sampling = true;
      pc2.ontrack = (e) => {
        r.srcObject = e.streams[0];
        r.play().catch(() => {});
        const cb = (now) => {
          if (!sampling) return;
          frames.push(now);
          r.requestVideoFrameCallback(cb);
        };
        r.requestVideoFrameCallback(cb);
      };
      lastStream.getTracks().forEach((tr) => pc1.addTrack(tr, lastStream));
      const offer = await pc1.createOffer();
      await pc1.setLocalDescription(offer);
      await pc2.setRemoteDescription(offer);
      const ans = await pc2.createAnswer();
      await pc2.setLocalDescription(ans);
      await pc1.setRemoteDescription(ans);
      await new Promise((rs) => setTimeout(rs, 4500));
      sampling = false;

      const gaps = [];
      for (let i = 1; i < frames.length; i++) gaps.push(frames[i] - frames[i - 1]);
      gaps.sort((a, b) => a - b);
      const span = frames.length >= 2 ? (frames[frames.length - 1] - frames[0]) / 1000 : 1;
      let encMs = 0, decMs = 0, dropped = 0;
      (await pc1.getStats()).forEach((s) => {
        if (s.type === 'outbound-rtp' && s.kind === 'video' && s.framesEncoded) {
          encMs = Number(((s.totalEncodeTime / s.framesEncoded) * 1000).toFixed(2));
        }
      });
      (await pc2.getStats()).forEach((s) => {
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          if (s.framesDecoded) decMs = Number(((s.totalDecodeTime / s.framesDecoded) * 1000).toFixed(2));
          dropped = s.framesDropped || 0;
        }
      });
      webrtc = {
        fps: frames.length >= 2 ? Number(((frames.length - 1) / Math.max(0.5, span)).toFixed(1)) : 0,
        p95GapMs: gaps.length ? Number(gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * 0.95))].toFixed(1)) : 0,
        maxGapMs: gaps.length ? Number(gaps[gaps.length - 1].toFixed(1)) : 0,
        encMs,
        decMs,
        dropped
      };
      pc1.close();
      pc2.close();
      lastStream.getTracks().forEach((tr) => tr.stop());
      v.srcObject = null;
      r.srcObject = null;
    }

    const passed = log.filter((x) => x.ok).length;
    return { cam: cam.label, passRate: `${passed}/${log.length}`, log, webrtc };
  });

  console.log(`\n=== ${label} ===`);
  console.log(JSON.stringify(results, null, 2));
  await ctx.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

async function main() {
  const extDirs = [
    path.join(REPO_ROOT, 'extension'),
    path.join(REPO_ROOT, 'extension-dark-toggle'),
    path.join(REPO_ROOT, 'extension-close-tab')
  ].join(',');

  const mode = process.argv[2] || 'both';
  if (mode === 'both' || mode === 'stock') {
    await stressStack('STOCK EDGE (MediaFoundation)', [], false);
    await new Promise((r) => setTimeout(r, 800));
  }
  if (mode === 'both' || mode === 'edgier') {
    await stressStack('EDGIER (DirectShow + Extensions)', [
      `--load-extension=${extDirs}`,
      '--disable-features=MediaFoundationVideoCapture'
    ], true);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
