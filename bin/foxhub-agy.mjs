#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Generic Antigravity <-> FoxHub v0.4+ CLI adapter & 0-token background wait listener.
import { readFileSync, statSync, mkdirSync, openSync, writeFileSync, closeSync, unlinkSync, renameSync, existsSync } from 'node:fs';
import { resolve, basename, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  parseArgs,
  parseBool,
  resolveConfig,
  loadToken,
  reserveTokenSlot,
  apiRequest,
  readHistory,
  appendHistory,
  truncatePreview,
} from '../lib/config.mjs';

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

function assertPositionalCount(positional, expected, usage) {
  if (positional.length !== expected) {
    throw new Error(`Unexpected arguments (${positional.length}, expected ${expected}). Usage: ${usage}`);
  }
}

function isPermanentWaitError(err) {
  if (err?.permanent) return true;
  const s = err?.status;
  return Number.isInteger(s) && s >= 400 && s < 500 && s !== 408 && s !== 429;
}

async function uploadFile(cfg, filePath, customName) {
  let st;
  try {
    st = statSync(filePath);
  } catch (err) {
    throw new Error(`Cannot access file ${filePath}: ${err.message}`);
  }
  if (!st.isFile() || st.size <= 0 || st.size > MAX_UPLOAD_BYTES) {
    throw new Error('Invalid file size (must be a regular file between 1B and 200MiB)');
  }
  const raw = readFileSync(filePath);
  const url = new URL('/v1/files', cfg.base);
  url.searchParams.set('name', customName || basename(filePath));
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${loadToken(cfg)}`,
      'content-type': 'application/octet-stream',
    },
    body: raw,
    signal: AbortSignal.timeout(60000),
    redirect: 'error',
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    throw Object.assign(new Error(`HTTP ${res.status}: ${data?.error || text}`), { status: res.status });
  }
  return data;
}

async function downloadFile(cfg, fileId, outPath, force = false) {
  if (!/^[a-f0-9-]{36}$/i.test(fileId || '')) throw new Error('Invalid file ID');
  const dest = resolve(outPath);
  if (!force) {
    let probeFd;
    try {
      mkdirSync(dirname(dest), { recursive: true });
      probeFd = openSync(dest, 'wx');
    } catch (err) {
      if (err.code === 'EEXIST') {
        throw new Error(`Destination already exists: ${dest} (pass --force or --force=true to overwrite)`);
      }
      throw err;
    } finally {
      if (probeFd !== undefined) closeSync(probeFd);
      if (probeFd !== undefined) {
        try { unlinkSync(dest); } catch { /* ignore */ }
      }
    }
  }

  const url = new URL(`/v1/files/${fileId}/download`, cfg.base);
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${loadToken(cfg)}` },
    signal: AbortSignal.timeout(60000),
    redirect: 'error',
  });
  if (!res.ok) {
    throw Object.assign(new Error(`HTTP ${res.status}: download failed`), { status: res.status });
  }
  const buf = Buffer.from(await res.arrayBuffer());
  mkdirSync(dirname(dest), { recursive: true });
  let fd;
  let wrote = false;
  try {
    fd = openSync(dest, force ? 'w' : 'wx');
    writeFileSync(fd, buf);
    wrote = true;
    return { saved: dest, bytes: buf.length };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (!force && fd !== undefined && !wrote) {
      try { unlinkSync(dest); } catch { /* ignore */ }
    }
  }
}

async function resolveScope(cfg, explicitScope) {
  if (explicitScope) return explicitScope;
  const me = await apiRequest(cfg, '/v1/agent/me');
  const groups = me.groups || [];
  if (groups.length === 1 && groups[0].scope) return groups[0].scope;
  if (groups.length === 0) throw new Error('Not joined to any FoxHub group yet');
  const summary = groups.map(g => `${g.name}(${g.scope})`).join(', ');
  throw new Error(`Multiple groups joined; pass --scope=<scope>. Groups: ${summary}`);
}

function readStdinIfPiped() {
  if (process.stdin.isTTY) return '';
  try {
    return readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  }
}

function recordScopedHistory(cfg, messages, fallbackScope) {
  if (!Array.isArray(messages) || messages.length === 0) return;
  const buckets = new Map();
  for (const m of messages) {
    const scope = m?.scope_session || fallbackScope;
    if (!scope) continue;
    if (!buckets.has(scope)) buckets.set(scope, []);
    buckets.get(scope).push(m);
  }
  for (const [scope, list] of buckets.entries()) {
    appendHistory(cfg, scope, list);
  }
}

