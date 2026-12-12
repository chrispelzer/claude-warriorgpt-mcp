// The Asks: header (asks.mjs): the parse, and start_opencode_job and start_warriorgpt_job refusing a brief without one.
// Nothing here reaches WarriorGPT: the server runs with test/mock-fetch.mjs and the worker is test/fake-opencode.mjs.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAsks, resolveAsks, asksLine, asksFields } from '../asks.mjs';
import { UsageError } from '../ask.mjs';

// A check sandbox may set GIT_DIR (Ask-Checked does, for read-only git); these tests make scratch repos, so they drop it.
for (const v of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete process.env[v];

const here = fileURLToPath(new URL('.', import.meta.url));
const SERVER = resolve(here, '../warriorgpt-mcp.mjs');
const MOCK = pathToFileURL(join(here, 'mock-fetch.mjs')).href;
const FAKE = join(here, 'fake-opencode.mjs');
const GIT_ENV = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };

let dir, repo, plain;
const children = [];
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } }).trim();
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'warriorgpt-ocmcp-test-'));
    mkdirSync(join(dir, 'config', 'opencode'), { recursive: true });
    repo = join(dir, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(repo, 'one.txt'), 'start\n');
    writeFileSync(join(repo, 'check.mjs'), "import { readFileSync } from 'node:fs';\n" +
        "if (!readFileSync(new URL('./one.txt', import.meta.url), 'utf8').includes('good')) process.exit(1);\n");
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    plain = join(dir, 'plain');
    mkdirSync(plain);
    writeFileSync(join(plain, 'one.txt'), 'start\n');
    writeFileSync(join(plain, 'check.mjs'), readFileSync(join(repo, 'check.mjs')));
});
afterEach(() => {
    for (const c of children.splice(0)) if (c.exitCode === null) c.kill();
});


// The server as a long-lived child. It runs with the fetch mock preloaded, and the delegate it starts inherits that.
function server(env = {}) {
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    // The delegate it starts probes the model with one streamed request, which needs a reply to stream.
    if (!existsSync(join(dir, 'replies.json'))) writeFileSync(join(dir, 'replies.json'), JSON.stringify(['ok']));
    const child = spawn(process.execPath, ['--import', MOCK, SERVER], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: join(dir, 'config'),
            WARRIORGPT_API_KEY: 'test-key', CLAUDE_CODE_SESSION_ID: 'test', MOCK_REPLIES: join(dir, 'replies.json'),
            MOCK_STREAM: '1', WARRIORGPT_RETRY_BASE_MS: '1', WARRIORGPT_OPENCODE: FAKE, FAKE_OC_LOG: join(dir, 'oc.json'),
            FAKE_OC: 'done', FAKE_OC_COMMIT: '1', ...GIT_ENV, ...env },
    });
    children.push(child);
    const waiting = new Map();
    createInterface({ input: child.stdout }).on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.id === undefined) return;
        waiting.get(msg.id)?.(msg);
        waiting.delete(msg.id);
    });
    let id = 0;
    const tool = (name, args) => new Promise((done) => {
        const n = ++id;
        waiting.set(n, (msg) => done(msg.result ? { ...msg.result, text: msg.result.content[0].text } : { rpcError: msg.error, text: '' }));
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    });
    const list = () => new Promise((done) => {
        const n = ++id;
        waiting.set(n, (msg) => done(msg.result.tools));
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/list' }) + '\n');
    });
    const close = () => new Promise((done) => {
        child.on('close', (code) => done(code));
        child.stdin.end();
    });
    return { tool, list, close };
}

const AID = 'ask-20261211-2350-abc123';
const AID2 = 'ask-20261211-2351-def_456';
const ocLog = () => JSON.parse(readFileSync(join(dir, 'oc.json'), 'utf8'));
const block = (path, body) => `=== FILE: ${path} ===\n${body}\n=== END FILE ===`;
const edit = (search, replace) => `<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`;
const result = async (s, job_id) => {
    const st = await s.tool('get_warriorgpt_job_status', { job_id, wait_s: 30 });
    assert.match(st.structuredContent.state, /^(done|failed|cancelled)$/, st.text);
    return s.tool('get_warriorgpt_job_result', { job_id });
};
const FIELDS = ['asks', 'asks_state', 'asks_why', 'no_ask'];
const fieldsOf = (sc) => Object.fromEntries(FIELDS.map((k) => [k, sc[k]]));

