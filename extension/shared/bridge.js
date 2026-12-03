export const DEFAULT_API_BASE = 'http://127.0.0.1:18421';
export const NATIVE_HOST_NAME = 'com.edgier.shield';

export function normalizeApiBase(raw) {
  if (typeof raw !== 'string') return DEFAULT_API_BASE;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_API_BASE;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_API_BASE;
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return DEFAULT_API_BASE;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return DEFAULT_API_BASE;
  }
}

export async function getApiBase() {
  try {
    const res = await chrome.storage.local.get(['edgier_api_base', 'api_base']);
    return normalizeApiBase(res.edgier_api_base || res.api_base || DEFAULT_API_BASE);
  } catch {
    return DEFAULT_API_BASE;
  }
}

export async function setApiBase(url) {
  const normalized = normalizeApiBase(url);
  await chrome.storage.local.set({ edgier_api_base: normalized });
  return normalized;
}

export async function getSessionToken() {
  try {
    const res = await chrome.storage.session.get(['auth_token', 'token']);
    const tok = res.auth_token || res.token || '';
    return typeof tok === 'string' ? tok.trim() : '';
  } catch {
    return '';
  }
}

export async function setSessionToken(token) {
  const clean = typeof token === 'string' ? token.trim() : '';
  // auth.token MUST live exclusively in RAM-only chrome.storage.session
  await chrome.storage.session.set({ auth_token: clean });
  return clean;
}

export async function getBridgeState() {
  const [apiBase, token] = await Promise.all([getApiBase(), getSessionToken()]);
  return { apiBase, token };
}

export async function bootstrapFromNativeHost() {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendNativeMessage) {
    return { ok: false, error: 'nativeMessaging unavailable' };
  }
  const reqId = (globalThis.crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : `edgier-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    const resp = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
      id: reqId,
      op: 'auth.bootstrap',
      payload: {}
    });
    if (!resp) return { ok: false, error: 'empty native response' };
    if (resp.ok === false) {
      return { ok: false, error: resp.error?.message || 'bootstrap rejected' };
    }
    const payload = resp.data && typeof resp.data === 'object' ? resp.data : resp;
    const localCfg = await chrome.storage.local.get(['edgier_api_base']);
    const existingTok = await getSessionToken();
    const customApiOverride = Boolean(
      localCfg.edgier_api_base &&
      payload.api_base &&
      normalizeApiBase(localCfg.edgier_api_base) !== normalizeApiBase(payload.api_base)
    );
    if (payload.token && !(customApiOverride && existingTok)) {
      await setSessionToken(payload.token);
    }
    if (payload.api_base && !localCfg.edgier_api_base) {
      await setApiBase(payload.api_base);
    }
    return { ok: true, data: payload };
  } catch (err) {
    // Cleanly handle unregistered Native Host (e.g. isolated Playwright runs)
    return { ok: false, error: String(err?.message || err) };
  }
}

export async function apiFetch(path, options = {}) {
  const { apiBase, token } = await getBridgeState();
  const url = path.startsWith('http') ? path : `${apiBase}${path.startsWith('/') ? path : `/${path}`}`;
  const headers = new Headers(options.headers || {});
  if (!options.skipAuth && token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  let body = options.body;
  if (body !== undefined && body !== null && typeof body !== 'string') {
    body = JSON.stringify(body);
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
  } else if (typeof body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 4000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body,
      signal: controller.signal
    });
    const text = await resp.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return {
      ok: resp.ok,
      status: resp.status,
      data,
      error: resp.ok ? null : (data?.error || `HTTP ${resp.status}`)
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: String(err?.message || err)
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function getStatsStreamUrl() {
  const { apiBase, token } = await getBridgeState();
  const qs = token ? `?token=${encodeURIComponent(token)}` : '';
  return `${apiBase}/v1/stats/stream${qs}`;
}
