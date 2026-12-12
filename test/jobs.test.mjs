// Checked tasks as background jobs: start returns at once, status and result are polled, cancel restores the files.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createJobs, track, workerOf, STATE_SWEEP_MS } from '../jobs.mjs';
import { CancelledError } from '../ask.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const SERVER = resolve(here, '../warriorgpt-mcp.mjs');
const MOCK = pathToFileURL(join(here, 'mock-fetch.mjs')).href;

let dir;
const children = [];
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'warriorgpt-jobs-test-'));
});
// A test that failed half way must not leave its server running (it would hold the test run open).
afterEach(() => {
    for (const c of children.splice(0)) if (c.exitCode === null) c.kill();
});

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

// A run that waits for its gate, logs a step, and honours the signal as runAsk does.
function fakeRun() {
    const gates = [];
    const run = (args, { signal, onLog }) => new Promise((done, fail) => {
        onLog('=== 1 parallel first attempt\n--- attempt 1: reply (10 in / 20 out)');
        onLog('[loop] --- fix step 3 of 30: (1 in / 2 out)');
        signal.addEventListener('abort', () => fail(new CancelledError('cancelled')), { once: true });
        gates.push(() => done({ ok: true, text: `did ${args.prompt}`, attempts: 1, usage: {}, files: [] }));
    });
    return { run, open: () => gates.shift()() };
}

test('jobs: start runs at once, progress comes from the log, the result is kept', async () => {
    const { run, open } = fakeRun();
    const jobs = createJobs({ run, maxRunning: 2 });
    const job = jobs.start({ prompt: 'a' });
    await pause(0);
    assert.equal(job.state, 'running');
    assert.deepEqual(job.progress, { replies: 1, step: 'loop lane fix step 3 of 30', retries: 0, phase: '1 parallel first attempt', next_retry: null });
    assert.ok(job.log.includes('--- attempt 1: reply (10 in / 20 out)'));
    open();
    await jobs.wait(job, 1000);
    assert.equal(job.state, 'done');
    assert.equal(job.result.text, 'did a');
    assert.equal(jobs.get(job.id), job);
});

test('jobs: past maxRunning they queue, and start in turn', async () => {
    const { run, open } = fakeRun();
    const jobs = createJobs({ run, maxRunning: 1 });
    const a = jobs.start({ prompt: 'a' });
    const b = jobs.start({ prompt: 'b' });
    await pause(0);
    assert.deepEqual([a.state, b.state], ['running', 'queued']);
    open();
    await jobs.wait(a, 1000);
    await pause(0);
    assert.equal(b.state, 'running');
    open();
    await jobs.wait(b, 1000);
    assert.equal(b.result.text, 'did b');
});

test('jobs: cancel stops a running job through its signal, and drops a queued one', async () => {
    const { run } = fakeRun();
    const jobs = createJobs({ run, maxRunning: 1 });
    const a = jobs.start({ prompt: 'a' });
    const b = jobs.start({ prompt: 'b' });
    await pause(0);
    jobs.cancel(b);
    assert.equal(b.state, 'cancelled');
    jobs.cancel(a);
    await jobs.wait(a, 1000);
    assert.equal(a.state, 'cancelled');
    assert.ok(a.error instanceof CancelledError);
});

test('jobs: a run that throws is failed; finished jobs are dropped after keepMs', async () => {
    let t = 1000;
    const jobs = createJobs({ run: async () => { throw new Error('boom'); }, keepMs: 500, now: () => t });
    const job = jobs.start({ prompt: 'a' });
    await jobs.wait(job, 1000);
    assert.equal(job.state, 'failed');
    assert.equal(job.error.message, 'boom');
    t += 499;
    assert.equal(jobs.get(job.id), job);
    t += 2;
    assert.equal(jobs.get(job.id), null);
});

