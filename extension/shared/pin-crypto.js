import { apiFetch } from './bridge.js';

const PIN_STORAGE_KEY = 'edgier_pin_verifier';
const DEFAULT_ITERATIONS = 150000;

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const clean = (hex || '').trim();
  if (!clean || clean.length % 2 !== 0) return new Uint8Array(0);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqualHex(a, b) {
  const ba = hexToBytes(a);
  const bb = hexToBytes(b);
  if (ba.length === 0 || ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i += 1) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

export async function derivePinVerifier(pin, saltHex = null, iterations = DEFAULT_ITERATIONS) {
  const saltBytes = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(pin)),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );
  return {
    algo: 'pbkdf2-sha256',
    iterations,
    saltHex: bytesToHex(saltBytes),
    hashHex: bytesToHex(new Uint8Array(bits))
  };
}

export async function storeOfflinePinVerifier(pin) {
  const verifier = await derivePinVerifier(pin);
  await chrome.storage.local.set({ [PIN_STORAGE_KEY]: verifier });
  return verifier;
}

export async function clearOfflinePinVerifier() {
  try {
    await chrome.storage.local.remove([PIN_STORAGE_KEY]);
  } catch {
    // Ignore storage removal errors in test contexts
  }
}

export async function hasOfflinePinConfigured() {
  try {
    const res = await chrome.storage.local.get([PIN_STORAGE_KEY]);
    const v = res[PIN_STORAGE_KEY];
    return Boolean(v && v.saltHex && v.hashHex);
  } catch {
    return false;
  }
}

export async function hasPinConfigured() {
  if (await hasOfflinePinConfigured()) return true;
  try {
    const res = await apiFetch('/v1/pin/status', { timeoutMs: 1200 });
    if (res.ok && res.data && typeof res.data.configured === 'boolean') {
      return res.data.configured;
    }
  } catch {
    // Shield offline
  }
  return false;
}

export async function verifyPinOffline(pin) {
  const res = await chrome.storage.local.get([PIN_STORAGE_KEY]);
  const stored = res[PIN_STORAGE_KEY];
  if (!stored || !stored.saltHex || !stored.hashHex) {
    return { valid: false, configured: false, source: 'offline-pbkdf2' };
  }
  const derived = await derivePinVerifier(
    pin,
    stored.saltHex,
    Number(stored.iterations) || DEFAULT_ITERATIONS
  );
  return {
    valid: constantTimeEqualHex(derived.hashHex, stored.hashHex),
    configured: true,
    source: 'offline-pbkdf2'
  };
}

export async function setPin(pin, currentPin = null) {
  const clean = String(pin || '');
  if (clean.length < 4) {
    return { ok: false, error: 'PIN must be at least 4 characters' };
  }
  const body = { pin: clean };
  if (typeof currentPin === 'string' && currentPin.length > 0) {
    body.current_pin = currentPin;
  }
  const shieldRes = await apiFetch('/v1/pin/set', {
    method: 'POST',
    body
  });
  if (shieldRes && shieldRes.status === 403) {
    return { ok: false, error: shieldRes.error || 'Current PIN is incorrect.' };
  }
  await storeOfflinePinVerifier(clean);
  return {
    ok: true,
    shieldSynced: Boolean(shieldRes.ok && shieldRes.data?.configured),
    offlineSaved: true
  };
}

export async function verifyPin(pin) {
  const clean = String(pin || '');
  if (!clean) {
    return { valid: false, configured: await hasPinConfigured(), source: 'empty' };
  }
  const res = await apiFetch('/v1/pin/verify', {
    method: 'POST',
    body: { pin: clean }
  });
  if (res.ok && res.data && typeof res.data.valid === 'boolean') {
    if (res.data.configured === false && (await hasOfflinePinConfigured())) {
      return verifyPinOffline(clean);
    }
    return {
      valid: res.data.valid,
      configured: res.data.configured !== false,
      source: 'shield'
    };
  }
  return verifyPinOffline(clean);
}

export async function disablePinWithVerification(pin) {
  const clean = String(pin || '');
  const configured = await hasPinConfigured();
  if (configured) {
    if (!clean) {
      return { ok: false, error: 'Enter your current PIN to disable locking.' };
    }
    const check = await verifyPin(clean);
    if (!check.valid) {
      return { ok: false, error: 'Incorrect PIN. Locking remains enabled.' };
    }
  }
  const shieldRes = await apiFetch('/v1/pin/disable', {
    method: 'POST',
    body: { pin: clean }
  });
  if (shieldRes && shieldRes.status === 403) {
    return { ok: false, error: shieldRes.error || 'Incorrect PIN.' };
  }
  await clearOfflinePinVerifier();
  return {
    ok: true,
    shieldSynced: Boolean(shieldRes.ok)
  };
}
