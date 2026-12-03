import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

const TRANSPARENT_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
);

// --- Minimal Pure-Node ASN.1 DER X.509 v3 Certificate Generator ---

function encodeLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), encodeLength(buf.length), buf]);
}

function derSeq(...items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items) {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(numOrBuf) {
  let buf = Buffer.isBuffer(numOrBuf)
    ? Buffer.from(numOrBuf)
    : Buffer.from(numOrBuf.toString(16).padStart(2, '0'), 'hex');
  if (buf.length === 0) buf = Buffer.from([0]);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return derTag(0x02, buf);
}

function derBool(val) {
  return derTag(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function derBitString(buf, unusedBits = 0) {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function derOctetString(buf) {
  return derTag(0x04, buf);
}

function derOid(oidStr) {
  const parts = oidStr.split('.').map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    if (val === 0) {
      bytes.push(0);
      continue;
    }
    const enc = [];
    while (val > 0) {
      enc.unshift(val & 0x7f);
      val >>= 7;
    }
    for (let j = 0; j < enc.length - 1; j += 1) {
      enc[j] |= 0x80;
    }
    bytes.push(...enc);
  }
  return derTag(0x06, Buffer.from(bytes));
}

function derUtf8(str) {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derIa5(str) {
  return derTag(0x16, Buffer.from(str, 'ascii'));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derExplicit(tagNum, inner) {
  return derTag(0xa0 | tagNum, inner);
}

function derName(cn, org = 'Edgier Test Fixture') {
  return derSeq(
    derSet(derSeq(derOid('2.5.4.10'), derUtf8(org))),
    derSet(derSeq(derOid('2.5.4.3'), derUtf8(cn)))
  );
}

function derExtension(oid, critical, extValueBuf) {
  const items = [derOid(oid)];
  if (critical) items.push(derBool(true));
  items.push(derOctetString(extValueBuf));
  return derSeq(...items);
}

function derToPem(label, derBuf) {
  const b64 = derBuf.toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function spkiHashBase64(publicKeyObj) {
  const spkiDer = publicKeyObj.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spkiDer).digest('base64');
}

function signX509({
  serial,
  issuerName,
  subjectName,
  subjectPublicKey,
  issuerPrivateKey,
  notBefore,
  notAfter,
  extensions
}) {
  const ecdsaSha256Alg = derSeq(derOid('1.2.840.10045.4.3.2'));
  const spkiDer = subjectPublicKey.export({ type: 'spki', format: 'der' });

  const tbs = derSeq(
    derExplicit(0, derInt(2)), // v3
    derInt(serial),
    ecdsaSha256Alg,
    issuerName,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    subjectName,
    spkiDer,
    derExplicit(3, derSeq(...extensions))
  );

  const signature = crypto.sign('sha256', tbs, issuerPrivateKey);
  const certDer = derSeq(tbs, ecdsaSha256Alg, derBitString(signature));
  return derToPem('CERTIFICATE', certDer);
}

export function generateFixtureCertBundle() {
  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  const notAfter = new Date(now.getTime() + 365 * 24 * 3600 * 1000);

  const caKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const caName = derName('Edgier Benchmark Fixture CA');

  // KeyUsage: keyCertSign (bit 5) + cRLSign (bit 6) => 0x06, unused bits 1
  const caKeyUsage = derBitString(Buffer.from([0x06]), 1);
  const caBasicConstraints = derSeq(derBool(true));

  const caCertPem = signX509({
    serial: 1,
    issuerName: caName,
    subjectName: caName,
    subjectPublicKey: caKeys.publicKey,
    issuerPrivateKey: caKeys.privateKey,
    notBefore,
    notAfter,
    extensions: [
      derExtension('2.5.29.19', true, caBasicConstraints),
      derExtension('2.5.29.15', true, caKeyUsage)
    ]
  });

  const serverKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const serverName = derName('app.test.local');

  const sanDnsHosts = [
    'localhost',
    '*.test.local',
    'app.test.local',
    'evil.app.test.local',
    'app-test.local',
    'app.test.local.phish.local',
    'metrics.test.local',
    'ads.test.local',
    'pixel.test.local',
    'tracker.evil.local',
    '*.evil.local',
    'nrd-fresh.test.local',
    'nrd-block.test.local',
    'google.test.local',
    'mail.google.com'
  ];

  const sanEntries = [
    ...sanDnsHosts.map((h) => derTag(0x82, Buffer.from(h, 'ascii'))),
    derTag(0x87, Buffer.from([127, 0, 0, 1]))
  ];

  // KeyUsage: digitalSignature (bit 0 = 0x80) + keyEncipherment (bit 2 = 0x20) => 0xa0, unused bits 5
  const leafKeyUsage = derBitString(Buffer.from([0xa0]), 5);
  const leafBasicConstraints = derSeq();
  const leafEku = derSeq(derOid('1.3.6.1.5.5.7.3.1')); // serverAuth
  const leafSan = derSeq(...sanEntries);

  const serverCertPem = signX509({
    serial: 2,
    issuerName: caName,
    subjectName: serverName,
    subjectPublicKey: serverKeys.publicKey,
    issuerPrivateKey: caKeys.privateKey,
    notBefore,
    notAfter,
    extensions: [
      derExtension('2.5.29.19', true, leafBasicConstraints),
      derExtension('2.5.29.15', true, leafKeyUsage),
      derExtension('2.5.29.37', false, leafEku),
      derExtension('2.5.29.17', false, leafSan)
    ]
  });

  const serverKeyPem = serverKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });

  return {
    caCertPem,
    caSpkiB64: spkiHashBase64(caKeys.publicKey),
    serverCertPem,
    serverKeyPem,
    serverSpkiB64: spkiHashBase64(serverKeys.publicKey),
    sanDnsHosts
  };
}

function readFixtureHtml(name, httpsPort) {
  const raw = fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
  return raw.replaceAll('__PORT__', String(httpsPort));
}

export async function startFixtureServer() {
  const bundle = generateFixtureCertBundle();
  const certTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgier-fixture-ca-'));
  const caPemPath = path.join(certTempDir, 'fixture-ca.pem');
  fs.writeFileSync(caPemPath, bundle.caCertPem, 'utf8');

  const stats = {
    adScriptHits: 0,
    pixelHits: 0,
    cnameHits: 0,
    trackerParamHits: 0,
    cleanPageHits: 0,
    nrdFreshHits: 0,
    nrdBlockHits: 0,
    rdapQueries: 0,
    lastLandingQuery: null,
    requests: []
  };

  let httpsPort = 0;
  let httpPort = 0;

  function resetStats() {
    stats.adScriptHits = 0;
    stats.pixelHits = 0;
    stats.cnameHits = 0;
    stats.trackerParamHits = 0;
    stats.cleanPageHits = 0;
    stats.nrdFreshHits = 0;
    stats.nrdBlockHits = 0;
    stats.rdapQueries = 0;
    stats.lastLandingQuery = null;
    stats.requests = [];
  }

  function handleRequest(req, res) {
    const hostHeader = String(req.headers.host || '127.0.0.1').split(':')[0].toLowerCase();
    const parsedUrl = new URL(req.url || '/', `https://${hostHeader}:${httpsPort || 443}`);
    const pathname = parsedUrl.pathname;

    stats.requests.push({ host: hostHeader, path: pathname, query: parsedUrl.search });

    // Local mock RDAP endpoint: /rdap/domain/<host>
    if (pathname.startsWith('/rdap/domain/')) {
      stats.rdapQueries += 1;
      const dom = decodeURIComponent(pathname.slice('/rdap/domain/'.length)).toLowerCase();
      if (dom === 'nrd-fresh.test.local' || dom === 'nrd-block.test.local') {
        const twoDaysAgo = new Date(Date.now() - 2 * 86400 * 1000).toISOString();
        res.writeHead(200, { 'Content-Type': 'application/rdap+json; charset=utf-8' });
        res.end(
          JSON.stringify({
            objectClassName: 'domain',
            ldhName: dom,
            events: [
              {
                eventAction: 'registration',
                eventDate: twoDaysAgo
              }
            ]
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errorCode: 404, title: 'Not Found' }));
      return;
    }

    if (pathname === '/ad.js') {
      stats.adScriptHits += 1;
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end('window.__EXT_AD_LOADED = true;\n');
      return;
    }

    if (pathname === '/p.gif') {
      stats.pixelHits += 1;
      res.writeHead(200, {
        'Content-Type': 'image/gif',
        'Cache-Control': 'no-store'
      });
      res.end(TRANSPARENT_GIF);
      return;
    }

    if (pathname === '/collect.js') {
      stats.cnameHits += 1;
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end('window.__CNAME_LOADED = true;\n');
      return;
    }

    if (pathname === '/landing') {
      stats.cleanPageHits += 1;
      stats.lastLandingQuery = parsedUrl.search;
      if (
        parsedUrl.searchParams.has('utm_source') ||
        parsedUrl.searchParams.has('fbclid') ||
        parsedUrl.searchParams.has('gclid')
      ) {
        stats.trackerParamHits += 1;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Landing</title></head>
<body>
  <h1 id="landing-title">Landing Page</h1>
  <pre id="server-query">${parsedUrl.search}</pre>
  <script>
    window.__SERVER_QUERY = ${JSON.stringify(parsedUrl.search)};
    window.__CLIENT_SEARCH = window.location.search;
  </script>
</body>
</html>`);
      return;
    }

    if (hostHeader === 'nrd-fresh.test.local') {
      stats.nrdFreshHits += 1;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>NRD Fresh Loaded</title></head><body style="background:#0f172a;color:#e2e8f0;font-family:sans-serif;padding:32px;"><h1 id="nrd-loaded">Proceeded to nrd-fresh.test.local</h1></body></html>`);
      return;
    }

    if (hostHeader === 'nrd-block.test.local') {
      stats.nrdBlockHits += 1;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>NRD Block Target</title></head><body><h1 id="nrd-block-loaded">Should be blocked</h1></body></html>`);
      return;
    }

    if (pathname === '/ads-and-trackers.html' || (pathname === '/' && hostHeader === 'app.test.local')) {
      stats.cleanPageHits += 1;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(readFixtureHtml('ads-and-trackers.html', httpsPort));
      return;
    }

    if (pathname === '/cmp-banners.html') {
      stats.cleanPageHits += 1;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': [
          'session_auth=valid_user; Path=/; SameSite=Lax',
          '_ga=GA1.2.987654321.1700000000; Path=/',
          'OptanonConsent=isGpcEnabled=0&datestamp=now; Path=/'
        ]
      });
      res.end(readFixtureHtml('cmp-banners.html', httpsPort));
      return;
    }

    if (
      pathname === '/google-mock.html' ||
      pathname.startsWith('/u/') ||
      pathname.startsWith('/AccountChooser') ||
      hostHeader === 'google.test.local' ||
      hostHeader === 'mail.google.com'
    ) {
      stats.cleanPageHits += 1;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(readFixtureHtml('google-mock.html', httpsPort));
      return;
    }

    if (pathname === '/login-and-phish.html' || pathname === '/login') {
      stats.cleanPageHits += 1;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(readFixtureHtml('login-and-phish.html', httpsPort));
      return;
    }

    if (pathname === '/zap-target.html') {
      stats.cleanPageHits += 1;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(readFixtureHtml('zap-target.html', httpsPort));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Not Found: ${hostHeader}${pathname}`);
  }

  const httpServer = http.createServer(handleRequest);
  const httpsServer = https.createServer(
    {
      key: bundle.serverKeyPem,
      cert: `${bundle.serverCertPem}\n${bundle.caCertPem}`
    },
    handleRequest
  );

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      httpPort = httpServer.address().port;
      resolve();
    });
  });

  await new Promise((resolve, reject) => {
    httpsServer.once('error', reject);
    httpsServer.listen(0, '127.0.0.1', () => {
      httpsPort = httpsServer.address().port;
      resolve();
    });
  });

  const hostMap = {};
  for (const h of bundle.sanDnsHosts) {
    if (!h.startsWith('*')) {
      hostMap[h] = '127.0.0.1';
    }
  }

  return {
    httpPort,
    httpsPort,
    rdapBaseUrl: `http://127.0.0.1:${httpPort}/rdap/domain/`,
    caPemPath,
    caSpkiB64: bundle.caSpkiB64,
    serverSpkiB64: bundle.serverSpkiB64,
    hostMap,
    getStats: () => ({ ...stats, requests: [...stats.requests] }),
    resetStats,
    async close() {
      await Promise.all([
        new Promise((r) => httpServer.close(() => r())),
        new Promise((r) => httpsServer.close(() => r()))
      ]);
      fs.rmSync(certTempDir, { recursive: true, force: true });
    }
  };
}
