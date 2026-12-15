#!/usr/bin/env node
// WarriorGPT mode hook: keeps the mode on/off per session via a marker file.
// Usage: node warriorgpt-mode.mjs <start|prompt|guard> with hook JSON on stdin.
// Must never break the session: any error means exit 0 with no output.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.dirname(here);
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const DOC_LINE_LIMIT = 40;
const DOC_EXTENSIONS = ['.md', '.markdown', '.txt'];
const PHPSTORM_EDIT_SUFFIXES = [
    '__apply_patch',
    '__create_new_file',
    '__replace_text_in_file',
    '__rename_refactoring',
    '__reformat_file',
    '__optimize_imports',
    '__apply_quick_fix',
];

function stateDir() {
    return process.env.WARRIORGPT_STATE_DIR || path.join(os.homedir(), '.claude', 'warriorgpt');
}

function sessionId(input) {
    return String(input.session_id ?? '').replace(/[^A-Za-z0-9_-]/g, '');
}

function markerFor(id) {
    return path.join(stateDir(), 'sessions', id);
}

function setMarker(id, on) {
    const marker = markerFor(id);
    if (on) {
        mkdirSync(path.dirname(marker), { recursive: true });
        writeFileSync(marker, '');
    } else {
        rmSync(marker, { force: true });
    }
}

// On Windows checkouts the first candidate may be a symlink stored as a text
// file holding a path, so fall back to the copy one level up.
function modeText() {
    const candidates = [
        path.join(pluginRoot, 'warriorgpt-mode.md'),
        path.join(pluginRoot, '..', 'warriorgpt-mode.md'),
    ];
    for (const file of candidates) {
        try {
            const content = readFileSync(file, 'utf8');
            if (content.startsWith('#')) {
                return content;
            }
        } catch {
            // missing or unreadable: try the next candidate
        }
    }
    return '';
}

function emit(payload) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: payload }) + '\n');
}

function readStdin() {
    return new Promise((resolve) => {
        let data = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk) => {
            data += chunk;
        });
        process.stdin.on('end', () => {
            resolve(data);
        });
        process.stdin.on('error', () => {
            resolve(data);
        });
    });
}

function startMode(input) {
    const id = sessionId(input);
    if (id === '') {
        return;
    }
    const envMode = String(process.env.WARRIORGPT_MODE || '').toLowerCase();
    if (input.source === 'startup' && ['1', 'on', 'true'].includes(envMode)) {
        setMarker(id, true);
    }
    const sessionsDir = path.join(stateDir(), 'sessions');
    try {
        const cutoff = Date.now() - THIRTY_DAYS_MS;
        for (const name of readdirSync(sessionsDir)) {
            try {
                const file = path.join(sessionsDir, name);
                if (statSync(file).mtimeMs < cutoff) {
                    rmSync(file, { force: true });
                }
            } catch {
                // entries that cannot be inspected or removed are skipped
            }
        }
    } catch {
        // no sessions dir yet: nothing to prune
    }
    if (!existsSync(markerFor(id))) {
        return;
    }
    emit({
        hookEventName: 'SessionStart',
        additionalContext: 'WarriorGPT mode is ON for this session. The user can turn it off with /warriorgpt.\n\n' + modeText(),
    });
}

function promptMode(input) {
    const id = sessionId(input);
    if (id === '') {
        return;
    }
    const prompt = String(input.prompt ?? '').trim();
    let arg;
    const direct = prompt.match(/^\/(waynestate:)?warriorgpt(?:\s+(on|off))?\s*$/i);
    if (direct) {
        arg = direct[2] ? direct[2].toLowerCase() : undefined;
    } else if (/<command-name>\/(?:waynestate:)?warriorgpt<\/command-name>/.test(prompt)) {
        const tagged = prompt.match(/<command-args>\s*(on|off)\s*<\/command-args>/i);
        arg = tagged ? tagged[1].toLowerCase() : undefined;
    } else {
        return;
    }
    let on = existsSync(markerFor(id));
    if (arg === 'on') {
        on = true;
    } else if (arg === 'off') {
        on = false;
    } else {
        on = !on;
    }
    setMarker(id, on);
    emit({
        hookEventName: 'UserPromptSubmit',
        additionalContext: on
            ? 'WarriorGPT mode is now ON for this session.\n\n' + modeText()
            : 'WarriorGPT mode is now OFF for this session. Ignore the earlier WarriorGPT mode instructions: edit code directly and work as usual.',
    });
}

