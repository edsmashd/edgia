#!/usr/bin/env node
/**
 * Compile high-signal ad/tracker filter rules into strict Chromium MV3
 * declarativeNetRequest static rules (extension/background/dnr-adblock-rules.json).
 *
 * Sources (in priority order):
 *   1. shared/default-filter-rules.txt (curated ad-auction, consent, telemetry)
 *   2. %LOCALAPPDATA%\Edgier\rules\lists\peter-lowe-hosts.txt (optional, if present)
 *   3. %LOCALAPPDATA%\Edgier\rules\lists\adguard-dns.txt (optional, if present)
 *
 * Keeps rule count <= MAX_RULES (well below MV3's 30,000 static limit) and
 * strictly uses valid MV3 ResourceType values (never blocking main_frame).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_RULES_PATH = path.join(REPO_ROOT, 'shared', 'default-filter-rules.txt');
const OUTPUT_PATH = path.join(REPO_ROOT, 'extension', 'background', 'dnr-adblock-rules.json');
const LOCAL_LISTS_DIR = path.join(process.env.LOCALAPPDATA || '', 'Edgier', 'rules', 'lists');

const MAX_RULES = 5000;
const RESOURCE_TYPES = [
  'script',
  'xmlhttprequest',
  'sub_frame',
  'image',
  'ping',
  'other',
  'media',
  'websocket',
  'stylesheet',
  'font'
];

// Exclude local test fixtures and essential first-party/auth domains
const SKIP_SUFFIXES = [
  '.test.local',
  '.evil.local',
  'localhost',
  '127.0.0.1'
];

function isAsciiHostOrFilter(s) {
  return /^[\x21-\x7e]+$/.test(s) && s.length >= 4 && s.length <= 180;
}

function shouldSkip(filter) {
  const lower = filter.toLowerCase();
  return SKIP_SUFFIXES.some((s) => lower.includes(s));
}

function normalizeRuleLine(rawLine) {
  const line = rawLine.trim();
  if (!line || line.startsWith('!') || line.startsWith('#') || line.startsWith('@@')) return null;
  if (line.includes('##') || line.includes('#@#') || line.includes('$')) return null;

  // Adblock syntax: ||domain.com^ or ||domain.com/path
  if (line.startsWith('||')) {
    const clean = line.replace(/\s+.*$/, '');
    if (!isAsciiHostOrFilter(clean) || shouldSkip(clean)) return null;
    return clean;
  }

  // Hosts syntax: 0.0.0.0 domain.com or 127.0.0.1 domain.com
  const hostsMatch = line.match(/^(?:0\.0\.0\.0|127\.0\.0\.1)\s+([a-z0-9.-]+\.[a-z]{2,})(?:\s|$)/i);
  if (hostsMatch) {
    const host = hostsMatch[1].toLowerCase();
    if (shouldSkip(host) || !isAsciiHostOrFilter(host)) return null;
    return `||${host}^`;
  }

  return null;
}

function main() {
  const seen = new Set();
  const filters = [];

  const addFile = (filePath, limit) => {
    if (!fs.existsSync(filePath)) return 0;
    let added = 0;
    const text = fs.readFileSync(filePath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (filters.length >= MAX_RULES || added >= limit) break;
      const f = normalizeRuleLine(line);
      if (!f) continue;
      const key = f.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      filters.push(f);
      added++;
    }
    return added;
  };

  const nDefault = addFile(DEFAULT_RULES_PATH, MAX_RULES);
  const nPeter = addFile(path.join(LOCAL_LISTS_DIR, 'peter-lowe-hosts.txt'), 3600);
  const nAdguard = addFile(path.join(LOCAL_LISTS_DIR, 'adguard-dns.txt'), MAX_RULES - filters.length);

  const rules = filters.map((urlFilter, idx) => ({
    id: 1001 + idx,
    priority: 1,
    action: { type: 'block' },
    condition: {
      urlFilter,
      resourceTypes: RESOURCE_TYPES
    }
  }));

  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(rules), 'utf8');
  const sizeKB = (fs.statSync(OUTPUT_PATH).size / 1024).toFixed(1);
  console.log(
    `Compiled ${rules.length} MV3 DNR rules (${sizeKB} KB) -> ${OUTPUT_PATH} ` +
    `(default=${nDefault}, peter-lowe=${nPeter}, adguard-dns=${nAdguard})`
  );
}

main();
