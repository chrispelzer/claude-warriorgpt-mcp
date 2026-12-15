import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const SCRIPT = path.resolve(ROOT, 'plugin/hooks/warriorgpt-mode.mjs');

const stateDirs = [];
function freshStateDir() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wgpt-test-'));
    stateDirs.push(dir);
    return dir;
}

after(() => {
    for (const dir of stateDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

// cwd is pinned because the guard resolves relative paths against it and the
// suite must behave the same wherever it is launched from (a checkout that
// sits inside a temp dir would otherwise count as an allowed location).
function run(mode, input, extraEnv = {}, stateDir = null) {
    const dir = stateDir || freshStateDir();
    const res = spawnSync(process.execPath, [SCRIPT, mode], {
        input: JSON.stringify(input),
        cwd: os.homedir(),
        env: {
            ...process.env,
            WARRIORGPT_STATE_DIR: dir,
            WARRIORGPT_MODE: '',
            WARRIORGPT_ALLOW_EDITS: '',
            ...extraEnv,
        },
    });
    assert.equal(res.status, 0, `hook ${mode} exited ${res.status}: ${String(res.stderr)}`);
    const text = res.stdout ? res.stdout.toString() : '';
    if (text.trim() === '') {
        return { stateDir: dir, out: null };
    }
    return { stateDir: dir, out: JSON.parse(text) };
}

function marker(stateDir, id) {
    return path.join(stateDir, 'sessions', id);
}

// A code file outside every location the guard allows (Claude config, temp
// dirs), so it is denied on Linux, macOS and Windows alike.
const projectFile = path.join(os.homedir(), 'wgpt-test-project', 'app.js');
const docFile = path.join(os.homedir(), 'wgpt-test-project', 'README.md');
const txtFile = path.join(os.homedir(), 'wgpt-test-project', 'notes.txt');

function docLines(n) {
    return Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
}

test('start without a marker gives no output', () => {
    const { out } = run('start', { source: 'startup', session_id: 's1' });
    assert.equal(out, null);
});

test('start with WARRIORGPT_MODE=on and source startup creates the marker', () => {
    const { stateDir, out } = run('start', { source: 'startup', session_id: 's2' }, { WARRIORGPT_MODE: 'on' });
    assert.ok(existsSync(marker(stateDir, 's2')));
    assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
    const ctx = out.hookSpecificOutput.additionalContext;
    assert.ok(ctx.startsWith('WarriorGPT mode is ON'));
    assert.ok(ctx.includes('# WarriorGPT mode'));
});

test('start with WARRIORGPT_MODE=on and source resume but no marker gives no output', () => {
    const { stateDir, out } = run('start', { source: 'resume', session_id: 's3' }, { WARRIORGPT_MODE: 'on' });
    assert.equal(out, null);
    assert.ok(!existsSync(marker(stateDir, 's3')));
});

test('/warriorgpt toggles the mode on and then off', () => {
    const first = run('prompt', { prompt: '/warriorgpt', session_id: 'p1' });
    assert.ok(existsSync(marker(first.stateDir, 'p1')));
    assert.ok(first.out.hookSpecificOutput.additionalContext.startsWith('WarriorGPT mode is now ON'));
    const second = run('prompt', { prompt: '/warriorgpt', session_id: 'p1' }, {}, first.stateDir);
    assert.ok(!existsSync(marker(first.stateDir, 'p1')));
    assert.ok(second.out.hookSpecificOutput.additionalContext.includes('OFF'));
});

test('/waynestate:warriorgpt on turns the mode on', () => {
    const { stateDir, out } = run('prompt', { prompt: '/waynestate:warriorgpt on', session_id: 'p2' });
    assert.ok(existsSync(marker(stateDir, 'p2')));
    assert.ok(out.hookSpecificOutput.additionalContext.startsWith('WarriorGPT mode is now ON'));
});

test('/warriorgpt off turns the mode off', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'p3' });
    assert.ok(existsSync(marker(on.stateDir, 'p3')));
    const off = run('prompt', { prompt: '/warriorgpt off', session_id: 'p3' }, {}, on.stateDir);
    assert.ok(!existsSync(marker(on.stateDir, 'p3')));
    assert.ok(off.out.hookSpecificOutput.additionalContext.includes('OFF'));
});

test('the command-name form toggles the mode', () => {
    const prompt = '<command-name>/waynestate:warriorgpt</command-name>';
    const first = run('prompt', { prompt, session_id: 'p4' });
    assert.ok(existsSync(marker(first.stateDir, 'p4')));
    const second = run('prompt', { prompt, session_id: 'p4' }, {}, first.stateDir);
    assert.ok(!existsSync(marker(first.stateDir, 'p4')));
});

test('an ordinary mention of /warriorgpt gives no output and no marker change', () => {
    const { stateDir, out } = run('prompt', { prompt: 'please run /warriorgpt tests', session_id: 'p5' });
    assert.equal(out, null);
    assert.ok(!existsSync(marker(stateDir, 'p5')));
});

test('guard allows edits while the mode is off', () => {
    const { out } = run('guard', {
        tool_name: 'Write',
        tool_input: { file_path: projectFile },
        session_id: 'g1',
    });
    assert.equal(out, null);
});

