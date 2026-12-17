// The delete guard decides; it never runs anything. Every folder here is a throwaway one under the OS temp folder,
// and no test deletes a file: the cases only ask decide() and the plugin hook whether a command may run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import {
    mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync, rmdirSync, unlinkSync, realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { decide, guardToolCall, driveLike } from '../lib/delete-guard.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const PLUGIN = resolve(here, '../delegate/opencode/plugins/delete-guard.js');
const RUNNER = resolve(here, '../bin/warriorgpt-delegate.mjs');
const MOCK = pathToFileURL(join(here, 'mock-fetch.mjs')).href;
const FAKE = join(here, 'fake-opencode.mjs');
const GIT_ENV = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };

// The two commands from the incident, as the worker sent them.
const INCIDENT_GLOB = 'find C:* -type f | head; echo "files: $(find C:* -type f | wc -l)"; rm -rf C:* && git status --short | grep -v "^ M" ';
const INCIDENT_FIND = "find 'C:' -type f | wc -l; find 'C:' -depth -mindepth 1 -exec rm -rf {} + 2>/dev/null; rmdir 'C:' 2>/dev/null; ls -d 'C:' 2>&1; git status --short | grep -v '^ M'";

let dir, wt, strayWt, outside;
before(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'warriorgpt-guard-test-')));
    // A clean worktree with the usual things to delete.
    wt = join(dir, 'wt');
    mkdirSync(join(wt, 'node_modules', 'x'), { recursive: true });
    mkdirSync(join(wt, 'build'), { recursive: true });
    writeFileSync(join(wt, 'build', 'out.txt'), 'x\n');
    // A throwaway git repo holding the stray folder the incident left: named `C:`, which Git Bash stores as C + U+F03A.
    strayWt = join(dir, 'stray');
    mkdirSync(join(strayWt, 'C\uF03A', 'Users', 'adamm', 'AppData', 'Local'), { recursive: true });
    mkdirSync(join(strayWt, 'build'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: strayWt, env: { ...process.env, ...GIT_ENV } });
    // A folder outside both worktrees.
    outside = join(dir, 'sentinel');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep\n');
});
after(() => rmSync(dir, { recursive: true, force: true }));

const fwd = (p) => p.replaceAll('\\', '/');
const at = (root, extra = {}) => ({ cwd: root, root, env: {}, ...extra });
const refused = (cmd, opts, rule) => {
    const r = decide(cmd, opts);
    assert.equal(r.allow, false, `expected a refusal: ${cmd}`);
    if (rule) assert.equal(r.rule, rule, `${cmd}: ${r.message}`);
    assert.match(r.message, /^warriorgpt delete guard: /);
    return r;
};
const allowed = (cmd, opts) => {
    const r = decide(cmd, opts);
    assert.equal(r.allow, true, `${cmd}: ${r.message}`);
};

// --- the incident ------------------------------------------------------------------------------------------------

test('the incident rm -rf C:* is refused in a worktree that has a C:-named folder', () => {
    const r = refused('rm -rf C:*', at(strayWt), 'drive-target');
    assert.match(r.message, /named like a drive/);
    assert.match(r.message, /NEEDS_INPUT/);
    refused(INCIDENT_GLOB, at(strayWt), 'drive-target');
});

test('the incident find C: -exec rm -rf is refused in a worktree that has a C:-named folder', () => {
    refused("find 'C:' -depth -mindepth 1 -exec rm -rf {} + 2>/dev/null", at(strayWt), 'drive-target');
    refused(INCIDENT_FIND, at(strayWt), 'drive-target');
});

test('a recursive delete that would walk into the C:-named folder is refused', () => {
    refused('find . -depth -mindepth 1 -delete', at(strayWt), 'drive-named-folder');
    refused('rm -rf *', at(strayWt), 'drive-named-folder');
    refused(`rm -rf "C\uF03A"`, at(strayWt), 'drive-target');
    // The rest of that worktree can still be cleaned.
    allowed('rm -rf build', at(strayWt));
});

