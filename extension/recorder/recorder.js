const $ = (id) => document.getElementById(id);

const tabBtnRecord = $('tab-btn-record');
const tabBtnShot = $('tab-btn-shot');
const panelRecord = $('panel-record');
const panelShot = $('panel-shot');

function switchTab(mode) {
  const isShot = mode === 'shot';
  tabBtnRecord.classList.toggle('active', !isShot);
  tabBtnShot.classList.toggle('active', isShot);
  panelRecord.classList.toggle('hidden', isShot);
  panelShot.classList.toggle('hidden', !isShot);
}

tabBtnRecord.addEventListener('click', () => switchTab('record'));
tabBtnShot.addEventListener('click', () => switchTab('shot'));

function timestampSlug() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function formatTimer(ms) {
  const sec = Math.floor(ms / 1000);
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

// --- Screen Recorder ---
let mediaRecorder = null;
let recordedChunks = [];
let activeStreams = [];
let audioCtx = null;
let timerHandle = null;
let startedAt = 0;
let pausedAccumMs = 0;
let pauseStartedAt = 0;
let videoObjectUrl = null;

function cleanupStreams() {
  for (const s of activeStreams) {
    for (const t of s.getTracks()) {
      try { t.stop(); } catch {}
    }
  }
  activeStreams = [];
  if (audioCtx) {
    try { audioCtx.close(); } catch {}
    audioCtx = null;
  }
}

function pickMimeType() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9',
    'video/webm'
  ];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

function updateRecUi(state) {
  const dot = $('rec-dot');
  dot.classList.remove('live', 'paused');
  if (state === 'recording') {
    dot.classList.add('live');
    $('rec-state').textContent = 'Recording';
    $('btn-start').disabled = true;
    $('btn-pause').disabled = false;
    $('btn-pause').textContent = 'Pause';
    $('btn-stop').disabled = false;
  } else if (state === 'paused') {
    dot.classList.add('paused');
    $('rec-state').textContent = 'Paused';
    $('btn-start').disabled = true;
    $('btn-pause').disabled = false;
    $('btn-pause').textContent = 'Resume';
    $('btn-stop').disabled = false;
  } else {
    $('rec-state').textContent = 'Ready';
    $('btn-start').disabled = false;
    $('btn-pause').disabled = true;
    $('btn-pause').textContent = 'Pause';
    $('btn-stop').disabled = true;
  }
}

function stopRecording() {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  }
  updateRecUi('idle');
}

$('btn-start').addEventListener('click', async () => {
  $('rec-meta').textContent = '';
  $('btn-save-video').classList.add('hidden');
  $('rec-preview').classList.add('hidden');
  if (videoObjectUrl) {
    URL.revokeObjectURL(videoObjectUrl);
    videoObjectUrl = null;
  }

  let displayStream;
  try {
    displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 30 },
      audio: true
    });
  } catch {
    try {
      displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30 },
        audio: false
      });
    } catch (err) {
      $('rec-meta').textContent = `Capture cancelled: ${err?.message || 'permission denied'}`;
      return;
    }
  }
  activeStreams.push(displayStream);

  const tracks = [...displayStream.getVideoTracks()];
  const audioTracks = [...displayStream.getAudioTracks()];

  if ($('chk-mic').checked) {
    try {
      const micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      activeStreams.push(micStream);
      if (audioTracks.length > 0) {
        audioCtx = new AudioContext();
        const dest = audioCtx.createMediaStreamDestination();
        audioCtx.createMediaStreamSource(new MediaStream(audioTracks)).connect(dest);
        audioCtx.createMediaStreamSource(micStream).connect(dest);
        tracks.push(...dest.stream.getAudioTracks());
      } else {
        tracks.push(...micStream.getAudioTracks());
      }
    } catch {
      $('rec-meta').textContent = 'Mic unavailable; recording screen only.';
      tracks.push(...audioTracks);
    }
  } else {
    tracks.push(...audioTracks);
  }

  const combined = new MediaStream(tracks);
  const mimeType = pickMimeType();
  recordedChunks = [];
  mediaRecorder = mimeType
    ? new MediaRecorder(combined, { mimeType })
    : new MediaRecorder(combined);

  mediaRecorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data);
  };

  mediaRecorder.onstop = () => {
    cleanupStreams();
    if (recordedChunks.length === 0) return;
    const blob = new Blob(recordedChunks, { type: mediaRecorder.mimeType || 'video/webm' });
    videoObjectUrl = URL.createObjectURL(blob);
    const preview = $('rec-preview');
    preview.src = videoObjectUrl;
    preview.classList.remove('hidden');

    const save = $('btn-save-video');
    save.href = videoObjectUrl;
    save.download = `edgia-recording-${timestampSlug()}.webm`;
    save.classList.remove('hidden');
    $('rec-meta').textContent = `${(blob.size / (1024 * 1024)).toFixed(2)} MB`;
  };

  const vTrack = displayStream.getVideoTracks()[0];
  if (vTrack) {
    vTrack.onended = () => stopRecording();
  }

  startedAt = Date.now();
  pausedAccumMs = 0;
  pauseStartedAt = 0;
  $('rec-timer').textContent = '00:00';
  timerHandle = setInterval(() => {
    if (!mediaRecorder) return;
    if (mediaRecorder.state === 'recording') {
      $('rec-timer').textContent = formatTimer(Date.now() - startedAt - pausedAccumMs);
    }
  }, 250);

  mediaRecorder.start(500);
  updateRecUi('recording');
});