test('jobs: a job sharing a file with a running or earlier job waits for it; others go ahead', async () => {
    const gates = new Map();
    const run = (args) => new Promise((done) => gates.set(args.prompt, () => done({ ok: true, text: args.prompt })));
    const jobs = createJobs({ run, maxRunning: 4 });
    const a = jobs.start({ prompt: 'a', files: ['/t/x.js'] });
    const b = jobs.start({ prompt: 'b', files: ['/t/y.js', '/t/sub/../x.js'] });
    const c = jobs.start({ prompt: 'c', files: ['/t/z.js'] });
    const d = jobs.start({ prompt: 'd', output_file: '/t/y.js' });
    await pause(0);
    assert.deepEqual([a, b, c, d].map((j) => j.state), ['running', 'queued', 'running', 'queued']);
    assert.equal(b.blockedBy, a.id);
    assert.equal(d.blockedBy, b.id, 'd waits behind b, which came first');
    gates.get('a')();
    await jobs.wait(a, 1000);
    await pause(0);
    assert.deepEqual([b.state, d.state], ['running', 'queued']);
    gates.get('b')();
    await jobs.wait(b, 1000);
    await pause(0);
    assert.equal(d.state, 'running');
});

test('jobs: cancelAll resolves once every running job has unwound', async () => {
    let unwound = 0;
    const run = (args, { signal }) => new Promise((done, fail) => signal.addEventListener('abort', () => setTimeout(() => {
        unwound++;
        fail(new CancelledError('cancelled'));
    }, 50), { once: true }));
    const jobs = createJobs({ run, maxRunning: 2 });
    jobs.start({ prompt: 'a', files: ['/t/a'] });
    jobs.start({ prompt: 'b', files: ['/t/b'] });
    jobs.start({ prompt: 'c', files: ['/t/c'] });
    await pause(0);
    await jobs.cancelAll();
    assert.equal(unwound, 2);
    assert.deepEqual(jobs.list().map((j) => j.state), ['cancelled', 'cancelled', 'cancelled']);
});

test('jobs: a retry line in the log becomes next_retry', () => {
    const p = { replies: 0, step: null, retries: 0, phase: null, next_retry: null };
    track(p, '--- [a1] WarriorGPT: 429 concurrency_limit_exceeded: Too many; retry 2 of 5 in 4.5 s', 1_000_000);
    assert.equal(p.retries, 1);
    assert.deepEqual(p.next_retry, { attempt: 2, of: 5, reason: '429 concurrency_limit_exceeded: Too many',
        at: new Date(1_004_500).toISOString() });
});

// These tests are about jobs, not about asks (test/asks.test.mjs is): every start gets a no_ask reason unless it has one.
const fixtureAsks = (name, args) => (/^start_/.test(name) && args && !args.reply && !('no_ask' in args) ? { ...args, no_ask: 'test fixture' } : args);

// The server as a long-lived child: requests go in one at a time, as a client sends them.
function server(env = {}) {
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const child = spawn(process.execPath, ['--import', MOCK, SERVER], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, WARRIORGPT_API_KEY: 'test-key',
            CLAUDE_CODE_SESSION_ID: 'test', MOCK_REPLIES: join(dir, 'replies.json'), MOCK_STREAM: '1',
            WARRIORGPT_RETRY_BASE_MS: '1', ...env },
    });
    children.push(child);
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const waiting = new Map();
    const notes = [];
    createInterface({ input: child.stdout }).on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.id === undefined) return notes.push(msg);
        waiting.get(msg.id)?.(msg);
        waiting.delete(msg.id);
    });
    let id = 0;
    const tool = (name, args, meta) => new Promise((done) => {
        const n = ++id;
        waiting.set(n, (msg) => done(msg.result ? { ...msg.result, text: msg.result.content[0].text } : { rpcError: msg.error, text: '' }));
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call',
            params: { name, arguments: fixtureAsks(name, args), ...(meta ? { _meta: meta } : {}) } }) + '\n');
    });
    const close = () => new Promise((done) => {
        child.on('close', (code) => done({ code, stderr }));
        child.stdin.end();
    });
    return { tool, close, notes, child, exited: () => new Promise((done) => child.on('close', (code, sig) => done({ code, sig, stderr }))) };
}