test('the incident docker bind mount with backslashes and no MSYS_NO_PATHCONV is refused', () => {
    const cmd = 'docker run --rm --name sd-gen-$$ -m 3g -v stack-composer-cache:/tmp/cache -e COMPOSER_CACHE_DIR=/tmp/cache ' +
        '-v "C:\\Users\\someone\\AppData\\Local\\warriorgpt-mcp\\worktrees\\repo-task":/work composer:2.11.1 sh -c \'cd /work && composer install -q\'';
    const r = refused(cmd, at('C:/Users/someone/AppData/Local/warriorgpt-mcp/worktrees/repo-task', { platform: 'win32' }), 'docker-backslash');
    assert.match(r.message, /MSYS_NO_PATHCONV=1 docker run -v "C:\//);
});

// --- allowed forms -----------------------------------------------------------------------------------------------

test('deletes inside the worktree, written literally, are allowed', () => {
    allowed('rm -rf node_modules', at(wt));
    allowed('rm -rf ./build', at(wt));
    allowed('rm -rf "$PWD/tmp"', at(wt));
    allowed('rm -rf "${PWD}/tmp" build/out.txt', at(wt));
    allowed('rm -rf build/*', at(wt));
    allowed('cd build && rm -rf *', at(wt));
    allowed(`rm -rf "${fwd(join(wt, 'build'))}"`, at(wt));
    allowed("find . -name '*.log' -delete", at(wt));
    allowed('find build -type f -exec rm -f {} +', at(wt));
    allowed('git clean -fdx', at(wt));
    allowed('python -c "import shutil; shutil.rmtree(\'build\')"', at(wt));
    allowed('node -e "require(\'fs\').rmSync(\'build\', { recursive: true, force: true })"', at(wt));
    allowed('pwsh -NoProfile -Command "Remove-Item -Recurse -Force build"', at(wt));
    allowed('cmd /c "rd /s /q build"', at(wt));
});

test('the run folder is a second place deletes may go', () => {
    const runDir = join(dir, 'run');
    allowed(`rm -rf "${fwd(join(runDir, 'scratch'))}"`, { cwd: wt, roots: [wt, runDir], env: {} });
});

test('commands that delete nothing are never refused', () => {
    for (const cmd of ['ls -la', 'echo rm -rf /', 'git status --short | grep rm', 'rm -f stray.txt', 'rmdir C:',
        'find C:* -type f | head', 'for d in C:*; do echo "found: [$d]"; done', 'cat <<EOF\nrm -rf /\nEOF\n']) {
        allowed(cmd, at(wt));
    }
});

test('docker bind mounts with MSYS_NO_PATHCONV=1 and forward slashes are allowed', () => {
    const win = at('C:/Users/someone/wt', { platform: 'win32' });
    allowed('MSYS_NO_PATHCONV=1 docker run -v "C:/Users/someone/wt:/work" composer ls', win);
    allowed('tar -cf - . | MSYS_NO_PATHCONV=1 docker run -i --rm -v stack-cache:/tmp/cache composer sh -c "mkdir /work"', win);
    allowed('export MSYS_NO_PATHCONV=1; docker run --mount type=bind,source=C:/Users/someone/wt,target=/work composer ls', win);
    allowed('docker run --rm composer sh -c "rm -rf /tmp/x"', win); // no mount, and the delete runs in the container
});

// --- refusals of other kinds -------------------------------------------------------------------------------------

test('a target outside the worktree is refused, and the message names the target and the allowed form', () => {
    const r = refused(`rm -rf "${fwd(outside)}"`, at(wt), 'outside-worktree');
    assert.ok(r.message.includes(fwd(outside)), r.message);
    assert.match(r.message, /Delete only paths inside .*written literally/);
    refused('rm -rf ../sentinel', at(wt), 'outside-worktree');
    refused('cd .. && rm -rf sentinel', at(wt), 'outside-worktree');
    refused('rm -rf ~/projects', at(wt, { home: dir }), 'outside-worktree');
    refused('rm -rf ../*', at(wt), 'outside-worktree');
    refused(`find "${fwd(outside)}" -mindepth 1 -delete`, at(wt), 'outside-worktree');
});

test('drives and drive-like targets are refused whatever the worktree', () => {
    for (const t of ['/', '/c', '/c/', 'C:', 'C:\\\\', 'C:/', 'C:*', 'D:foo', 'build/C:/x']) {
        refused(`rm -rf ${t}`, at(wt), 'drive-target');
    }
    for (const t of ['C:', 'C:/', '/c', 'C:*', 'C\uF03A', 'a/C:b']) assert.equal(driveLike(t), true, t);
    for (const t of ['C:/Users/x/wt/build', 'build', './node_modules', '/c/Users/x']) assert.equal(driveLike(t), false, t);
});

test('a target that cannot be resolved is refused and the worker is told to write the literal path', () => {
    const r = refused('rm -rf "$TARGET"', at(wt), 'unresolved-target');
    assert.match(r.message, /Write the literal path inside/);
    refused('rm -rf $(cat list.txt)', at(wt), 'unresolved-target');
    refused('rm -rf `ls`', at(wt), 'unresolved-target');
    refused('rm -rf {a,b}', at(wt), 'unresolved-target');
    refused('find . -name node_modules | xargs rm -rf', at(wt), 'unresolved-target');
    refused('cd "$X" && rm -rf build', at(wt), 'unresolved-target');
    refused('python -c "import shutil; shutil.rmtree(p)"', at(wt), 'unresolved-target');
});

test('the worktree root itself is refused', () => {
    refused('rm -rf .', at(wt), 'worktree-root');
    refused('rm -rf "$PWD"', at(wt), 'worktree-root');
});

test('PowerShell and cmd deletes are checked, including the incident Remove-Item form', () => {
    refused('powershell.exe -NoProfile -Command "Remove-Item -LiteralPath ([char]67+[string][char]0xFEFF) -Recurse -Force; Get-ChildItem -Name"',
        at(wt), 'unresolved-target');
    refused('pwsh -c "Get-ChildItem -Directory | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }"', at(wt), 'unresolved-target');
    refused(`pwsh -c "ri -r -fo '${fwd(outside)}'"`, at(wt), 'outside-worktree');
    refused('powershell -Command "Remove-Item -Path C:\\Users -Recurse"', at('C:/Users/someone/wt', { platform: 'win32' }), 'outside-worktree');
    refused(`cmd.exe /c "rd /s /q ${outside}"`, at(wt), 'outside-worktree');
    refused(`cmd //c rmdir /S /Q "${outside}"`, at(wt), 'outside-worktree');
    const encoded = Buffer.from(`Remove-Item -Recurse -Force '${fwd(outside)}'`, 'utf16le').toString('base64');
    refused(`powershell -EncodedCommand ${encoded}`, at(wt), 'outside-worktree');
});

test('git clean outside the worktree is refused', () => {
    refused('git -C .. clean -fdx', at(wt), 'git-clean-outside');
    refused(`git -C "${fwd(outside)}" clean -fd`, at(wt), 'git-clean-outside');
});

test('inline node and python deletes are checked', () => {
    refused(`node -e "require('fs').rmSync('${fwd(outside)}', { recursive: true })"`, at(wt), 'outside-worktree');
    refused(`python3 -c "import shutil; shutil.rmtree(r'${outside}')"`, at(wt), 'outside-worktree');
    refused(`node -e "require('rimraf').sync('../sentinel')"`, at(wt), 'outside-worktree');
    refused(`python - <<'EOF'\nimport shutil\nshutil.rmtree('../sentinel')\nEOF\n`, at(wt), 'outside-worktree');
    refused(`python -c "import os; os.system('rm -rf ../sentinel')"`, at(wt), 'outside-worktree');
    refused(`node -e "require('child_process').execFileSync('rm', ['-rf', '../sentinel'])"`, at(wt), 'outside-worktree');
});

test('deletes hidden in substitutions and nested shells are checked', () => {
    refused('echo $(rm -rf ../sentinel)', at(wt), 'outside-worktree');
    refused('bash -c "rm -rf /"', at(wt), 'drive-target');
    refused("sh -c 'cd .. && rm -rf sentinel'", at(wt), 'outside-worktree');
    refused('eval "rm -rf ../sentinel"', at(wt), 'outside-worktree');
    refused('sudo rm -rf /c/', at(wt, { platform: 'win32' }), 'drive-target');
    refused('sudo rm -rf /c/Users', at('C:/Users/someone/wt', { platform: 'win32' }), 'outside-worktree');
    refused('timeout 10 rm -r -f ../sentinel', at(wt), 'outside-worktree');
});

test('a link inside the worktree that points outside it is refused', () => {
    const link = join(wt, 'linked');
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
        refused('rm -rf linked', at(wt), 'link-outside');
    } finally {
        // Removes the link only, never what it points to.
        if (process.platform === 'win32') rmdirSync(link); else unlinkSync(link);
    }
    assert.equal(existsSync(join(outside, 'keep.txt')), true);
});