test('parseAsks: ids, none with a reason, and what counts as missing', () => {
    assert.deepEqual(parseAsks(`# Brief\nAsks: ${AID}, ${AID2}\n`), { asks: [AID, AID2], state: 'linked', why: '', line: 2 });
    assert.deepEqual(parseAsks(`Asks: ${AID} ${AID2},${AID}`).asks, [AID, AID2], 'split by spaces or commas, each id once');
    assert.deepEqual(parseAsks('Asks: ask-20261211-2350-abc, ask-20261211-2350-ABC').asks.length, 2, 'case counts');
    assert.deepEqual(parseAsks("  Asks: none (lead's own cleanup)  "), { asks: [], state: 'none-given', why: "lead's own cleanup", line: 1 });
    for (const t of ['Asks:', 'Asks: none', 'Asks: none ()', 'Asks: none (  )', 'Asks: soon', '', 'no header here']) {
        assert.equal(parseAsks(t).state, 'missing', JSON.stringify(t));
    }
    assert.equal(parseAsks('Asks: none').line, 1, 'the line is reported even when the header names nothing');
    assert.equal(parseAsks(`Note: Asks: ${AID}`).state, 'missing', 'the line must start with Asks:');
    assert.equal(parseAsks(`asks: ${AID}`).state, 'missing', 'the word is case sensitive');
    assert.equal(parseAsks('Asks: ask-2026121-2350-x, ask-20261211-235-x').state, 'missing', 'the id shape is exact');
    assert.equal(parseAsks('Asks: ask-٢٠٢٦١٢١١-2350-x').state, 'missing', 'ASCII digits only');
});

test('parseAsks: the first 40 lines, the first header, a byte order mark and CRLF', () => {
    const filler = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n');
    assert.equal(parseAsks(`${filler(39)}\nAsks: ${AID}`).line, 40);
    assert.equal(parseAsks(`${filler(40)}\nAsks: ${AID}`).state, 'missing', 'line 41 is too late');
    assert.deepEqual(parseAsks(`Asks: none (first)\nAsks: ${AID}`).state, 'none-given', 'the first header wins');
    assert.equal(parseAsks(`Asks:\nAsks: ${AID}`).state, 'missing', 'an empty first header is not skipped');
    assert.deepEqual(parseAsks(`﻿Asks: ${AID}`).asks, [AID]);
    assert.deepEqual(parseAsks(`# t\r\n\r\nAsks: ${AID}\r\nbody`), { asks: [AID], state: 'linked', why: '', line: 3 });
    assert.deepEqual(parseAsks(`# t\rAsks: ${AID}`).asks, [AID]);
});

test('resolveAsks: the brief, then each instruction file; no header needs no_ask', () => {
    const f1 = join(dir, 'plain.md');
    const f2 = join(dir, 'brief.md');
    writeFileSync(f1, '# just a reference\n');
    writeFileSync(f2, `# the real brief\nAsks: ${AID}\n`);
    assert.deepEqual(asksFields(resolveAsks({ brief: `Asks: ${AID2}`, instructions: [f2] })),
        { asks: [AID2], asks_state: 'linked', asks_why: null, no_ask: null });
    assert.deepEqual(asksFields(resolveAsks({ brief: 'Read the file.', instructions: [f1, join(dir, 'gone.md'), f2] })),
        { asks: [AID], asks_state: 'linked', asks_why: null, no_ask: null });
    assert.throws(() => resolveAsks({ brief: 'Read the file.', instructions: [f1] }), (e) => e instanceof UsageError
        && e.message.includes("no 'Asks:' line in its first 40 lines") && e.message.includes("'Asks: none (why)'") && e.message.includes('no_ask'));
    assert.throws(() => resolveAsks({ brief: 'Asks: none' }), /its 'Asks:' line \(line 1\) names no ask id and no 'none \(why\)' reason/);
    assert.throws(() => resolveAsks({ brief: 'x', noAsk: '  ' }), /no_ask needs a reason/);
    assert.throws(() => resolveAsks({ brief: 'x', noAsk: 7 }), /no_ask must be a string/);
    const r = resolveAsks({ brief: 'x', noAsk: ' lead\nown  cleanup ' });
    assert.deepEqual(asksFields(r), { asks: [], asks_state: 'none-given', asks_why: 'lead own cleanup', no_ask: 'lead own cleanup' });
    assert.equal(r.header, 'Asks: none (lead own cleanup)');
    // The brief's own line wins over no_ask, and no_ask is still recorded.
    assert.deepEqual(asksFields(resolveAsks({ brief: `Asks: none (why)`, noAsk: 'other' })),
        { asks: [], asks_state: 'none-given', asks_why: 'why', no_ask: 'other' });
    assert.equal(asksLine({ asks: [AID, AID2], asks_state: 'linked' }), `Asks: ${AID}, ${AID2}`);
    assert.equal(asksLine({ asks: [], asks_state: 'none-given', asks_why: 'why' }), 'Asks: none (why)');
    assert.equal(asksLine(undefined), '');
});