const block = (path, body) => `=== FILE: ${path} ===\n${body}\n=== END FILE ===`;
const edit = (search, replace) => `<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`;
function setup(replies) {
    const one = join(dir, 'one.txt');
    writeFileSync(one, 'start\n');
    writeFileSync(join(dir, 'check.mjs'), "import { readFileSync } from 'node:fs';\n" +
        "if (!readFileSync(new URL('./one.txt', import.meta.url), 'utf8').includes('good')) process.exit(1);\n");
    writeFileSync(join(dir, 'replies.json'), JSON.stringify(replies(one)));
    return { one, args: { prompt: 'Make one.txt say good.', files: [one], check: `"${process.execPath}" check.mjs`, cwd: dir,
        loop: false, max_attempts: 3 } };
}

test('server: the job tools are listed, and ask_warriorgpt points checked work at them', async () => {
    const list = await new Promise((done) => {
        const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'ignore'] });
        children.push(child);
        createInterface({ input: child.stdout }).once('line', (l) => { done(JSON.parse(l).result.tools); child.stdin.end(); });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
    });
    assert.deepEqual(list.map((t) => t.name), ['ask_warriorgpt', 'start_warriorgpt_job', 'get_warriorgpt_job_status',
        'get_warriorgpt_job_result', 'cancel_warriorgpt_job', 'start_opencode_job']);
    assert.match(list[0].description, /start_warriorgpt_job/);
    assert.match(list[2].description, /30 s/);
    // start_warriorgpt_job takes ask_warriorgpt's arguments plus opencode_fallback and no_ask.
    const { opencode_fallback, no_ask, ...jobProps } = list[1].inputSchema.properties;
    assert.ok(opencode_fallback);
    assert.ok(no_ask);
    assert.deepEqual({ ...list[1].inputSchema, properties: jobProps }, list[0].inputSchema);
});

test('server: start returns a job id at once; status shows progress; result has ask_warriorgpt\'s shape', async () => {
    const { one, args } = setup((one) => [block(one, edit('start', 'bad')), { content: block(one, edit('bad', 'good')), delay_ms: 600 }]);
    const s = server();
    const t0 = Date.now();
    const started = await s.tool('start_warriorgpt_job', args);
    assert.ok(Date.now() - t0 < 500, 'start does not wait for the run');
    const jobId = started.structuredContent.job_id;
    assert.match(jobId, /^wgpt-[0-9a-f]{8}$/);
    assert.match(started.text, /get_warriorgpt_job_status/);

    const early = await s.tool('get_warriorgpt_job_result', { job_id: jobId });
    assert.equal(early.isError, undefined);
    assert.match(early.text, /^Not finished yet/);

    await pause(300);
    const running = await s.tool('get_warriorgpt_job_status', { job_id: jobId });
    assert.equal(running.structuredContent.state, 'running');
    assert.equal(running.structuredContent.next_poll_s, 15);
    assert.ok(running.structuredContent.progress.replies >= 1);
    assert.ok(running.structuredContent.log_tail.some((l) => /attempt 1: check failed/.test(l)), running.text);

    const done = await s.tool('get_warriorgpt_job_status', { job_id: jobId, wait_s: 10 });
    assert.equal(done.structuredContent.state, 'done', done.text);
    assert.match(done.text, /get_warriorgpt_job_result/);
    const result = await s.tool('get_warriorgpt_job_result', { job_id: jobId });
    assert.equal(result.isError, undefined);
    assert.match(result.text, /check passed on attempt 2 of 3/);
    assert.equal(readFileSync(one, 'utf8'), 'good\n');

    const all = await s.tool('get_warriorgpt_job_status', {});
    assert.deepEqual(all.structuredContent.jobs.map((j) => [j.job_id, j.state]), [[jobId, 'done']]);
    assert.equal((await s.close()).code, 0);
});