test('Git Bash paths are read as Windows drives', () => {
    const win = at('C:/Users/someone/wt', { platform: 'win32' });
    const r = refused('rm -rf /c/Users/someone/AppData/Local', win, 'outside-worktree');
    assert.match(r.message, /\(C:\/Users\/someone\/AppData\/Local\)/);
    refused('rm -rf /tmp/x', win, 'outside-worktree');
    allowed('rm -rf /c/Users/someone/wt/build', win);
    allowed('rm -rf C:\\\\Users\\\\someone\\\\wt\\\\build', win);
});

test('docker bind mounts without MSYS_NO_PATHCONV=1 or with a backslash are refused on Windows only', () => {
    const win = at('C:/Users/someone/wt', { platform: 'win32' });
    const r = refused('docker run --rm -v stack-cache:/cache composer ls', win, 'docker-pathconv');
    assert.match(r.message, /MSYS_NO_PATHCONV=1/);
    refused('docker create --mount type=bind,source=C:/x,target=/w img', win, 'docker-pathconv');
    refused('MSYS_NO_PATHCONV=1 docker run -v "C:\\Users\\someone\\wt:/work" img', win, 'docker-backslash');
    refused('docker container run "--volume=C:\\x:/w" img', win, 'docker-backslash');
    allowed('docker run --rm -v stack-cache:/cache composer ls', at('/home/someone/wt', { platform: 'linux' }));
    allowed('docker run --rm -v stack-cache:/cache composer ls', { ...win, env: { MSYS_NO_PATHCONV: '1' } });
});