$('btn-pause').addEventListener('click', () => {
  if (!mediaRecorder) return;
  if (mediaRecorder.state === 'recording') {
    mediaRecorder.pause();
    pauseStartedAt = Date.now();
    updateRecUi('paused');
  } else if (mediaRecorder.state === 'paused') {
    if (pauseStartedAt) pausedAccumMs += Date.now() - pauseStartedAt;
    pauseStartedAt = 0;
    mediaRecorder.resume();
    updateRecUi('recording');
  }
});

$('btn-stop').addEventListener('click', () => stopRecording());

// --- Screenshot Processor & Studio ---
let currentShotBlob = null;
let currentShotObjectUrl = null;

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = dataUrl;
  });
}

async function processPendingCapture() {
  const sess = await chrome.storage.session.get(['edgier_pending_capture']);
  const cap = sess.edgier_pending_capture;
  if (!cap) return;

  switchTab('shot');
  $('shot-status').textContent = 'Rendering screenshot...';

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');

  if (cap.kind === 'area' && cap.dataUrl && cap.rect) {
    const img = await loadImage(cap.dataUrl);
    const dpr = cap.rect.dpr || 1;
    const sx = Math.max(0, Math.round(cap.rect.x * dpr));
    const sy = Math.max(0, Math.round(cap.rect.y * dpr));
    const sw = Math.min(img.width - sx, Math.max(1, Math.round(cap.rect.width * dpr)));
    const sh = Math.min(img.height - sy, Math.max(1, Math.round(cap.rect.height * dpr)));
    canvas.width = sw;
    canvas.height = sh;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  } else if (cap.kind === 'fullpage' && Array.isArray(cap.slices) && cap.slices.length > 0) {
    const first = await loadImage(cap.slices[0].dataUrl);
    const dpr = cap.dpr || (first.width / Math.max(1, cap.viewportWidth || first.width));
    const outW = first.width;
    const outH = Math.min(32000, Math.max(first.height, Math.round((cap.fullHeight || first.height) * dpr)));
    canvas.width = outW;
    canvas.height = outH;
    for (const slice of cap.slices) {
      const img = await loadImage(slice.dataUrl);
      const dy = Math.min(outH - img.height, Math.max(0, Math.round(slice.y * dpr)));
      ctx.drawImage(img, 0, dy);
    }
  } else if (cap.dataUrl) {
    const img = await loadImage(cap.dataUrl);
    canvas.width = img.width;
    canvas.height = img.height;
    ctx.drawImage(img, 0, 0);
  } else {
    $('shot-status').textContent = 'Capture payload empty.';
    return;
  }

  currentShotBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!currentShotBlob) return;
  if (currentShotObjectUrl) URL.revokeObjectURL(currentShotObjectUrl);
  currentShotObjectUrl = URL.createObjectURL(currentShotBlob);

  const preview = $('shot-preview');
  preview.src = currentShotObjectUrl;
  preview.classList.remove('hidden');

  const saveBtn = $('btn-save-shot');
  saveBtn.href = currentShotObjectUrl;
  saveBtn.download = `edgia-shot-${timestampSlug()}.png`;
  saveBtn.classList.remove('disabled');

  $('btn-copy-shot').disabled = false;
  $('shot-info').textContent = `${cap.kind.toUpperCase()} • ${canvas.width} x ${canvas.height} px • ${(currentShotBlob.size / 1024).toFixed(1)} KB`;
  $('shot-status').textContent = 'Ready to copy or download.';
}

$('btn-copy-shot').addEventListener('click', async () => {
  if (!currentShotBlob) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': currentShotBlob })]);
    $('shot-status').textContent = 'Copied PNG to clipboard.';
  } catch (err) {
    $('shot-status').textContent = `Clipboard copy failed: ${err?.message || 'focus window first'}`;
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.edgier_pending_capture?.newValue) {
    processPendingCapture();
  }
});

const params = new URLSearchParams(window.location.search);
if (params.get('mode') === 'shot') {
  switchTab('shot');
  processPendingCapture();
} else {
  switchTab('record');
}