test('server: cancel stops the run and restores the files', async () => {
    const { one, args } = setup((one) => [block(one, edit('start', 'bad')), { content: block(one, edit('bad', 'good')), delay_ms: 30_000 }]);
    const s = server();
    const { structuredContent: { job_id } } = await s.tool('start_warriorgpt_job', args);
    for (let i = 0; i < 50 && readFileSync(one, 'utf8') !== 'bad\n'; i++) await pause(50);
    assert.equal(readFileSync(one, 'utf8'), 'bad\n', 'attempt 1 was written');
    const t0 = Date.now();
    const cancelled = await s.tool('cancel_warriorgpt_job', { job_id });
    assert.equal(cancelled.structuredContent.state, 'cancelled', cancelled.text);
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(readFileSync(one, 'utf8'), 'start\n');
    const result = await s.tool('get_warriorgpt_job_result', { job_id });
    assert.equal(result.isError, true);
    assert.match(result.text, /cancelled; every file it could change is back/);
    assert.equal((await s.close()).code, 0);
});

test('server: cancel during the race stops every attempt and the loop lane at once', async () => {
    const { one, args } = setup((one) => [{ content: block(one, edit('start', 'good')), delay_ms: 30_000 }]);
    const s = server({ MOCK_REQUEST_LOG: join(dir, 'requests.jsonl'), MOCK_REQUEST: join(dir, 'request.json') });
    const { structuredContent: { job_id } } = await s.tool('start_warriorgpt_job', { ...args, loop: true, parallel: 2, loop_lane: true });
    const sent = () => { try { return readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').length; } catch { return 0; } };
    for (let i = 0; i < 100 && sent() < 3; i++) await pause(50);
    assert.equal(sent(), 3, 'two one-shot attempts and the loop lane are in flight');
    const t0 = Date.now();
    const cancelled = await s.tool('cancel_warriorgpt_job', { job_id });
    assert.equal(cancelled.structuredContent.state, 'cancelled', cancelled.text);
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(readFileSync(one, 'utf8'), 'start\n');
    assert.equal(sent(), 3, 'no new request after the cancel');
    assert.equal((await s.close()).code, 0);
});

test('server: bad arguments fail at start, and an unknown job is an error', async () => {
    const s = server();
    const bad = await s.tool('start_warriorgpt_job', { prompt: 'x', check: 'npm test' });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /check needs files/);
    const unknown = await s.tool('get_warriorgpt_job_status', { job_id: 'wgpt-00000000' });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /No job wgpt-00000000/);
    await s.close();
});

test('server: a job still running when the client goes away is cancelled and its files restored', async () => {
    const { one, args } = setup((one) => [block(one, edit('start', 'bad')), { content: block(one, edit('bad', 'good')), delay_ms: 30_000 }]);
    const s = server();
    await s.tool('start_warriorgpt_job', args);
    for (let i = 0; i < 50 && readFileSync(one, 'utf8') !== 'bad\n'; i++) await pause(50);
    assert.equal(readFileSync(one, 'utf8'), 'bad\n', 'attempt 1 was written');
    const t0 = Date.now();
    const { code } = await s.close();
    assert.equal(code, 0);
    assert.ok(Date.now() - t0 < 10_000);
    assert.equal(readFileSync(one, 'utf8'), 'start\n');
});

test('server: SIGTERM cancels running jobs and exits once their files are restored', { skip: process.platform === 'win32' && 'no SIGTERM handler on Windows' }, async () => {
    const { one, args } = setup((one) => [block(one, edit('start', 'bad')), { content: block(one, edit('bad', 'good')), delay_ms: 30_000 }]);
    const s = server();
    await s.tool('start_warriorgpt_job', args);
    for (let i = 0; i < 50 && readFileSync(one, 'utf8') !== 'bad\n'; i++) await pause(50);
    assert.equal(readFileSync(one, 'utf8'), 'bad\n', 'attempt 1 was written');
    const exited = s.exited();
    s.child.kill('SIGTERM');
    const { code } = await exited;
    assert.equal(code, 143);
    assert.equal(readFileSync(one, 'utf8'), 'start\n');
});