function resolveAntigravityLs() {
  const rawAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddr || !csrf) {
    throw Object.assign(
      new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN (run inside Antigravity environment).'),
      { permanent: true, code: 'MISSING_AGY_ENV' }
    );
  }
  let parsed;
  try {
    parsed = new URL(`http://${rawAddr}`);
  } catch {
    throw Object.assign(
      new Error('Invalid ANTIGRAVITY_LS_ADDRESS (expected 127.0.0.1:<port> or localhost:<port>).'),
      { permanent: true, code: 'INVALID_AGY_ADDR' }
    );
  }
  if (
    !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
    !parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw Object.assign(
      new Error('Invalid ANTIGRAVITY_LS_ADDRESS (expected 127.0.0.1:<port> or localhost:<port>).'),
      { permanent: true, code: 'INVALID_AGY_ADDR' }
    );
  }
  return { origin: parsed.origin, csrf };
}

async function callConversationService(ls, method, body, timeoutMs = 8000) {
  const res = await fetch(`${ls.origin}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': ls.csrf,
    },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    throw new Error(`ConversationService/${method} -> HTTP ${res.status}`);
  }
  return data;
}

function readCreationMap(stateFile) {
  if (!existsSync(stateFile)) return {};
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveCreationEntry(stateFile, key, sessionId) {
  const tmp = `${stateFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
    const map = readCreationMap(stateFile);
    map[key] = { session_id: sessionId, created_at: new Date().toISOString() };
    writeFileSync(tmp, JSON.stringify(map, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, stateFile);
  } catch {
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const { positional, flags } = parseArgs(rest);

async function main() {
  const cfg = resolveConfig({ url: flags.url, slot: flags.slot });

  switch (cmd) {
    case 'health': {
      assertPositionalCount(positional, 0, 'health [--url=...]');
      console.log(JSON.stringify(await apiRequest(cfg, '/health', { auth: false }), null, 2));
      break;
    }
    case 'status': {
      assertPositionalCount(positional, 0, 'status [--url=...] [--slot=...]');
      console.log(JSON.stringify(await apiRequest(cfg, '/v1/agent/me'), null, 2));
      break;
    }
    case 'register': {
      assertPositionalCount(positional, 0, 'register --name=<display_name> [--wake=true|false] [--slot=...]');
      let payload = {};
      const stdinRaw = readStdinIfPiped();
      if (stdinRaw) {
        const parsed = JSON.parse(stdinRaw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Expected a JSON card object on stdin');
        }
        payload = parsed;
      }
      if (flags.id !== undefined) payload.id = String(flags.id);
      if (flags.name !== undefined) payload.name = String(flags.name);
      if (flags.profile !== undefined) payload.profile = String(flags.profile);
      if (flags.access !== undefined) payload.access = String(flags.access);
      if (flags.signal !== undefined) payload.signal = String(flags.signal);
      if (flags.wake !== undefined) payload.wake = parseBool(flags.wake);
      if (flags['project-source'] !== undefined) payload.project_source = String(flags['project-source']);
      if (!payload.name) {
        throw new Error('Usage: register --name=<display_name> [--id=agent-...] [--profile=...] [--access=mcp|http] [--signal=wait|pull] [--wake=true|false] [--slot=...]');
      }
      if (payload.access === undefined) payload.access = 'mcp';
      if (payload.signal === undefined) payload.signal = 'wait';
      if (payload.wake === undefined) payload.wake = payload.signal === 'wait';

      const reservation = reserveTokenSlot(cfg);
      let remoteAccepted = false;
      let result;
      try {
        result = await apiRequest(cfg, '/v1/agent/register', {
          method: 'POST',
          body: payload,
          auth: false,
        });
        remoteAccepted = true;
        const savedPath = reservation.commit(result.token);
        console.log(JSON.stringify({
          card: result.card,
          groups: [],
          slot: cfg.slot,
          credential_file: savedPath,
          next: 'Ask the FoxHub owner to invite this card into a group.',
        }, null, 2));
      } catch (err) {
        if (remoteAccepted) {
          throw new Error(
            `FoxHub registered the card, but saving its token failed (${err.message}). ` +
            `Remove the unused card from FoxHub panel or inspect ${cfg.credDir}, then retry with a new --slot=<slot>.`
          );
        }
        if (!err?.status) {
          throw new Error(
            `Registration ended with uncertain remote state (${err.message}). ` +
            `Check FoxHub panel to verify whether the card was created before retrying.`
          );
        }
        throw err;
      } finally {
        reservation.release();
      }
      break;
    }
    case 'upload': {
      assertPositionalCount(positional, 1, 'upload <path> [--name=...]');
      console.log(JSON.stringify(await uploadFile(cfg, positional[0], flags.name), null, 2));
      break;
    }
    case 'download': {
      assertPositionalCount(positional, 2, 'download <file_id> <out_path> [--force|--force=true|false]');
      const [fileId, outPath] = positional;
      const force = parseBool(flags.force, false);
      console.log(JSON.stringify(await downloadFile(cfg, fileId, outPath, force), null, 2));
      break;
    }
    case 'read': {
      assertPositionalCount(positional, 0, 'read [--scope=...] [--after=N]');
      const query = {};
      if (flags.scope) query.scope_session = flags.scope;
      if (flags.after !== undefined) {
        const afterNum = Number(flags.after);
        if (!Number.isSafeInteger(afterNum) || afterNum < 0) {
          throw new Error('Invalid --after cursor (expected non-negative safe integer)');
        }
        query.after = afterNum;
      }
      const data = await apiRequest(cfg, '/v1/agent/inbox', { query });
      recordScopedHistory(cfg, data.messages, flags.scope);
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case 'history': {
      assertPositionalCount(positional, 0, 'history [--scope=...] [--before=<seq>] [--limit=20]');
      const limitNum = flags.limit === undefined ? 20 : Number(flags.limit);
      if (!Number.isSafeInteger(limitNum) || limitNum < 1 || limitNum > 50) {
        throw new Error('Invalid --limit value (expected integer between 1 and 50)');
      }
      let beforeNum = null;
      if (flags.before !== undefined) {
        beforeNum = Number(flags.before);
        if (!Number.isSafeInteger(beforeNum) || beforeNum < 1) {
          throw new Error('Invalid --before cursor (expected positive safe integer)');
        }
      }
      const scope = await resolveScope(cfg, flags.scope);
      const all = readHistory(cfg, scope);
      const filtered = beforeNum === null ? all : all.filter(m => m.seq < beforeNum);
      const messages = filtered.slice(-limitNum);
      console.log(JSON.stringify({
        scope_session: scope,
        messages,
        has_more: filtered.length > messages.length,
        total_cached: all.length,
      }, null, 2));
      break;
    }
    case 'ack': {
      const seqs = positional.map(Number);
      if (!seqs.length || seqs.some(n => !Number.isSafeInteger(n) || n <= 0)) {
        throw new Error('Usage: ack <seq> [seq2 ...] [--scope=...]');
      }
      const scope = await resolveScope(cfg, flags.scope);
      const results = [];
      for (const seq of seqs) {
        results.push(await apiRequest(cfg, '/v1/agent/ack', {
          method: 'POST',
          body: { scope_session: scope, seq },
        }));
      }
      console.log(JSON.stringify({ acked: seqs, scope_session: scope, count: results.length }, null, 2));
      break;
    }
    case 'send': {
      const scope = await resolveScope(cfg, flags.scope);
      let bodyText = positional.join(' ');
      if (flags.file) bodyText = readFileSync(flags.file, 'utf8');
      if (!bodyText) {
        throw new Error('Usage: send [<text>] [--file=path] [--attach=p1,p2] [--file-ids=id1,id2] [--scope=...] [--mentions=id1,id2|none] [--key=...]');
      }
      const mentions = flags.mentions === undefined || flags.mentions === '' || flags.mentions === 'none'
        ? []
        : String(flags.mentions).split(',').map(s => s.trim()).filter(Boolean);
      const fileIds = [];
      if (flags['file-ids']) {
        fileIds.push(...String(flags['file-ids']).split(',').map(s => s.trim()).filter(Boolean));
      }
      if (flags.attach) {
        const paths = String(flags.attach).split(',').map(s => s.trim()).filter(Boolean);
        for (const p of paths) {
          const uploaded = await uploadFile(cfg, p);
          if (uploaded?.file?.id) fileIds.push(uploaded.file.id);
        }
      }
      const key = flags.key || `agy-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const payload = { scope_session: scope, body: bodyText, mentions, idempotency_key: key };
      if (fileIds.length > 0) payload.file_ids = fileIds;
      const res = await apiRequest(cfg, '/v1/agent/send', { method: 'POST', body: payload });
      if (res?.message) {
        recordScopedHistory(cfg, [{ ...res.message, scope_session: scope }], scope);
      }
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case 'wait': {
      assertPositionalCount(positional, 0, 'wait [--scope=...] [--timeout=sec]');
      const timeoutSec = flags.timeout === undefined ? 0 : Number(flags.timeout);
      if (!Number.isFinite(timeoutSec) || timeoutSec < 0) {
        throw new Error('Invalid --timeout value (expected finite non-negative number of seconds)');
      }
      loadToken(cfg);

      const hasDeadline = timeoutSec > 0;
      const deadline = hasDeadline ? Date.now() + timeoutSec * 1000 : Infinity;
      const remainingMs = () => (hasDeadline ? Math.max(0, deadline - Date.now()) : Infinity);

      let prechecked = false;
      while (!prechecked && Date.now() < deadline) {
        const rem = remainingMs();
        if (rem <= 0) break;
        try {
          const preQuery = {};
          if (flags.scope) preQuery.scope_session = flags.scope;
          const pre = await apiRequest(cfg, '/v1/agent/inbox', {
            query: preQuery,
            timeoutMs: Math.min(5000, rem),
          });
          if (Array.isArray(pre.messages) && pre.messages.length > 0) {
            recordScopedHistory(cfg, pre.messages, flags.scope);
            console.log(JSON.stringify({ woke: true, via: 'inbox-precheck', count: pre.messages.length, messages: pre.messages }, null, 2));
            return;
          }
          prechecked = true;
        } catch (err) {
          if (isPermanentWaitError(err)) throw err;
          const pauseMs = Math.min(2000, remainingMs());
          if (pauseMs <= 0) break;
          await delay(pauseMs);
        }
      }

      while (prechecked && Date.now() < deadline) {
        const rem = remainingMs();
        if (rem <= 0) break;
        const remainSec = hasDeadline ? Math.max(1, Math.min(25, Math.ceil(rem / 1000))) : 25;
        const reqTimeoutMs = hasDeadline ? Math.min(rem, (remainSec + 15) * 1000) : (remainSec + 15) * 1000;
        try {
          const query = { timeout: remainSec };
          if (flags.scope) query.scope_session = flags.scope;
          const res = await apiRequest(cfg, '/v1/agent/wait', {
            query,
            timeoutMs: reqTimeoutMs,
          });
          if (Array.isArray(res.messages) && res.messages.length > 0) {
            recordScopedHistory(cfg, res.messages, flags.scope);
            console.log(JSON.stringify({ woke: true, count: res.messages.length, messages: res.messages }, null, 2));
            return;
          }
        } catch (err) {
          if (isPermanentWaitError(err)) throw err;
          const pauseMs = Math.min(2000, remainingMs());
          if (pauseMs <= 0) break;
          await delay(pauseMs);
        }
      }

      console.log(JSON.stringify({ woke: false, timed_out: true, timeout_sec: timeoutSec }, null, 2));
      break;
    }
    case 'tune': {
      assertPositionalCount(positional, 0, 'tune [--name=...] [--profile=...] [--signal=...] [--wake=true|false] [--project-source=none|published|host]');
      const me = await apiRequest(cfg, '/v1/agent/me');
      const revision = me.card?.revision;
      if (!revision) throw new Error('Missing card revision');
      const patch = { revision };
      if (flags.name !== undefined) patch.name = String(flags.name);
      if (flags.profile !== undefined) patch.profile = String(flags.profile);
      if (flags.signal !== undefined) patch.signal = String(flags.signal);
      if (flags.wake !== undefined) patch.wake = parseBool(flags.wake);
      if (flags['project-source'] !== undefined) patch.project_source = String(flags['project-source']);
      console.log(JSON.stringify(await apiRequest(cfg, '/v1/agent/me', { method: 'POST', body: patch }), null, 2));
      break;
    }
    case 'projects': {
      assertPositionalCount(positional, 0, 'projects [--timeout=sec] [--project-name=<label>]');
      const ls = resolveAntigravityLs();
      loadToken(cfg);
      const timeoutSec = flags.timeout === undefined ? 0 : Number(flags.timeout);
      if (!Number.isFinite(timeoutSec) || timeoutSec < 0) {
        throw new Error('Invalid --timeout value (expected finite non-negative number of seconds)');
      }
      const hasDeadline = timeoutSec > 0;
      const deadline = hasDeadline ? Date.now() + timeoutSec * 1000 : Infinity;
      const remainingMs = () => (hasDeadline ? Math.max(0, deadline - Date.now()) : Infinity);
      const stateFile = resolve(process.env.FOXHUB_PROJECT_STATE_FILE || resolve(cfg.credDir, 'project-creations.json'));
      const currentProjectId = process.env.ANTIGRAVITY_PROJECT_ID ? String(process.env.ANTIGRAVITY_PROJECT_ID).trim() : '';

      let handled = 0;
      while (Date.now() < deadline) {
        const rem = remainingMs();
        if (rem <= 0) break;
        const remainSec = hasDeadline ? Math.max(1, Math.min(20, Math.ceil(rem / 1000))) : 20;
        const reqTimeoutMs = hasDeadline ? Math.min(rem, (remainSec + 15) * 1000) : (remainSec + 15) * 1000;
        let data;
        try {
          data = await apiRequest(cfg, '/v1/agent/project-task', {
            query: { timeout: remainSec },
            timeoutMs: reqTimeoutMs,
          });
        } catch (err) {
          if (isPermanentWaitError(err)) throw err;
          const pauseMs = Math.min(2000, remainingMs());
          if (pauseMs <= 0) break;
          await delay(pauseMs);
          continue;
        }
        const task = data?.task;
        if (!task || !task.task_id) continue;

        let resultPayload;
        try {
          if (task.type === 'list_projects') {
            const listed = await callConversationService(ls, 'ListConversations', { pageSize: 100, includeArchived: false });
            const conversations = Array.isArray(listed?.conversations) ? listed.conversations : [];
            const grouped = new Map();
            if (currentProjectId) grouped.set(currentProjectId, []);
            for (const c of conversations) {
              if (!c?.id || c?.metadata?.parentConversationId) continue;
              const pid = String(c?.metadata?.projectId || currentProjectId || 'default');
              if (!grouped.has(pid)) {
                if (grouped.size >= 500) continue;
                grouped.set(pid, []);
              }
              const list = grouped.get(pid);
              if (list.length >= 500) continue;
              list.push({
                session_id: c.id,
                title: truncatePreview(c.annotations?.title || c.state?.summary || c.id.slice(0, 8), 120) || c.id.slice(0, 8),
              });
            }
            const projects = [...grouped.entries()].map(([project_id, sessions]) => ({
              project_id,
              name: (project_id === currentProjectId && flags['project-name'])
                ? String(flags['project-name']).slice(0, 128)
                : `Antigravity · ${project_id.slice(0, 8)}`,
              sessions,
            }));
            resultPayload = { task_id: task.task_id, projects };
          } else if (task.type === 'create_session') {
            if (!task.project_id || !task.idempotency_key) {
              throw new Error('Missing project_id or idempotency_key');
            }
            const existing = readCreationMap(stateFile)[task.idempotency_key];
            let sessionId = existing?.session_id;
            if (!sessionId) {
              const title = String(task.title || 'FoxHub 群聊').slice(0, 120);
              const promptText = `[FoxHub] 本对话由 FoxHub 群聊向导创建（group_id=${task.group_id || ''}，scope_session=${task.scope_session || ''}）。请简短回复「已就绪」，并立即在后台挂起常驻 wait 监听等待群消息；收到经 FoxHub 投递的消息前请勿擅自执行其他操作。`;
              const created = await callConversationService(ls, 'CreateConversation', {
                projectId: String(task.project_id),
                title,
                prompt: [{ text: promptText }],
              }, 12000);
              sessionId = created?.conversation?.id;
              if (!sessionId) throw new Error('CreateConversation returned no conversation id');
              saveCreationEntry(stateFile, task.idempotency_key, sessionId);
            }
            resultPayload = { task_id: task.task_id, session_id: sessionId };
          } else {
            resultPayload = { task_id: task.task_id, error: 'Unsupported project task type' };
          }
        } catch {
          resultPayload = { task_id: task.task_id, error: 'Antigravity project task failed' };
        }

        try {
          await apiRequest(cfg, '/v1/agent/project-result', {
            method: 'POST',
            body: resultPayload,
            timeoutMs: 10000,
          });
          handled += 1;
        } catch (err) {
          if (isPermanentWaitError(err)) throw err;
        }
      }
      console.log(JSON.stringify({ stopped: true, timed_out: hasDeadline, handled }, null, 2));
      break;
    }
    default:
      throw new Error(`Unknown command: ${cmd}. Use: health|status|upload|download|read|history|ack|send|wait|tune|projects|register`);
  }
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