function lineCount(text) {
    if (typeof text !== 'string' || text === '') {
        return 0;
    }
    if (text.endsWith('\n')) {
        text = text.slice(0, -1);
    }
    return text.split('\n').length;
}

function addedLines(tool, toolInput) {
    if (tool === 'Write') {
        return lineCount(toolInput.content);
    }
    if (tool === 'Edit') {
        return lineCount(toolInput.new_string);
    }
    if (tool === 'MultiEdit') {
        const edits = Array.isArray(toolInput.edits) ? toolInput.edits : [];
        let total = 0;
        for (const entry of edits) {
            total += lineCount(entry && typeof entry === 'object' ? entry.new_string : undefined);
        }
        return total;
    }
    if (tool.startsWith('mcp__phpstorm__')) {
        return lineCount(toolInput.newText ?? toolInput.text ?? toolInput.content);
    }
    return 0;
}

function guardMode(input) {
    const id = sessionId(input);
    if (id === '' || !existsSync(markerFor(id))) {
        return;
    }
    if (process.env.WARRIORGPT_ALLOW_EDITS) {
        return;
    }
    const tool = String(input.tool_name ?? '');
    if (tool.startsWith('mcp__phpstorm__')) {
        const edits = PHPSTORM_EDIT_SUFFIXES.some((suffix) => tool.endsWith(suffix));
        if (!edits) {
            return;
        }
    }
    const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
    const p = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.pathInProject ?? '';
    const filePath = typeof p === 'string' ? p : '';
    const resolved = path.resolve(filePath);
    const allowedDirs = [
        path.join(os.homedir(), '.claude'),
        os.tmpdir(),
        '/tmp',
        '/private/tmp',
        '/var/folders',
        '/private/var/folders',
    ];
    for (const dir of allowedDirs) {
        const base = path.resolve(dir);
        if (resolved === base || resolved.startsWith(base + path.sep)) {
            return;
        }
    }
    const lower = filePath.toLowerCase();
    if (DOC_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
        const lines = addedLines(tool, toolInput);
        if (lines <= DOC_LINE_LIMIT) {
            return;
        }
        deny(`WarriorGPT mode: Claude does not write docs itself either (${tool} adds ${lines} lines to ${filePath}). Send the rewrite to ask_warriorgpt with the facts, the structure and a style example as context_files, then review it against the source. Markdown and text edits of ${DOC_LINE_LIMIT} lines or fewer are allowed. The user can turn the mode off with /warriorgpt.`);
        return;
    }
    deny(`WarriorGPT mode: Claude orchestrates and does not edit code (${tool} on ${filePath || '(no path)'}). Delegate the change with ask_warriorgpt, start_warriorgpt_job, start_opencode_job or the warrior-coder agent, then review and merge its diff. Do not work around this with Bash or another tool; if WarriorGPT fails twice, stop and tell the user. The user can turn the mode off with /warriorgpt.`);
}

function deny(reason) {
    emit({
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
    });
}

async function main() {
    const raw = await readStdin();
    let input = {};
    try {
        input = JSON.parse(raw || '{}');
    } catch {
        input = {};
    }
    const mode = process.argv[2];
    if (mode === 'start') {
        startMode(input);
    } else if (mode === 'prompt') {
        promptMode(input);
    } else if (mode === 'guard') {
        guardMode(input);
    }
}

main().catch(() => {
    process.exitCode = 0;
});