// --- the plugin --------------------------------------------------------------------------------------------------

test('guardToolCall refuses shell calls, logs one JSON line, and leaves other tools alone', () => {
    const log = join(dir, 'guard.jsonl');
    const env = { WARRIORGPT_GUARD_ROOT: wt, WARRIORGPT_GUARD_RUN_DIR: join(dir, 'run'), WARRIORGPT_GUARD_CWD: wt,
        WARRIORGPT_GUARD_JOB: 'job-1', WARRIORGPT_GUARD_LOG: log };
    assert.equal(guardToolCall({ tool: 'shell', input: { command: 'rm -rf node_modules' } }, env), null);
    assert.equal(guardToolCall({ tool: 'read', input: { path: '/' } }, env), null);
    const r = guardToolCall({ tool: 'shell', input: { command: 'rm -rf ../sentinel' } }, env);
    assert.equal(r.rule, 'outside-worktree');
    const bash = guardToolCall({ tool: 'bash', input: { command: 'rm -rf C:*' } }, env);
    assert.equal(bash.rule, 'drive-target');
    // workdir moves the starting folder.
    assert.equal(guardToolCall({ tool: 'shell', input: { command: 'rm -rf sentinel', workdir: '..' } }, env).rule, 'outside-worktree');
    const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 3);
    assert.deepEqual(Object.keys(lines[0]).slice(0, 4), ['time', 'job', 'command', 'rule']);
    assert.equal(lines[0].job, 'job-1');
    assert.equal(lines[0].command, 'rm -rf ../sentinel');
    assert.equal(lines[0].rule, 'outside-worktree');
});