test('start_opencode_job refuses a brief without an Asks line, before any worker starts', async () => {
    const s = server();
    const res = await s.tool('start_opencode_job', { brief: 'Add new.txt.', dir: repo });
    assert.equal(res.isError, true);
    assert.match(res.text, /the brief must name the ask it answers and it has no 'Asks:' line in its first 40 lines/);
    assert.match(res.text, /add 'Asks: ask-YYYYMMDD-HHMM-NNNN\[, \.\.\.\]' or 'Asks: none \(why\)', or pass no_ask "reason"/);
    assert.equal(res.structuredContent, undefined, 'no job was made');
    const late = await s.tool('start_opencode_job', { brief: `${'x\n'.repeat(40)}Asks: ${AID}`, dir: repo });
    assert.equal(late.isError, true, 'a header past line 40 does not count');
    const empty = await s.tool('start_opencode_job', { brief: 'x', dir: repo, no_ask: ' ' });
    assert.match(empty.text, /no_ask needs a reason/);
    assert.equal((await s.tool('get_warriorgpt_job_status', {})).structuredContent.jobs.length, 0);
    assert.equal(existsSync(join(dir, 'oc.json')), false);
    await s.close();
});

test('start_opencode_job records the ask ids the brief names', async () => {
    const s = server();
    const started = await s.tool('start_opencode_job', { brief: `# Task\nAsks: ${AID}, ${AID2}\n\nAdd new.txt.`, dir: repo, name: 'oc-asks' });
    assert.equal(started.isError, undefined, started.text);
    const res = await result(s, started.structuredContent.job_id);
    assert.equal(res.structuredContent.ok, true, res.text);
    assert.deepEqual(fieldsOf(res.structuredContent), { asks: [AID, AID2], asks_state: 'linked', asks_why: null, no_ask: null });
    assert.match(ocLog().brief, new RegExp(`Asks: ${AID}, ${AID2}`), 'the worker copy of the brief keeps the line');
    await s.close();
});

test('start_opencode_job accepts "Asks: none (why)", an instruction file, and no_ask', async () => {
    const s = server();
    const none = await result(s, (await s.tool('start_opencode_job', { brief: 'Asks: none (records cleanup)\nAdd new.txt.', dir: repo, name: 'oc-none' })).structuredContent.job_id);
    assert.deepEqual(fieldsOf(none.structuredContent), { asks: [], asks_state: 'none-given', asks_why: 'records cleanup', no_ask: null });

    const file = join(dir, 'brief.md');
    writeFileSync(file, `# Brief\nAsks: ${AID}\nAdd new.txt.\n`);
    const viaFile = await result(s, (await s.tool('start_opencode_job', { brief: 'Do what the brief file says.', dir: repo,
        name: 'oc-file', instructions: [file] })).structuredContent.job_id);
    assert.deepEqual(fieldsOf(viaFile.structuredContent), { asks: [AID], asks_state: 'linked', asks_why: null, no_ask: null });

    const noAsk = await result(s, (await s.tool('start_opencode_job', { brief: 'Add new.txt.', dir: repo, name: 'oc-noask',
        no_ask: 'one-off tidy' })).structuredContent.job_id);
    assert.deepEqual(fieldsOf(noAsk.structuredContent), { asks: [], asks_state: 'none-given', asks_why: 'one-off tidy', no_ask: 'one-off tidy' });
    assert.match(ocLog().brief, /Asks: none \(one-off tidy\)/, 'the worker copy of the brief carries the reason as its header');
    await s.close();
});