test('server: ask_warriorgpt with a progressToken sends notifications/progress as it goes', async () => {
    const { args } = setup((one) => [block(one, edit('start', 'bad')), block(one, edit('bad', 'good'))]);
    const s = server();
    const res = await s.tool('ask_warriorgpt', args, { progressToken: 'tok-1' });
    assert.match(res.text, /check passed on attempt 2 of 3/);
    const progress = s.notes.filter((n) => n.method === 'notifications/progress');
    assert.ok(progress.length >= 2, JSON.stringify(s.notes));
    assert.ok(progress.every((n) => n.params.progressToken === 'tok-1'));
    assert.deepEqual(progress.map((n) => n.params.progress), progress.map((_, i) => i + 1));
    assert.match(progress.at(-1).params.message, /2 one-shot replies/);
    const plain = await s.tool('ask_warriorgpt', { prompt: 'hi' });
    assert.equal(plain.isError, undefined);
    assert.equal(s.notes.filter((n) => n.method === 'notifications/progress').length, progress.length, 'no token, no notifications');
    await s.close();
});

test('server: an unknown tool lists the real ones', async () => {
    const s = server();
    const res = await s.tool('ask_warriorgpt_job', {});
    assert.match(res.rpcError.message, /Unknown tool ask_warriorgpt_job; the tools are ask_warriorgpt, start_warriorgpt_job, get_warriorgpt_job_status, get_warriorgpt_job_result, cancel_warriorgpt_job, start_opencode_job/);
    await s.close();
});

// Job state files: what a dashboard outside the server process reads.
const readState = (d, id) => JSON.parse(readFileSync(join(d, `${id}.json`), 'utf8'));

test('jobs: a state file follows the job from queued to done, names its worker, and never holds the prompt', async () => {
    const { run, open } = fakeRun();
    const stateDir = join(dir, 'jobs');
    let t = 1_000_000;
    const jobs = createJobs({ run, maxRunning: 1, now: () => t, prefix: 'oc', kind: 'opencode', stateDir });
    const a = jobs.start({ prompt: 'secret prompt a', name: 'task-a', dir: dir, mode: 'write' });
    const b = jobs.start({ prompt: 'secret prompt b', name: 'task-b', dir: dir });
    assert.equal(readState(stateDir, b.id).state, 'queued');
    await pause(0);
    let s = readState(stateDir, a.id);
    assert.deepEqual([s.v, s.id, s.kind, s.name, s.dir, s.mode, s.state, s.server_pid, s.worker], [1, a.id, 'opencode', 'task-a', dir, 'write', 'running', process.pid, null]);
    assert.equal(s.started, new Date(1_000_000).toISOString());
    // The worker's first line names it, as warriorgpt-delegate prints it.
    const line = `warriorgpt-delegate: task-a -> warriorgpt/local.qwen3.8-27b (write) in ${dir}, timeout 30 min; run folder ${join(dir, 'runs', 'task-a')}`;
    assert.deepEqual(workerOf(line), { name: 'task-a', model: 'warriorgpt/local.qwen3.8-27b', mode: 'write', run_dir: join(dir, 'runs', 'task-a') });
    assert.equal(workerOf('warriorgpt-delegate: attempt 1 hit a lock; relaunching'), null);
    t = 1_005_000;
    open();
    await jobs.wait(a, 1000);
    s = readState(stateDir, a.id);
    assert.equal(s.state, 'done');
    assert.equal(s.ok, true);
    assert.equal(s.finished, new Date(1_005_000).toISOString());
    const raw = readFileSync(join(stateDir, `${a.id}.json`), 'utf8');
    assert.doesNotMatch(raw, /secret prompt/);
    await pause(0);
    assert.equal(readState(stateDir, b.id).state, 'running');
    jobs.cancel(b);
    await jobs.wait(b, 1000);
    assert.equal(readState(stateDir, b.id).state, 'cancelled');
});