test('guard denies a Write to a code file while the mode is on', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g2' });
    const { out } = run('guard', {
        tool_name: 'Write',
        tool_input: { file_path: projectFile },
        session_id: 'g2',
    }, {}, on.stateDir);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes('app.js'));
});

test('guard allows editing Markdown files', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g3' });
    const { out } = run('guard', {
        tool_name: 'Edit',
        tool_input: { file_path: 'README.md' },
        session_id: 'g3',
    }, {}, on.stateDir);
    assert.equal(out, null);
});

test('guard allows writing into the temp dir', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g4' });
    const { out } = run('guard', {
        tool_name: 'Write',
        tool_input: { file_path: path.join(os.tmpdir(), 'x.js') },
        session_id: 'g4',
    }, {}, on.stateDir);
    assert.equal(out, null);
});

test('guard allows a Write of 40 lines to a Markdown file', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g8' });
    const { out } = run('guard', {
        tool_name: 'Write',
        tool_input: { file_path: docFile, content: docLines(40) },
        session_id: 'g8',
    }, {}, on.stateDir);
    assert.equal(out, null);
});

test('guard denies a Write of 41 lines to a Markdown file', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g9' });
    const { out } = run('guard', {
        tool_name: 'Write',
        tool_input: { file_path: docFile, content: docLines(41) },
        session_id: 'g9',
    }, {}, on.stateDir);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes('adds 41 lines'));
});

test('guard denies an Edit whose new_string has 41 lines on a .txt file', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g10' });
    const { out } = run('guard', {
        tool_name: 'Edit',
        tool_input: { file_path: txtFile, old_string: 'x', new_string: docLines(41) },
        session_id: 'g10',
    }, {}, on.stateDir);
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes('adds 41 lines'));
});

test('guard counts MultiEdit edits together', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g11' });
    const { out } = run('guard', {
        tool_name: 'MultiEdit',
        tool_input: {
            file_path: docFile,
            edits: [
                { old_string: 'a', new_string: docLines(21) },
                { old_string: 'b', new_string: docLines(21) },
            ],
        },
        session_id: 'g11',
    }, {}, on.stateDir);
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes('adds 42 lines'));
});

test('guard allows a Write of 41 lines to a Markdown file in the temp dir', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g12' });
    const { out } = run('guard', {
        tool_name: 'Write',
        tool_input: { file_path: path.join(os.tmpdir(), 'big.md'), content: docLines(41) },
        session_id: 'g12',
    }, {}, on.stateDir);
    assert.equal(out, null);
});

test('guard allows read-only phpstorm tools', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g5' });
    const { out } = run('guard', {
        tool_name: 'mcp__phpstorm__read_file',
        tool_input: { file_path: projectFile },
        session_id: 'g5',
    }, {}, on.stateDir);
    assert.equal(out, null);
});

test('guard denies phpstorm replace_text_in_file on a source file', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g6' });
    const { out } = run('guard', {
        tool_name: 'mcp__phpstorm__replace_text_in_file',
        tool_input: { pathInProject: 'src/a.php' },
        session_id: 'g6',
    }, {}, on.stateDir);
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes('src/a.php'));
});

test('WARRIORGPT_ALLOW_EDITS lets the guard allow edits', () => {
    const on = run('prompt', { prompt: '/warriorgpt on', session_id: 'g7' });
    const { out } = run('guard', {
        tool_name: 'Write',
        tool_input: { file_path: projectFile },
        session_id: 'g7',
    }, { WARRIORGPT_ALLOW_EDITS: '1' }, on.stateDir);
    assert.equal(out, null);
});

test('separate sessions are independent', () => {
    const dir = freshStateDir();
    const on = run('prompt', { prompt: '/warriorgpt', session_id: 'a' }, {}, dir);
    assert.ok(existsSync(marker(dir, 'a')));
    assert.equal(on.out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    const { out } = run('guard', {
        tool_name: 'Write',
        tool_input: { file_path: projectFile },
        session_id: 'b',
    }, {}, dir);
    assert.equal(out, null);
    assert.ok(!existsSync(marker(dir, 'b')));
});

test('unsafe session ids are sanitized into the sessions dir', () => {
    const { stateDir, out } = run('prompt', { prompt: '/warriorgpt', session_id: '../evil' });
    assert.ok(out);
    assert.ok(existsSync(marker(stateDir, 'evil')));
    assert.ok(!existsSync(path.join(stateDir, 'evil')));
});

test('manifests parse and hooks.json wires the three events', () => {
    const plugin = JSON.parse(readFileSync(path.join(ROOT, 'plugin/.claude-plugin/plugin.json'), 'utf8'));
    assert.equal(plugin.name, 'waynestate');
    const marketplace = JSON.parse(readFileSync(path.join(ROOT, '.claude-plugin/marketplace.json'), 'utf8'));
    assert.equal(marketplace.plugins[0].name, 'waynestate');
    const hooks = JSON.parse(readFileSync(path.join(ROOT, 'plugin/hooks/hooks.json'), 'utf8'));
    assert.ok(Array.isArray(hooks.hooks.SessionStart));
    assert.ok(Array.isArray(hooks.hooks.UserPromptSubmit));
    assert.ok(Array.isArray(hooks.hooks.PreToolUse));
});
