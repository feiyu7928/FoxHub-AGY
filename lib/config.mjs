// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync, existsSync, mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, unlinkSync, renameSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(process.env.FOXHUB_AGY_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const DEFAULT_URL = 'http://127.0.0.1:43132';
const DEFAULT_SLOT = 'antigravity-agent';

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const idx = arg.indexOf('=');
      if (idx === -1) flags[arg.slice(2)] = true;
      else flags[arg.slice(2, idx)] = arg.slice(idx + 1);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

export function parseBool(val, defaultVal = false) {
  if (val === undefined) return defaultVal;
  if (val === true || val === 'true' || val === '1') return true;
  if (val === false || val === 'false' || val === '0') return false;
  throw Object.assign(
    new Error(`Expected boolean flag value (true|false|1|0), got: ${String(val)}`),
    { permanent: true, code: 'INVALID_FLAG' }
  );
}

export function validateLocalUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl || DEFAULT_URL);
  } catch {
    throw Object.assign(
      new Error('Expected a valid local FoxHub URL (http://127.0.0.1:<port> or http://localhost:<port>)'),
      { permanent: true, code: 'INVALID_URL' }
    );
  }
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw Object.assign(
      new Error('Expected a local FoxHub URL (http://127.0.0.1:<port> or http://localhost:<port>) without credentials, path, query, or hash'),
      { permanent: true, code: 'INVALID_URL' }
    );
  }
  return url;
}

export function formatJsonParseError(label, err) {
  const errName = err?.name ? String(err.name) : 'SyntaxError';
  const rawMsg = String(err?.message || '');
  const lineCol = rawMsg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  const pos = rawMsg.match(/position\s+(\d+)/i);
  const loc = lineCol
    ? ` at line ${lineCol[1]} column ${lineCol[2]}`
    : (pos ? ` at position ${pos[1]}` : '');
  return `Invalid ${label} (${errName}${loc}). Fix or remove ${label}.`;
}

export function loadLocalConfig(root = ROOT) {
  const cfgFile = resolve(root, 'local-config.json');
  if (!existsSync(cfgFile)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(cfgFile, 'utf8'));
  } catch (err) {
    throw Object.assign(
      new Error(formatJsonParseError('local-config.json', err)),
      { permanent: true, code: 'INVALID_LOCAL_CONFIG' }
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(
      new Error('Invalid local-config.json: expected a JSON object.'),
      { permanent: true, code: 'INVALID_LOCAL_CONFIG' }
    );
  }
  return parsed;
}

export function resolveConfig(overrides = {}, root = ROOT) {
  const local = loadLocalConfig(root);
  const base = validateLocalUrl(overrides.url || process.env.FOXHUB_URL || local.url || DEFAULT_URL);
  const slot = String(overrides.slot || process.env.FOXHUB_SLOT || local.slot || DEFAULT_SLOT);
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(slot)) {
    throw Object.assign(
      new Error('Invalid FOXHUB_SLOT: expected 1..80 characters of [a-zA-Z0-9_-]'),
      { permanent: true, code: 'INVALID_SLOT' }
    );
  }
  const credDir = resolve(
    overrides.credDir || process.env.FOXHUB_CREDENTIAL_DIR || resolve(homedir(), '.foxhub-agents')
  );
  const envToken = overrides.token ?? process.env.FOXHUB_TOKEN;
  return { base, slot, credDir, envToken: envToken ? String(envToken).trim() : null };
}

export function tokenPathFor(cfg) {
  const key = createHash('sha256').update(`${cfg.base.origin}/${cfg.slot}`).digest('hex');
  return resolve(cfg.credDir, `${key}.token`);
}

export function hasToken(cfg) {
  if (cfg.envToken) return true;
  return existsSync(tokenPathFor(cfg));
}

export function loadToken(cfg) {
  if (cfg.envToken) {
    if (!/^[a-f0-9]{64}$/.test(cfg.envToken)) {
      throw Object.assign(new Error('Invalid FOXHUB_TOKEN format'), { permanent: true, code: 'INVALID_TOKEN' });
    }
    return cfg.envToken;
  }
  const file = tokenPathFor(cfg);
  let tok;
  try {
    tok = readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw Object.assign(
        new Error(`Credential not found for slot "${cfg.slot}" (${file}). Run register first.`),
        { permanent: true, code: 'MISSING_TOKEN' }
      );
    }
    throw Object.assign(
      new Error(`Cannot read credential for slot "${cfg.slot}" (${file}): ${err.message}`),
      { permanent: err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EISDIR', code: err?.code || 'TOKEN_READ_ERROR' }
    );
  }
  if (!/^[a-f0-9]{64}$/.test(tok)) {
    throw Object.assign(new Error(`Invalid local card credential at ${file}`), { permanent: true, code: 'INVALID_TOKEN' });
  }
  return tok;
}