test('a reply to a running task needs no Asks line', async () => {
    const s = server({ FAKE_OC: 'ask' });
    const first = await result(s, (await s.tool('start_opencode_job', { brief: 'x', dir: repo, name: 'oc-r', no_ask: 'test' })).structuredContent.job_id);
    assert.equal(first.structuredContent.needs_input, true);
    await s.close();
    const s2 = server({ FAKE_OC: 'done' });
    const again = await s2.tool('start_opencode_job', { name: 'oc-r', dir: repo, reply: 'a' });
    assert.equal(again.isError, undefined, again.text);
    await s2.close();
});

test('start_warriorgpt_job refuses a prompt without an Asks line, and records the ids it names', async () => {
    const one = join(repo, 'one.txt');
    const s = server();
    const bad = await s.tool('start_warriorgpt_job', { prompt: 'Make one.txt say good.', files: [one] });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /it has no 'Asks:' line in its first 40 lines/);
    assert.equal(bad.structuredContent, undefined, 'no job was made');

    writeFileSync(join(dir, 'replies.json'), JSON.stringify([block(one, edit('start', 'good'))]));
    const ok = await s.tool('start_warriorgpt_job', { prompt: `Asks: ${AID}\nMake one.txt say good.`, files: [one],
        check: `"${process.execPath}" check.mjs`, cwd: repo, loop: false, max_attempts: 1, parallel: 1, loop_lane: false });
    assert.equal(ok.isError, undefined, ok.text);
    const res = await result(s, ok.structuredContent.job_id);
    assert.equal(res.isError, undefined, res.text);
    assert.deepEqual(fieldsOf(res.structuredContent), { asks: [AID], asks_state: 'linked', asks_why: null, no_ask: null });
    await s.close();
});

test('start_warriorgpt_job: no_ask is recorded, and the OpenCode fallback brief carries the Asks line', async () => {
    const one = join(repo, 'one.txt');
    writeFileSync(join(dir, 'replies.json'), JSON.stringify([block(one, edit('start', 'bad'))]));
    const s = server();
    const args = { files: [one], check: `"${process.execPath}" check.mjs`, cwd: repo, loop: false, max_attempts: 1, parallel: 1, loop_lane: false };
    const res = await result(s, (await s.tool('start_warriorgpt_job', { ...args, prompt: 'Make one.txt say good.', no_ask: 'fixture' })).structuredContent.job_id);
    assert.equal(res.structuredContent.fallback, 'opencode');
    assert.deepEqual(fieldsOf(res.structuredContent), { asks: [], asks_state: 'none-given', asks_why: 'fixture', no_ask: 'fixture' });
    assert.match(ocLog().brief, /^Asks: none \(fixture\)$/m);

    const linked = await result(s, (await s.tool('start_warriorgpt_job', { ...args, prompt: `Asks: ${AID}\nMake one.txt say good.` })).structuredContent.job_id);
    assert.deepEqual(fieldsOf(linked.structuredContent), { asks: [AID], asks_state: 'linked', asks_why: null, no_ask: null });
    assert.match(ocLog().brief, new RegExp(`^Asks: ${AID}$`, 'm'));
    await s.close();
});

test('the job state file carries the four fields, and a caller cannot set them', async () => {
    const jobsDir = join(dir, 'jobstate');
    const s = server({ WARRIORGPT_JOBS_DIR: jobsDir });
    const started = await s.tool('start_opencode_job', { brief: `Asks: ${AID}\nAdd new.txt.`, dir: repo, name: 'oc-state',
        _asks: { asks: ['ask-19990101-0000-forged'], asks_state: 'linked' } });
    const res = await result(s, started.structuredContent.job_id);
    assert.deepEqual(fieldsOf(res.structuredContent), { asks: [AID], asks_state: 'linked', asks_why: null, no_ask: null });
    const state = JSON.parse(readFileSync(join(jobsDir, `${started.structuredContent.job_id}.json`), 'utf8'));
    assert.deepEqual(fieldsOf(state), { asks: [AID], asks_state: 'linked', asks_why: null, no_ask: null });
    await s.close();
});

test('both start tools list no_ask', async () => {
    const s = server();
    const tools = await s.list();
    for (const name of ['start_warriorgpt_job', 'start_opencode_job']) {
        const t = tools.find((x) => x.name === name);
        assert.equal(t.inputSchema.properties.no_ask.type, 'string', name);
    }
    assert.equal(tools.find((x) => x.name === 'ask_warriorgpt').inputSchema.properties.no_ask, undefined);
    await s.close();
});