test('jobs: the worker line in the log lands in the state file; a pruned job drops its file', async () => {
    const stateDir = join(dir, 'jobs');
    let t = 1_000_000;
    const runDir = join(dir, 'runs', 'fb-abc123');
    const jobs = createJobs({ keepMs: 500, now: () => t, stateDir, run: async (args, { onLog }) => {
        onLog(`=== OpenCode fallback: fb-abc123 takes over in ${dir}`);
        onLog(`warriorgpt-delegate: fb-abc123 -> warriorgpt/local.qwen3.8-27b (write) in ${dir}, timeout 30 min; run folder ${runDir}`);
        return { ok: false, exit: 9, text: 'no change' };
    } });
    const job = jobs.start({ prompt: 'p', files: [join(dir, 'x', 'a.txt')] });
    await jobs.wait(job, 1000);
    const s = readState(stateDir, job.id);
    assert.deepEqual([s.kind, s.name, s.dir, s.mode, s.state, s.exit, s.ok], ['ask', null, join(dir, 'x'), null, 'done', 9, false]);
    assert.deepEqual(s.worker, { name: 'fb-abc123', model: 'warriorgpt/local.qwen3.8-27b', mode: 'write', run_dir: runDir });
    t += 1000;
    assert.equal(jobs.get(job.id), null);
    assert.equal(existsSync(join(stateDir, `${job.id}.json`)), false);
});

test('jobs: no stateDir writes nothing; a new registry sweeps its own day-old files only', () => {
    const stateDir = join(dir, 'jobs');
    mkdirSync(stateDir, { recursive: true });
    const old = (n) => {
        writeFileSync(join(stateDir, n), '{}');
        const then = new Date(Date.now() - STATE_SWEEP_MS - 60_000);
        utimesSync(join(stateDir, n), then, then);
    };
    old('oc-00000001.json');
    old('wgpt-00000002.json');
    writeFileSync(join(stateDir, 'oc-00000003.json'), '{}');
    createJobs({ run: async () => ({}), prefix: 'oc', stateDir });
    assert.deepEqual(readdirSync(stateDir).sort(), ['oc-00000003.json', 'wgpt-00000002.json']);
    const quiet = createJobs({ run: async () => ({}) });
    quiet.start({ prompt: 'p' });
    assert.deepEqual(readdirSync(stateDir).sort(), ['oc-00000003.json', 'wgpt-00000002.json']);
});

test('server: a job leaves its state file in WARRIORGPT_JOBS_DIR; off writes none', async () => {
    const { args } = setup((one) => [block(one, edit('start', 'good'))]);
    const jobsDir = join(dir, 'state-jobs');
    const s = server({ WARRIORGPT_JOBS_DIR: jobsDir });
    const started = await s.tool('start_warriorgpt_job', args);
    const jobId = started.structuredContent.job_id;
    await s.tool('get_warriorgpt_job_status', { job_id: jobId, wait_s: 10 });
    const st = readState(jobsDir, jobId);
    assert.deepEqual([st.kind, st.state, st.dir, st.server_pid > 0, st.session], ['ask', 'done', dir, true, 'test']);
    assert.equal((await s.close()).code, 0);

    const off = server({ WARRIORGPT_JOBS_DIR: 'off' });
    writeFileSync(join(dir, 'one.txt'), 'start\n');
    const again = await off.tool('start_warriorgpt_job', args);
    await off.tool('get_warriorgpt_job_status', { job_id: again.structuredContent.job_id, wait_s: 10 });
    assert.equal(existsSync(join(dir, 'home', 'warriorgpt-mcp', 'jobs')), false);
    assert.equal(existsSync(join(dir, 'home', '.local', 'share', 'warriorgpt-mcp', 'jobs')), false);
    assert.equal((await off.close()).code, 0);
});