test('a guard that fails on a delete-looking command refuses it', () => {
    const boom = () => { throw new Error('boom'); };
    const env = { WARRIORGPT_GUARD_ROOT: wt };
    const opts = { log: () => {}, decideFn: boom };
    assert.equal(guardToolCall({ tool: 'shell', input: { command: 'rm -rf x' } }, env, opts).rule, 'guard-error');
    assert.equal(guardToolCall({ tool: 'shell', input: { command: 'ls' } }, env, opts), null);
});

test('the plugin has the shape OpenCode loads and throws the refusal from execute.before', async () => {
    const { default: plugin } = await import(pathToFileURL(PLUGIN).href);
    assert.equal(plugin.id, 'warriorgpt-delete-guard');
    assert.equal(typeof plugin.setup, 'function');
    const hooks = {};
    await plugin.setup({ tool: { hook: async (name, fn) => { hooks[name] = fn; } } });
    assert.equal(typeof hooks['execute.before'], 'function');
    const keep = { ...process.env };
    Object.assign(process.env, { WARRIORGPT_GUARD_ROOT: wt, WARRIORGPT_GUARD_CWD: wt, WARRIORGPT_GUARD_LOG: join(dir, 'plugin.jsonl') });
    try {
        assert.throws(() => hooks['execute.before']({ tool: 'shell', input: { command: `rm -rf "${fwd(outside)}"` } }),
            /delete refused: target resolves outside the worktree/);
        assert.doesNotThrow(() => hooks['execute.before']({ tool: 'shell', input: { command: 'rm -rf ./build' } }));
    } finally {
        for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    }
});

test('the runner hands the worker its folders for the guard and loads the plugin from its config dir', () => {
    const home = join(dir, 'home');
    mkdirSync(join(dir, 'config', 'opencode'), { recursive: true });
    mkdirSync(home, { recursive: true });
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    const git = (...args) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...GIT_ENV } });
    git('init', '-q');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    const brief = join(dir, 'brief.md');
    writeFileSync(brief, 'Do the thing.\n');
    const res = spawnSync(process.execPath, ['--import', MOCK, RUNNER, '--name', 'g1', '--brief', brief, '--dir', repo], {
        encoding: 'utf8', cwd: dir,
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: join(dir, 'config'),
            WARRIORGPT_API_KEY: 'test-key', CLAUDE_CODE_SESSION_ID: 'test', WARRIORGPT_OPENCODE: FAKE,
            FAKE_OC_LOG: join(dir, 'oc.json'), FAKE_OC: 'done', FAKE_OC_COMMIT: '1', ...GIT_ENV },
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const { env, config } = JSON.parse(readFileSync(join(dir, 'oc.json'), 'utf8'));
    const state = process.platform === 'win32' ? join(home, 'warriorgpt-mcp') : join(home, '.local/share/warriorgpt-mcp');
    const norm = (p) => resolve(p).toLowerCase();
    assert.equal(norm(env.WARRIORGPT_GUARD_ROOT), norm(join(state, 'worktrees', 'repo-g1')));
    assert.equal(norm(env.WARRIORGPT_GUARD_CWD), norm(join(state, 'worktrees', 'repo-g1')));
    assert.equal(norm(env.WARRIORGPT_GUARD_RUN_DIR), norm(join(state, 'runs', 'repo', 'g1')));
    assert.equal(norm(env.WARRIORGPT_GUARD_LOG), norm(join(state, 'guard.jsonl')));
    assert.equal(env.WARRIORGPT_GUARD_JOB, 'g1');
    assert.equal(existsSync(join(env.OPENCODE_CONFIG_DIR, 'plugins', 'delete-guard.js')), true);
    // The plugin comes from the package's own config dir; the generated config still lists no plugins.
    for (const k of ['plugin', 'plugins']) assert.equal(config[k], undefined, k);
});

test('the worker rules tell the worker the delete and docker rules', () => {
    const rules = readFileSync(resolve(here, '../delegate/WORKER_RULES.md'), 'utf8');
    assert.match(rules, /Never delete a folder named like a drive/);
    assert.match(rules, /STATUS: NEEDS_INPUT/);
    assert.match(rules, /MSYS_NO_PATHCONV=1/);
});
