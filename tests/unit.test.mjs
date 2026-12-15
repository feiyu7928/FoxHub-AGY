// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, chmodSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateLocalUrl, resolveConfig, saveToken } from '../lib/config.mjs';
import { writeFilesAtomically } from '../setup.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_PATH = resolve(REPO_ROOT, 'bin/foxhub-agy.mjs');
const HOOK_PATH = resolve(REPO_ROOT, 'hooks/foxhub-hook.mjs');
const SETUP_PATH = resolve(REPO_ROOT, 'setup.mjs');

describe('FoxHub-AGY unit suite', () => {
  let workDir;
  let credDir;
  let hookTmpDir;
  let server;
  let baseUrl;
  const secretToken = randomBytes(32).toString('hex');
  const scopeId = randomUUID();
  const scopeId2 = randomUUID();
  const groupId = randomUUID();
  const groupId2 = randomUUID();
  const files = new Map();

  let registerCount = 0;
  let registerDelayMs = 0;
  let inboxMessages = [];
  let inboxHasMore = false;
  let inboxDelayMs = 0;
  let inboxFailCount = 0;
  let waitDelayMessages = [];
  let waitHitCount = 0;
  let meHitCount = 0;
  let inboxHitCount = 0;
  let ackedEntries = [];
  let sentRequests = [];
  let tuneBodies = [];
  let projectTasks = [];
  let projectResults = [];

  function runNode(scriptPath, args = [], { env = {}, stdin = '' } = {}) {
    const childEnv = { ...process.env };
    for (const key of [
      'FOXHUB_TOKEN', 'FOXHUB_URL', 'FOXHUB_SLOT', 'FOXHUB_CREDENTIAL_DIR',
      'FOXHUB_SCOPE', 'FOXHUB_AGY_ROOT', 'FOXHUB_HISTORY_LIMIT', 'FOXHUB_HISTORY_DIR',
      'FOXHUB_PROJECT_STATE_FILE', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'ANTIGRAVITY_PROJECT_ID',
    ]) {
      delete childEnv[key];
    }
    Object.assign(childEnv, { TMP: hookTmpDir, TEMP: hookTmpDir, TMPDIR: hookTmpDir }, env);
    return new Promise((resolveRun, reject) => {
      const child = spawn(process.execPath, [scriptPath, ...args], {
        cwd: REPO_ROOT,
        env: childEnv,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d.toString('utf8'); });
      child.stderr.on('data', d => { stderr += d.toString('utf8'); });
      child.on('error', reject);
      child.stdin.end(stdin);
      child.on('close', code => resolveRun({ code, stdout, stderr }));
    });
  }

  function prepSlot(slotName) {
    const cfg = resolveConfig({ url: baseUrl, slot: slotName, credDir, token: '' });
    saveToken(cfg, secretToken);
    return { FOXHUB_URL: baseUrl, FOXHUB_SLOT: slotName, FOXHUB_CREDENTIAL_DIR: credDir };
  }

  before(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'foxhub-agy-unit-'));
    credDir = join(workDir, 'creds');
    hookTmpDir = join(workDir, 'tmp-hook');
    mkdirSync(hookTmpDir, { recursive: true });

    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);

      const json = (status, data) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };

      if (req.method === 'GET' && url.pathname === '/health') {
        return json(200, { service: 'foxhub', version: '0.4.1', status: 'ready' });
      }
      if (req.method === 'POST' && url.pathname === '/v1/agent/register') {
        registerCount++;
        if (registerDelayMs > 0) await new Promise(r => setTimeout(r, registerDelayMs));
        const body = JSON.parse(raw.toString('utf8'));
        return json(200, {
          card: { id: body.id || 'agent-test', name: body.name, access: body.access, signal: body.signal, wake: body.wake ? 1 : 0, revision: 1 },
          token: secretToken,
        });
      }

      if (req.headers.authorization !== `Bearer ${secretToken}`) {
        return json(401, { error: 'Unauthorized' });
      }

      if (req.method === 'GET' && url.pathname === '/v1/agent/me') {
        meHitCount++;
        return json(200, {
          card: { id: 'agent-test', name: 'TestAgent', revision: 1, wake: 1, signal: 'wait', project_source: 'none' },
          groups: [
            { group_id: groupId, scope: scopeId, name: 'TestGroup1', members: [{ id: 'codex', name: 'Codex' }] },
            { group_id: groupId2, scope: scopeId2, name: 'TestGroup2', members: [{ id: 'codex', name: 'Codex' }] },
          ],
        });
      }
      if (req.method === 'POST' && url.pathname === '/v1/agent/me') {
        const body = JSON.parse(raw.toString('utf8'));
        tuneBodies.push(body);
        return json(200, { card: { id: 'agent-test', name: body.name || 'TestAgent', revision: 2, project_source: body.project_source || 'none' } });
      }

      const filterScope = list => {
        const sc = url.searchParams.get('scope_session');
        return sc ? list.filter(m => m.scope_session === sc) : list;
      };

      if (req.method === 'GET' && url.pathname === '/v1/agent/inbox') {
        inboxHitCount++;
        if (inboxDelayMs > 0) {
          await new Promise(r => setTimeout(r, inboxDelayMs));
          if (res.destroyed || res.writableEnded) return;
        }
        if (inboxFailCount > 0) {
          inboxFailCount--;
          return json(503, { error: 'Temporary inbox outage' });
        }
        const rows = filterScope(inboxMessages);
        return json(200, { messages: rows, has_more: inboxHasMore, next_cursor: rows.at(-1)?.seq ?? 0 });
      }

      if (req.method === 'GET' && url.pathname === '/v1/agent/wait') {
        waitHitCount++;
        const pick = () => {
          const sc = url.searchParams.get('scope_session');
          if (!sc) return waitDelayMessages.splice(0, waitDelayMessages.length);
          const matched = waitDelayMessages.filter(m => m.scope_session === sc);
          waitDelayMessages = waitDelayMessages.filter(m => m.scope_session !== sc);
          return matched;
        };
        const immediate = pick();
        if (immediate.length > 0) return json(200, { messages: immediate, has_more: false });
        await new Promise(r => setTimeout(r, 150));
        if (res.destroyed || res.writableEnded) return;
        return json(200, { messages: pick(), has_more: false });
      }

      if (req.method === 'POST' && url.pathname === '/v1/agent/ack') {
        const body = JSON.parse(raw.toString('utf8'));
        ackedEntries.push(body);
        return json(200, { acknowledged: body.seq });
      }
      if (req.method === 'POST' && url.pathname === '/v1/agent/send') {
        const body = JSON.parse(raw.toString('utf8'));
        sentRequests.push(body);
        const seq = 10 + sentRequests.length - 1;
        return json(200, { delivery: 'stored', message: { seq, sender: 'agent-test', created_at: '2026-12-15T00:00:00Z', ...body } });
      }
      if (req.method === 'GET' && url.pathname === '/v1/agent/project-task') {
        const task = projectTasks.shift() || null;
        return json(200, { task });
      }
      if (req.method === 'POST' && url.pathname === '/v1/agent/project-result') {
        const body = JSON.parse(raw.toString('utf8'));
        projectResults.push(body);
        return json(200, { recorded: true });
      }
      if (req.method === 'POST' && url.pathname === '/v1/files') {
        const fid = randomUUID();
        const name = url.searchParams.get('name') || 'file.bin';
        files.set(fid, { id: fid, name, buf: raw });
        return json(200, { file: { id: fid, name, size: raw.length } });
      }
      const dl = url.pathname.match(/^\/v1\/files\/([a-f0-9-]{36})\/download$/);
      if (req.method === 'GET' && dl) {
        const item = files.get(dl[1]);
        if (!item) return json(404, { error: 'Not found' });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(item.buf);
      }
      return json(404, { error: 'Not found' });
    });

    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => {
    server.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  it('claims slot before POST on concurrent/unwritable register, enforces POSIX modes, and masks URL credentials', async () => {
    assert.throws(
      () => validateLocalUrl('http://user:secretpass@127.0.0.1:43132/'),
      err => !err.message.includes('secretpass') && !err.message.includes('user')
    );

    const env = { FOXHUB_URL: baseUrl, FOXHUB_SLOT: 'unit-slot-1', FOXHUB_CREDENTIAL_DIR: credDir };
    registerCount = 0;
    registerDelayMs = 120;
    const [r1, r2] = await Promise.all([
      runNode(CLI_PATH, ['register', '--name=UnitBotA', '--id=agent-unit-a'], { env }),
      runNode(CLI_PATH, ['register', '--name=UnitBotB', '--id=agent-unit-b'], { env }),
    ]);
    registerDelayMs = 0;

    assert.equal(registerCount, 1, 'concurrent same-slot register must only send one POST');
    const codes = [r1.code, r2.code].sort((a, b) => a - b);
    assert.equal(codes[0], 0);
    assert.notEqual(codes[1], 0);

    const winner = r1.code === 0 ? r1 : r2;
    assert.ok(!winner.stdout.includes(secretToken), 'token must never be printed to stdout');
    const parsed = JSON.parse(winner.stdout);
    assert.equal(existsSync(parsed.credential_file), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(credDir).mode & 0o777, 0o700);
      assert.equal(statSync(parsed.credential_file).mode & 0o777, 0o600);
    }

    const blockingFile = join(workDir, 'not-a-dir');
    writeFileSync(blockingFile, 'block', 'utf8');
    const beforeCount = registerCount;
    const rBadDir = await runNode(CLI_PATH, ['register', '--name=BadDir'], {
      env: { FOXHUB_URL: baseUrl, FOXHUB_SLOT: 'unit-slot-bad', FOXHUB_CREDENTIAL_DIR: blockingFile },
    });
    assert.notEqual(rBadDir.code, 0);
    assert.equal(registerCount, beforeCount, 'unwritable credential dir must abort before POST');
  });

  it('supports status, tune (--project-source), upload, send (--attach & --file-ids), read, ack, and strict download force flags', async () => {
    const env = prepSlot('unit-slot-io');

    const statusRes = await runNode(CLI_PATH, ['status'], { env });
    assert.equal(statusRes.code, 0, statusRes.stderr);
    assert.equal(JSON.parse(statusRes.stdout).groups.length, 2);

    const tuneRes = await runNode(CLI_PATH, ['tune', '--project-source=none', '--wake=true'], { env });
    assert.equal(tuneRes.code, 0, tuneRes.stderr);
    assert.deepEqual(tuneBodies.at(-1), { revision: 1, wake: true, project_source: 'none' });

    const sampleFile = join(workDir, 'sample.txt');
    writeFileSync(sampleFile, 'hello-foxhub-attachment', 'utf8');

    // Direct send --attach path
    const attachRes = await runNode(
      CLI_PATH,
      ['send', 'with-attach', `--scope=${scopeId}`, `--attach=${sampleFile}`, '--mentions=codex', '--key=k-attach'],
      { env }
    );
    assert.equal(attachRes.code, 0, attachRes.stderr);
    assert.equal(sentRequests.at(-1).file_ids.length, 1);

    // Explicit upload + send --file-ids path
    const upRes = await runNode(CLI_PATH, ['upload', sampleFile, '--name=renamed.txt'], { env });
    assert.equal(upRes.code, 0, upRes.stderr);
    const upJson = JSON.parse(upRes.stdout);
    assert.equal(upJson.file.name, 'renamed.txt');

    const sendRes = await runNode(
      CLI_PATH,
      ['send', 'hello', `--scope=${scopeId}`, `--file-ids=${upJson.file.id}`, '--mentions=codex', '--key=k1'],
      { env }
    );
    assert.equal(sendRes.code, 0, sendRes.stderr);
    assert.deepEqual(sentRequests.at(-1).file_ids, [upJson.file.id]);
    assert.equal(sentRequests.at(-1).scope_session, scopeId);

    inboxMessages = [
      { seq: 10, sender: 'codex', body: 'g1', scope_session: scopeId },
      { seq: 11, sender: 'codex', body: 'g2', scope_session: scopeId2 },
    ];
    const readRes = await runNode(CLI_PATH, ['read', `--scope=${scopeId}`], { env });
    assert.equal(readRes.code, 0, readRes.stderr);
    const readJson = JSON.parse(readRes.stdout);
    assert.equal(readJson.messages.length, 1);
    assert.equal(readJson.messages[0].seq, 10);

    const badAfter = await runNode(CLI_PATH, ['read', '--after=-1'], { env });
    assert.notEqual(badAfter.code, 0);

    const dlTarget = join(workDir, 'downloaded.txt');
    const dl1 = await runNode(CLI_PATH, ['download', upJson.file.id, dlTarget], { env });
    assert.equal(dl1.code, 0, dl1.stderr);
    assert.equal(readFileSync(dlTarget, 'utf8'), 'hello-foxhub-attachment');

    // Verify all falsy/space-separated/invalid --force forms reject and preserve existing file content.
    writeFileSync(dlTarget, 'keep-existing-content', 'utf8');
    const badForceCases = [
      ['--force=false'],
      ['--force=0'],
      ['--force=maybe'],
      ['--force', 'false'],
      ['--force', '0'],
      ['--force', 'invalid'],
    ];
    for (const extraArgs of badForceCases) {
      const rNo = await runNode(CLI_PATH, ['download', upJson.file.id, dlTarget, ...extraArgs], { env });
      assert.notEqual(rNo.code, 0, `download ${extraArgs.join(' ')} must not overwrite`);
      assert.equal(readFileSync(dlTarget, 'utf8'), 'keep-existing-content');
    }

    // Bare --force and --force=true must still overwrite.
    const dlBareForce = await runNode(CLI_PATH, ['download', upJson.file.id, dlTarget, '--force'], { env });
    assert.equal(dlBareForce.code, 0, dlBareForce.stderr);
    assert.equal(readFileSync(dlTarget, 'utf8'), 'hello-foxhub-attachment');

    writeFileSync(dlTarget, 'keep-existing-content-2', 'utf8');
    const dlTrueForce = await runNode(CLI_PATH, ['download', upJson.file.id, dlTarget, '--force=true'], { env });
    assert.equal(dlTrueForce.code, 0, dlTrueForce.stderr);
    assert.equal(readFileSync(dlTarget, 'utf8'), 'hello-foxhub-attachment');

    const missingTarget = join(workDir, 'missing-404.txt');
    const dl404 = await runNode(CLI_PATH, ['download', randomUUID(), missingTarget], { env });
    assert.notEqual(dl404.code, 0);
    assert.equal(existsSync(missingTarget), false);

    const ackRes = await runNode(CLI_PATH, ['ack', '10', `--scope=${scopeId}`], { env });
    assert.equal(ackRes.code, 0, ackRes.stderr);
    assert.deepEqual(ackedEntries, [{ scope_session: scopeId, seq: 10 }]);
  });

  it('validates wait credentials/timeout, bounds precheck, retries precheck, and isolates scopes', async () => {
    const env = prepSlot('unit-slot-wait');

    const noTok = await runNode(CLI_PATH, ['wait', '--timeout=1'], {
      env: { FOXHUB_URL: baseUrl, FOXHUB_SLOT: 'missing-slot', FOXHUB_CREDENTIAL_DIR: credDir },
    });
    assert.notEqual(noTok.code, 0);
    assert.ok(!noTok.stdout.includes('timed_out'));

    const badTo = await runNode(CLI_PATH, ['wait', '--timeout=-2'], { env });
    assert.notEqual(badTo.code, 0);

    inboxMessages = [{ seq: 20, sender: 'codex', body: 'late', scope_session: scopeId }];
    inboxDelayMs = 1500;
    const slowWait = await runNode(CLI_PATH, ['wait', '--timeout=1', `--scope=${scopeId}`], { env });
    inboxDelayMs = 0;
    assert.equal(slowWait.code, 0, slowWait.stderr);
    assert.equal(JSON.parse(slowWait.stdout).timed_out, true);

    inboxFailCount = 1;
    waitHitCount = 0;
    inboxMessages = [{ seq: 21, sender: 'owner', body: 'backlog', scope_session: scopeId }];
    const retryPre = await runNode(CLI_PATH, ['wait', '--timeout=5', `--scope=${scopeId}`], { env });
    assert.equal(retryPre.code, 0, retryPre.stderr);
    const retryJson = JSON.parse(retryPre.stdout);
    assert.equal(retryJson.via, 'inbox-precheck');
    assert.equal(waitHitCount, 0, 'must retry inbox-precheck and never bypass to /wait on transient failure');

    inboxMessages = [{ seq: 22, sender: 'codex', body: 'other-group', scope_session: scopeId2 }];
    waitDelayMessages = [{ seq: 23, sender: 'codex', body: 'wrong-group-wait', scope_session: scopeId2 }];
    setTimeout(() => {
      waitDelayMessages.push({ seq: 24, sender: 'codex', body: 'target-group-reply', scope_session: scopeId });
    }, 100);
    const scopedWait = await runNode(CLI_PATH, ['wait', '--timeout=3', `--scope=${scopeId}`], { env });
    assert.equal(scopedWait.code, 0, scopedWait.stderr);
    const scopedJson = JSON.parse(scopedWait.stdout);
    assert.equal(scopedJson.woke, true);
    assert.deepEqual(scopedJson.messages.map(m => m.seq), [24]);
  });

  it('handles Hook fallback dedupe, multi-session isolation, pagination wording, continuationActive, corrupted local-config, and network fail-open', async () => {
    const env = prepSlot('unit-slot-hook');
    const convA = `conv-${randomUUID()}`;
    const convB = `conv-${randomUUID()}`;

    const blockingArt = join(workDir, 'blocking-artifact');
    writeFileSync(blockingArt, 'x', 'utf8');
    const longBody = 'A'.repeat(200);
    inboxMessages = [
      { seq: 31, sender: 'codex', body: longBody, scope_session: scopeId },
      ...Array.from({ length: 11 }, (_, idx) => ({ seq: 32 + idx, sender: 'owner', body: `msg-${idx}`, scope_session: scopeId })),
    ];
    inboxHasMore = true;

    const s1 = await runNode(HOOK_PATH, [], {
      env,
      stdin: JSON.stringify({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false, conversationId: convA, artifactDirectoryPath: blockingArt }),
    });
    const out1 = JSON.parse(s1.stdout);
    assert.equal(out1.decision, 'continue');
    assert.ok(out1.reason.includes('至少') && out1.reason.includes('分页') && out1.reason.includes('scope_session'));
    assert.ok(out1.reason.includes('绝不代为 ACK') && out1.reason.includes('若用户明确要求停止，请保持停止'));
    const digestLines = out1.reason.split('\n').filter(line => line.startsWith('{'));
    assert.equal(digestLines.length, 10, 'Stop hook must include at most 10 digest entries');
    const firstDigest = JSON.parse(digestLines[0]);
    assert.equal(firstDigest.seq, 31);
    assert.equal(firstDigest.sender, 'codex');
    assert.equal(firstDigest.preview, `${'A'.repeat(150)}…`);

    const s2 = await runNode(HOOK_PATH, [], {
      env,
      stdin: JSON.stringify({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false, conversationId: convA, artifactDirectoryPath: blockingArt }),
    });
    assert.deepEqual(JSON.parse(s2.stdout), { decision: '' }, 'second Stop on unwritable artifact dir must deduplicate via fallback');

    inboxHasMore = false;
    const mA = await runNode(HOOK_PATH, [], {
      env,
      stdin: JSON.stringify({ hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convA }),
    });
    const mB = await runNode(HOOK_PATH, [], {
      env,
      stdin: JSON.stringify({ hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convB }),
    });
    assert.equal(JSON.parse(mA.stdout).injectSteps.length, 1);
    assert.equal(JSON.parse(mB.stdout).injectSteps.length, 1);

    for (const patch of [{ fullyIdle: false, continuationActive: false }, { fullyIdle: true, continuationActive: true }]) {
      const p = await runNode(HOOK_PATH, [], {
        env,
        stdin: JSON.stringify({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', conversationId: convB, ...patch }),
      });
      assert.deepEqual(JSON.parse(p.stdout), { decision: '' });
    }

    // Corrupted local-config.json / mcp_config.json must make CLI/setup fail without echoing raw file contents,
    // and Hook pass silently without querying /me or /inbox on default slot.
    const brokenRoot = join(workDir, 'broken-root');
    mkdirSync(brokenRoot, { recursive: true });
    writeFileSync(join(brokenRoot, 'local-config.json'), '{broken:"TESTMARK_LOCAL_SECRET"', 'utf8');
    writeFileSync(join(brokenRoot, 'mcp_config.json'), '{broken:"TESTMARK_MCP_SECRET"', 'utf8');
    prepSlot('antigravity-agent');
    const beforeMeHits = meHitCount;
    const beforeInboxHits = inboxHitCount;
    const cliBroken = await runNode(CLI_PATH, ['status'], {
      env: { FOXHUB_AGY_ROOT: brokenRoot, FOXHUB_URL: baseUrl, FOXHUB_CREDENTIAL_DIR: credDir },
    });
    assert.notEqual(cliBroken.code, 0);
    assert.ok(!cliBroken.stderr.includes('TESTMARK_LOCAL_SECRET') && !cliBroken.stdout.includes('TESTMARK_LOCAL_SECRET'));

    const setupBroken = await runNode(SETUP_PATH, ['init', '--slot=two'], {
      env: { FOXHUB_AGY_ROOT: brokenRoot, FOXHUB_URL: baseUrl },
    });
    assert.notEqual(setupBroken.code, 0);
    assert.ok(
      !setupBroken.stderr.includes('TESTMARK_LOCAL_SECRET') &&
      !setupBroken.stderr.includes('TESTMARK_MCP_SECRET') &&
      !setupBroken.stdout.includes('TESTMARK_LOCAL_SECRET') &&
      !setupBroken.stdout.includes('TESTMARK_MCP_SECRET')
    );

    const hookBroken = await runNode(HOOK_PATH, [], {
      env: { FOXHUB_AGY_ROOT: brokenRoot, FOXHUB_URL: baseUrl, FOXHUB_CREDENTIAL_DIR: credDir },
      stdin: JSON.stringify({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: convB }),
    });
    assert.equal(hookBroken.code, 0);
    assert.deepEqual(JSON.parse(hookBroken.stdout), { decision: '' });
    assert.equal(meHitCount, beforeMeHits);
    assert.equal(inboxHitCount, beforeInboxHits);

    // Real network fail-open with valid credential.
    const dead = await runNode(HOOK_PATH, [], {
      env: { FOXHUB_URL: 'http://127.0.0.1:1', FOXHUB_SLOT: 'dead-slot', FOXHUB_TOKEN: secretToken },
      stdin: JSON.stringify({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: convA }),
    });
    assert.equal(dead.code, 0);
    assert.deepEqual(JSON.parse(dead.stdout), { decision: '' });
  });

  it('validates setup init atomicity, FOXHUB_TOKEN conflicts, strict boolean flags, and preserves other MCP servers', async () => {
    const fakePluginRoot = join(workDir, 'plugin-copy');
    const fakeFoxHubAgent = join(workDir, 'FoxHub', 'agent.mjs');
    mkdirSync(fakePluginRoot, { recursive: true });
    mkdirSync(resolve(fakeFoxHubAgent, '..'), { recursive: true });
    writeFileSync(fakeFoxHubAgent, '// mock', 'utf8');

    // Non-existent --foxhub-agent must fail without writing config files.
    const missingRes = await runNode(SETUP_PATH, ['init', `--url=${baseUrl}`, '--slot=bad', `--foxhub-agent=${join(workDir, 'missing.mjs')}`], {
      env: { FOXHUB_AGY_ROOT: fakePluginRoot },
    });
    assert.notEqual(missingRes.code, 0);
    assert.equal(existsSync(join(fakePluginRoot, 'local-config.json')), false);

    // Pre-existing MCP server entry must be preserved.
    const mcpFile = join(fakePluginRoot, 'mcp_config.json');
    const localFile = join(fakePluginRoot, 'local-config.json');
    writeFileSync(mcpFile, JSON.stringify({
      mcpServers: { other: { command: 'npx', args: ['other-mcp'] } },
    }), 'utf8');

    const res1 = await runNode(SETUP_PATH, ['init', `--url=${baseUrl}`, '--slot=one', `--foxhub-agent=${fakeFoxHubAgent}`], {
      env: { FOXHUB_AGY_ROOT: fakePluginRoot },
    });
    assert.equal(res1.code, 0, res1.stderr);
    const out1 = JSON.parse(res1.stdout);
    assert.ok(!JSON.stringify(out1.next_steps).includes('regex:'));

    // --force=false keeps slot; space-separated --force false / --force 0 reject without modifying slot.
    const resKeep = await runNode(SETUP_PATH, ['init', '--force=false'], { env: { FOXHUB_AGY_ROOT: fakePluginRoot } });
    assert.equal(resKeep.code, 0, resKeep.stderr);
    assert.equal(JSON.parse(readFileSync(localFile, 'utf8')).slot, 'one');

    for (const badInit of [['init', '--force', 'false'], ['init', '--force', '0']]) {
      const rBad = await runNode(SETUP_PATH, badInit, { env: { FOXHUB_AGY_ROOT: fakePluginRoot } });
      assert.notEqual(rBad.code, 0);
      assert.equal(JSON.parse(readFileSync(localFile, 'utf8')).slot, 'one');
    }

    // Read-only mcp_config.json failure during init must roll back local-config.json to 'one'.
    const origLocal = readFileSync(localFile, 'utf8');
    const origMcp = readFileSync(mcpFile, 'utf8');
    chmodSync(mcpFile, 0o444);
    try {
      const roFail = await runNode(SETUP_PATH, ['init', '--slot=two'], { env: { FOXHUB_AGY_ROOT: fakePluginRoot } });
      assert.notEqual(roFail.code, 0, 'init must fail when mcp_config.json is read-only');
      assert.equal(readFileSync(localFile, 'utf8'), origLocal, 'local-config.json must be rolled back');
      assert.equal(readFileSync(mcpFile, 'utf8'), origMcp, 'mcp_config.json must remain unchanged');
    } finally {
      chmodSync(mcpFile, 0o666);
    }

    // Normal slot switch updates both files and keeps other MCP servers.
    const res2 = await runNode(SETUP_PATH, ['init', '--slot=two'], { env: { FOXHUB_AGY_ROOT: fakePluginRoot } });
    assert.equal(res2.code, 0, res2.stderr);
    assert.equal(JSON.parse(readFileSync(localFile, 'utf8')).slot, 'two');
    const mcpAfter = JSON.parse(readFileSync(mcpFile, 'utf8'));
    assert.equal(mcpAfter.mcpServers.foxhub.env.FOXHUB_SLOT, 'two');
    assert.deepEqual(mcpAfter.mcpServers.other, { command: 'npx', args: ['other-mcp'] });

    // Explicit FOXHUB_TOKEN in mcp_config.json must block changing slot/url without echoing the token.
    const explicitSecret = randomBytes(32).toString('hex');
    mcpAfter.mcpServers.foxhub.env.FOXHUB_TOKEN = explicitSecret;
    writeFileSync(mcpFile, JSON.stringify(mcpAfter, null, 2), 'utf8');
    const localBeforeTok = readFileSync(localFile, 'utf8');
    const mcpBeforeTok = readFileSync(mcpFile, 'utf8');
    const tokConflict = await runNode(SETUP_PATH, ['init', '--slot=three'], { env: { FOXHUB_AGY_ROOT: fakePluginRoot } });
    assert.notEqual(tokConflict.code, 0);
    assert.ok(!tokConflict.stderr.includes(explicitSecret) && !tokConflict.stdout.includes(explicitSecret));
    assert.equal(readFileSync(localFile, 'utf8'), localBeforeTok);
    assert.equal(readFileSync(mcpFile, 'utf8'), mcpBeforeTok);

    // Partial write / ENOSPC during staged write must keep both original files intact and leave zero temp files.
    const origLocalBytes = readFileSync(localFile);
    const origMcpBytes = readFileSync(mcpFile);
    assert.throws(
      () => writeFilesAtomically(
        [
          { file: localFile, content: '{"url":"http://127.0.0.1:43132","slot":"three"}\n', mode: 0o600 },
          { file: mcpFile, content: '{"mcpServers":{}}\n', mode: 0o600 },
        ],
        {
          writeImpl(fd, content, meta) {
            if (meta.index === 1) {
              writeFileSync(fd, '{"partial":', 'utf8');
              throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
            }
            writeFileSync(fd, content, 'utf8');
          },
        }
      ),
      { code: 'ENOSPC' }
    );
    assert.deepEqual(readFileSync(localFile), origLocalBytes);
    assert.deepEqual(readFileSync(mcpFile), origMcpBytes);
    const leftoverTmps = readdirSync(fakePluginRoot).filter(n => n.includes('.tmp-'));
    assert.deepEqual(leftoverTmps, [], 'staged write failure must leave zero temp files');
  });

  it('persists local history on read/wait/send, paginates history, and respects FOXHUB_HISTORY_LIMIT=0', async () => {
    const env = prepSlot('unit-slot-history');
    const histDir = join(workDir, 'hist-cache');
    const envWithHist = { ...env, FOXHUB_HISTORY_DIR: histDir };

    inboxMessages = [
      { seq: 1, sender: 'owner', body: 'first', scope_session: scopeId },
      { seq: 2, sender: 'codex', body: 'second', scope_session: scopeId },
    ];
    inboxHasMore = false;
    const readRes = await runNode(CLI_PATH, ['read', `--scope=${scopeId}`], { env: envWithHist });
    assert.equal(readRes.code, 0, readRes.stderr);

    waitDelayMessages = [{ seq: 3, sender: 'codex', body: 'via-wait', scope_session: scopeId }];
    inboxMessages = [];
    const waitRes = await runNode(CLI_PATH, ['wait', '--timeout=3', `--scope=${scopeId}`], { env: envWithHist });
    assert.equal(waitRes.code, 0, waitRes.stderr);

    const sendRes = await runNode(CLI_PATH, ['send', 'reply-text', `--scope=${scopeId}`, '--mentions=codex', '--key=hist-send-1'], { env: envWithHist });
    assert.equal(sendRes.code, 0, sendRes.stderr);

    const page1 = await runNode(CLI_PATH, ['history', `--scope=${scopeId}`, '--limit=2'], { env: envWithHist });
    assert.equal(page1.code, 0, page1.stderr);
    const p1 = JSON.parse(page1.stdout);
    assert.equal(p1.has_more, true);
    assert.equal(p1.messages.length, 2);
    assert.ok(p1.messages[1].seq > p1.messages[0].seq);

    const page2 = await runNode(CLI_PATH, ['history', `--scope=${scopeId}`, `--before=${p1.messages[0].seq}`, '--limit=5'], { env: envWithHist });
    assert.equal(page2.code, 0, page2.stderr);
    const p2 = JSON.parse(page2.stdout);
    assert.equal(p2.has_more, false);
    assert.deepEqual(p2.messages.map(m => m.seq), [1, 2]);

    const disabledDir = join(workDir, 'hist-disabled');
    inboxMessages = [{ seq: 50, sender: 'owner', body: 'no-cache', scope_session: scopeId }];
    const disRead = await runNode(CLI_PATH, ['read', `--scope=${scopeId}`], {
      env: { ...env, FOXHUB_HISTORY_DIR: disabledDir, FOXHUB_HISTORY_LIMIT: '0' },
    });
    assert.equal(disRead.code, 0, disRead.stderr);
    assert.equal(existsSync(disabledDir), false);
  });

  it('bridges Antigravity ConversationService in projects command for list_projects and idempotent create_session', async () => {
    const env = prepSlot('unit-slot-projects');
    const agyCreations = [];
    const agyServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        return res.end(JSON.stringify({
          conversations: [
            { id: 'conv-top-1', metadata: { projectId: 'proj-alpha' }, annotations: { title: 'Main Chat' } },
            { id: 'conv-sub-1', metadata: { projectId: 'proj-alpha', parentConversationId: 'conv-top-1' }, annotations: { title: 'Subagent' } },
          ],
        }));
      }
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        agyCreations.push(body);
        return res.end(JSON.stringify({ conversation: { id: `conv-created-${agyCreations.length}` } }));
      }
      res.end('{}');
    });
    await new Promise(ok => agyServer.listen(0, '127.0.0.1', ok));
    try {
      const addr = `127.0.0.1:${agyServer.address().port}`;
      const stateFile = join(workDir, 'project-creations.json');
      projectTasks = [
        { task_id: 't-list', type: 'list_projects' },
        { task_id: 't-create-1', type: 'create_session', project_id: 'proj-alpha', title: 'Group Alpha', group_id: groupId, scope_session: scopeId, idempotency_key: 'idem-proj-1' },
        { task_id: 't-create-2', type: 'create_session', project_id: 'proj-alpha', title: 'Group Alpha', group_id: groupId, scope_session: scopeId, idempotency_key: 'idem-proj-1' },
      ];
      projectResults = [];

      const res = await runNode(CLI_PATH, ['projects', '--timeout=1', '--project-name=AlphaProject'], {
        env: {
          ...env,
          ANTIGRAVITY_LS_ADDRESS: addr,
          ANTIGRAVITY_CSRF_TOKEN: 'unit-csrf',
          ANTIGRAVITY_PROJECT_ID: 'proj-alpha',
          FOXHUB_PROJECT_STATE_FILE: stateFile,
        },
      });
      assert.equal(res.code, 0, res.stderr);
      assert.equal(projectResults.length, 3);
      const listed = projectResults[0];
      assert.equal(listed.task_id, 't-list');
      assert.equal(listed.projects.length, 1);
      assert.equal(listed.projects[0].name, 'AlphaProject');
      assert.deepEqual(listed.projects[0].sessions.map(s => s.session_id), ['conv-top-1']);
      assert.equal(projectResults[1].session_id, 'conv-created-1');
      assert.equal(projectResults[2].session_id, 'conv-created-1');
      assert.equal(agyCreations.length, 1, 'duplicate idempotency_key must not call CreateConversation twice');
    } finally {
      await new Promise(ok => agyServer.close(ok));
    }
  });
});