export function reserveTokenSlot(cfg) {
  if (cfg.envToken) {
    throw Object.assign(
      new Error('FOXHUB_TOKEN is set; unset it or pass a dedicated credential file slot before registering.'),
      { permanent: true, code: 'ENV_TOKEN_SET' }
    );
  }
  mkdirSync(cfg.credDir, { recursive: true, mode: 0o700 });
  const file = tokenPathFor(cfg);
  let fd;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') {
      throw Object.assign(
        new Error(`Slot "${cfg.slot}" already has a saved or in-progress credential (${file}). Use a new --slot=<slot> to register another card.`),
        { permanent: true, code: 'SLOT_EXISTS' }
      );
    }
    throw Object.assign(
      new Error(`Cannot create credential file at ${file}: ${err.message}`),
      { permanent: true, code: err.code || 'CRED_WRITE_ERROR' }
    );
  }
  let committed = false;
  let closed = false;
  return {
    file,
    commit(token) {
      if (closed) throw new Error('Token reservation already closed');
      if (!/^[a-f0-9]{64}$/.test(token || '')) {
        throw new Error('Invalid credential response from FoxHub');
      }
      writeFileSync(fd, token, 'utf8');
      fsyncSync(fd);
      committed = true;
      closeSync(fd);
      closed = true;
      return file;
    },
    release() {
      if (!closed) {
        closed = true;
        try { closeSync(fd); } catch { /* ignore */ }
      }
      if (!committed) {
        try { unlinkSync(file); } catch { /* ignore */ }
      }
    },
  };
}

export function saveToken(cfg, token) {
  const reservation = reserveTokenSlot(cfg);
  try {
    return reservation.commit(token);
  } finally {
    reservation.release();
  }
}

export async function apiRequest(cfg, path, { method = 'GET', query, body, auth = true, timeoutMs = 35000 } = {}) {
  const url = new URL(path, cfg.base);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const headers = {};
  if (auth) headers.authorization = `Bearer ${loadToken(cfg)}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    throw Object.assign(
      new Error(`HTTP ${res.status}: ${data?.error || text}`),
      { status: res.status }
    );
  }
  return data;
}

const DEFAULT_HISTORY_LIMIT = 300;
const MAX_HISTORY_LIMIT = 2000;

export function historyLimit() {
  const raw = process.env.FOXHUB_HISTORY_LIMIT;
  if (raw === undefined || raw === '') return DEFAULT_HISTORY_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_HISTORY_LIMIT) return DEFAULT_HISTORY_LIMIT;
  return n;
}

export function historyDirFor(cfg) {
  return resolve(process.env.FOXHUB_HISTORY_DIR || resolve(cfg.credDir, 'history'));
}

export function historyPathFor(cfg, scope) {
  const key = createHash('sha256').update(`${cfg.base.origin}/${cfg.slot}/${scope}`).digest('hex').slice(0, 32);
  return resolve(historyDirFor(cfg), `${key}.json`);
}

export function readHistory(cfg, scope) {
  const limit = historyLimit();
  if (limit === 0 || !scope) return [];
  const file = historyPathFor(cfg, scope);
  if (!existsSync(file)) return [];
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(data)) return [];
    return data
      .filter(m => m && typeof m === 'object' && Number.isSafeInteger(m.seq) && m.seq > 0)
      .sort((a, b) => a.seq - b.seq)
      .slice(-limit);
  } catch {
    return [];
  }
}

export function appendHistory(cfg, scope, messages) {
  const limit = historyLimit();
  if (limit === 0 || !scope || !Array.isArray(messages) || messages.length === 0) return;
  const file = historyPathFor(cfg, scope);
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const map = new Map();
    for (const m of readHistory(cfg, scope)) map.set(m.seq, m);
    for (const m of messages) {
      if (m && typeof m === 'object' && Number.isSafeInteger(m.seq) && m.seq > 0) {
        map.set(m.seq, m);
      }
    }
    const merged = [...map.values()].sort((a, b) => a.seq - b.seq).slice(-limit);
    writeFileSync(tmp, JSON.stringify(merged), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    try { unlinkSync(tmp); } catch { /* best-effort cache cleanup */ }
  }
}

export function truncatePreview(text, maxChars = 150) {
  const clean = String(text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…`;
}
