// The delete guard for OpenCode workers. decide() reads one shell command and says whether it may run: a recursive
// delete whose target is outside the worker's worktree (or its run folder), a target named like a drive, a target that
// cannot be resolved, and a Git Bash `docker run -v` that would leave a drive-named folder behind are refused, each
// with a message that names the rule and the form that is allowed. The OpenCode plugin in
// delegate/opencode/plugins/delete-guard.js calls guardToolCall() before every shell tool call.
//
// Why: a worker once ran `docker run -v "C:\...":/work` from Git Bash, which left a folder named `C:` in its
// worktree, and then `find 'C:' -depth -mindepth 1 -exec rm -rf {} +`. Git Bash read the name as the real drive, and
// most of AppData\Local was deleted.
//
// It parses bash (the shell OpenCode uses here), and the PowerShell, cmd, node -e and python -c code a command wraps,
// as far as a parser without a shell can. It cannot see scripts the worker writes to a file and then runs.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PWD_MARK = '\u0000P\u0000';
const HOME_MARK = '\u0000H\u0000';
// Cygwin and Git Bash store a ':' in a file name as U+F03A.
const COLON_CHAR = '\uF03A';
const MAX_NESTING = 8;
const SCAN_ENTRIES = 5000;
const SCAN_DEPTH = 4;
const PREFIX = 'warriorgpt delete guard: ';

export const ALLOW = Object.freeze({ allow: true });

const defaultFs = {
    realpath(p) {
        try { return fs.realpathSync.native(p); } catch { return null; }
    },
    isDir(p) {
        try { return fs.statSync(p).isDirectory(); } catch { return false; }
    },
    readdir(p) {
        return fs.readdirSync(p, { withFileTypes: true });
    },
};

// --- paths --------------------------------------------------------------------------------------------------------

const fwd = (p) => p.replace(/\\/g, '/');

// Collapse . and .. in an absolute forward-slash path, never climbing above its drive or root.
function normPath(p) {
    let prefix = '/', rest = p;
    const drive = /^([A-Za-z]:)(\/.*)?$/.exec(p);
    if (drive) { prefix = `${drive[1].toUpperCase()}/`; rest = drive[2] || '/'; }
    else if (p.startsWith('//')) { prefix = '//'; rest = p.slice(2); }
    const parts = [];
    for (const s of rest.split('/')) {
        if (!s || s === '.') continue;
        if (s === '..') parts.pop();
        else parts.push(s);
    }
    return prefix + parts.join('/');
}

function absRoot(p) {
    const f = fwd(String(p));
    if (/^[A-Za-z]:\//.test(f) || f.startsWith('/')) return normPath(f);
    return normPath(fwd(path.resolve(String(p))));
}

const keyOf = (p, win) => (win ? p.toLowerCase() : p);

function within(p, root, win, strict) {
    const a = keyOf(p, win), b = keyOf(root, win);
    if (a === b) return !strict;
    return a.startsWith(b.endsWith('/') ? b : `${b}/`);
}

// A target that is a drive, names one, or is a glob that starts with one. Checked on the text as written.
export function driveLike(text) {
    const s = fwd(text);
    if (s.includes(COLON_CHAR)) return true;
    if (/^[A-Za-z]:(?!\/)/.test(s)) return true;          // C:  C:*  C:foo (drive-relative)
    if (/^[A-Za-z]:\/*$/.test(s)) return true;            // C:/  C:\
    if (/^\/+([A-Za-z]\/*)?$/.test(s)) return true;       // /  /c  /c/
    if (/.[A-Za-z]:/.test(s)) return true;                // a drive letter and colon after the first character
    return false;
}

// The absolute path a word names, or null when it cannot be known. 'msys:' paths are never inside a root.
function resolvePath(text, st) {
    let t = text;
    if (t.includes(PWD_MARK)) {
        if (!st.cwd) return null;
        t = t.split(PWD_MARK).join(st.cwd);
    }
    if (t.includes(HOME_MARK)) t = t.split(HOME_MARK).join(st.home);
    t = fwd(t);
    if (st.win) {
        const m = /^\/([A-Za-z])(\/.*)?$/.exec(t);
        if (m) return normPath(`${m[1].toUpperCase()}:${m[2] || '/'}`);
        if (/^[A-Za-z]:\//.test(t) || t.startsWith('//')) return normPath(t);
        if (t.startsWith('/')) return `msys:${normPath(t)}`;
    } else if (t.startsWith('/')) {
        return normPath(t);
    }
    if (/^[A-Za-z]:/.test(t) || t.startsWith('~')) return null;
    if (!st.cwd) return null;
    return normPath(`${st.cwd}/${t}`);
}

const show = (text) => text.split(PWD_MARK).join('$PWD').split(HOME_MARK).join('~');

// First folder (breadth first, a few levels down) whose name holds a colon: Git Bash may read it as a drive.
function findDriveNamed(dir, st) {
    const queue = [[dir, 0]];
    let seen = 0;
    while (queue.length) {
        const [d, depth] = queue.shift();
        let entries;
        try { entries = st.fs.readdir(d); } catch { continue; }
        for (const e of entries) {
            if (++seen > SCAN_ENTRIES) return null;
            if (e.name.includes(COLON_CHAR) || e.name.includes(':')) return `${d}/${e.name}`;
            if (depth < SCAN_DEPTH && e.name !== '.git' && e.isDirectory()) queue.push([`${d}/${e.name}`, depth + 1]);
        }
    }
    return null;
}

// --- refusals -----------------------------------------------------------------------------------------------------

function refuse(rule, target, message) {
    return { allow: false, rule, target, message: PREFIX + message };
}

const allowedForm = (st) => `Delete only paths inside ${st.rootShow}, written literally (for example rm -rf ./build).`;

function checkDeleteTarget(word, st, { allowRoot = false } = {}) {
    const raw = show(word.text);
    const probe = word.text.split(PWD_MARK).join('P').split(HOME_MARK).join('H');
    if (driveLike(probe)) {
        return refuse('drive-target', raw, `delete refused: the target ${raw} is a drive or is named like one ` +
            '(C:, C:\\, /c, /, C:*). Never delete a folder named like a drive: stop and ask the lead with STATUS: NEEDS_INPUT.');
    }
    const unresolved = (why) => refuse('unresolved-target', raw, `delete refused: the target ${raw} cannot be resolved ` +
        `here (${why}). Write the literal path inside ${st.rootShow}.`);
    if (word.dynamic) return unresolved('a variable, command substitution or expression');
    if (word.brace) return unresolved('a brace expansion');
    const p = resolvePath(word.text, st);
    if (p === null) return unresolved(st.cwd ? 'a path relative to another drive or user' : 'the directory is not known after cd');
    let base = p, globbed = false;
    if (word.glob) {
        const parts = p.split('/');
        const gi = parts.findIndex((s) => /[*?[]/.test(s));
        if (gi >= 0) {
            if (parts.slice(gi + 1).includes('..')) return unresolved('a glob followed by ..');
            base = parts.slice(0, gi).join('/') || '/';
            if (/^[A-Za-z]:$/.test(base)) base += '/';
            globbed = true;
        }
    }
    const strict = !(allowRoot || globbed);
    if (!st.roots.some((r) => within(base, r, st.win, strict))) {
        if (strict && st.roots.some((r) => within(base, r, st.win, false))) {
            return refuse('worktree-root', base, `delete refused: the target is the worktree root itself (${base}). ` +
                'Delete only paths inside it, written literally.');
        }
        return refuse('outside-worktree', base, `delete refused: target resolves outside the worktree (${base}). ${allowedForm(st)}`);
    }
    const real = st.fs.realpath(base);
    if (real) {
        const rp = normPath(fwd(real));
        if (!st.realRoots.some((r) => within(rp, r, st.win, strict))) {
            return refuse('link-outside', raw, `delete refused: ${raw} is a link whose real path (${rp}) is outside the ` +
                `worktree. Delete only real folders inside ${st.rootShow}.`);
        }
        if (st.fs.isDir(base)) {
            const bad = findDriveNamed(base, st);
            if (bad) {
                return refuse('drive-named-folder', bad, `delete refused: ${bad} is a folder named like a drive, and a ` +
                    'recursive delete there can reach the real drive. Do not delete it: stop and ask the lead with STATUS: NEEDS_INPUT.');
            }
        }
    }
    return null;
}

// --- scanners -----------------------------------------------------------------------------------------------------

const newWord = () => ({ text: '', dynamic: false, glob: false, brace: false });
const newSeg = () => ({ words: [], redirs: [], heredocs: [], nested: [] });
const literal = (text) => ({ ...newWord(), text });

// Index of the parenthesis that closes the one at `open`, skipping quoted text; src.length when it never closes.
function matchClose(src, open, openCh = '(', closeCh = ')', ps = false) {
    let depth = 0;
    for (let j = open; j < src.length; j++) {
        const c = src[j];
        if (c === (ps ? '`' : '\\')) { j++; continue; }
        if (c === "'") {
            const e = src.indexOf("'", j + 1);
            if (e < 0) return src.length;
            j = e;
            continue;
        }
        if (c === '"') {
            let k = j + 1;
            while (k < src.length && src[k] !== '"') k += src[k] === (ps ? '`' : '\\') ? 2 : 1;
            j = k;
            continue;
        }
        if (c === openCh) depth++;
        else if (c === closeCh && --depth === 0) return j;
    }
    return src.length;
}

// $... in bash: returns { end, kind: 'pwd' | 'home' | 'dynamic', inner } or null for a literal '$'.
function readBashDollar(src, i) {
    const d = src[i + 1];
    if (d === '(') {
        if (src[i + 2] === '(') {
            const e = src.indexOf('))', i + 3);
            return { end: e < 0 ? src.length : e + 2, kind: 'dynamic' };
        }
        const e = matchClose(src, i + 1);
        const inner = src.slice(i + 2, e);
        if (/^\s*pwd\s*$/.test(inner)) return { end: e + 1, kind: 'pwd' };
        return { end: e + 1, kind: 'dynamic', inner };
    }
    if (d === '{') {
        const e = src.indexOf('}', i + 2);
        if (e < 0) return { end: src.length, kind: 'dynamic' };
        const m = /^(PWD|HOME)(:?\?.*)?$/.exec(src.slice(i + 2, e));
        return { end: e + 1, kind: m ? (m[1] === 'PWD' ? 'pwd' : 'home') : 'dynamic' };
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i + 1));
    if (m) return { end: i + 1 + m[0].length, kind: m[0] === 'PWD' ? 'pwd' : m[0] === 'HOME' ? 'home' : 'dynamic' };
    if (d !== undefined && /[0-9@*#?$!-]/.test(d)) return { end: i + 2, kind: 'dynamic' };
    return null;
}

// Splits bash into simple commands. Words carry their unquoted text and flags; $(...), `...` and <(...) bodies and
// heredoc bodies are kept on the command they belong to, for a nested look.
export function scanBash(src) {
    const segs = [];
    let seg = newSeg(), word = null, quote = null, redirNext = false, pending = [];
    const n = src.length;
    const w = () => (word ??= newWord());
    const endWord = () => {
        if (!word) return;
        if (redirNext) { seg.redirs.push(word); redirNext = false; } else seg.words.push(word);
        word = null;
    };
    const endSeg = () => {
        endWord();
        redirNext = false;
        if (seg.words.length || seg.nested.length) segs.push(seg);
        seg = newSeg();
    };
    for (let i = 0; i < n; i++) {
        const c = src[i];
        if (quote === "'") { if (c === "'") quote = null; else word.text += c; continue; }
        if (c === '\\') {
            const d = src[i + 1];
            if (d === '\n') { i++; continue; }
            if (quote === '"' && !['$', '`', '"', '\\'].includes(d)) { word.text += c; continue; }
            w().text += d ?? '';
            i++;
            continue;
        }
        if (quote === '"' && c === '"') { quote = null; continue; }
        if (!quote && (c === "'" || c === '"')) { w(); quote = c; continue; }
        if (!quote && c === '$' && src[i + 1] === "'") {
            let e = i + 2;
            while (e < n && src[e] !== "'") e += src[e] === '\\' ? 2 : 1;
            w().text += src.slice(i + 2, e);
            word.dynamic = true;
            i = e;
            continue;
        }
        if (c === '$') {
            const r = readBashDollar(src, i);
            if (r) {
                w();
                if (r.kind === 'pwd') word.text += PWD_MARK;
                else if (r.kind === 'home') word.text += HOME_MARK;
                else { word.dynamic = true; word.text += src.slice(i, r.end); }
                if (r.inner !== undefined) seg.nested.push({ dialect: 'bash', src: r.inner });
                i = r.end - 1;
                continue;
            }
            w().text += c;
            continue;
        }
        if (c === '`') {
            let e = i + 1;
            while (e < n && src[e] !== '`') e += src[e] === '\\' ? 2 : 1;
            const inner = src.slice(i + 1, e);
            w();
            if (/^\s*pwd\s*$/.test(inner)) word.text += PWD_MARK;
            else { word.dynamic = true; word.text += `\`${inner}\``; seg.nested.push({ dialect: 'bash', src: inner }); }
            i = e;
            continue;
        }
        if (quote === '"') { word.text += c; continue; }
        // Unquoted from here.
        if (c === '#' && !word) {
            const e = src.indexOf('\n', i);
            i = (e < 0 ? n : e) - 1;
            continue;
        }
        if ((c === '<' || c === '>') && src[i + 1] === '(') {
            const e = matchClose(src, i + 1);
            seg.nested.push({ dialect: 'bash', src: src.slice(i + 2, e) });
            w().dynamic = true;
            word.text += '<(...)';
            i = e;
            continue;
        }
        if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
            endWord();
            let j = i + 2, tabs = false;
            if (src[j] === '-') { tabs = true; j++; }
            while (src[j] === ' ' || src[j] === '\t') j++;
            const m = /^(['"]?)\\?([A-Za-z0-9_.-]+)\1/.exec(src.slice(j));
            if (m) { pending.push({ delim: m[2], tabs, seg }); i = j + m[0].length - 1; continue; }
        }
        if (c === '<' || c === '>' || (c === '&' && src[i + 1] === '>')) {
            if (word && !word.dynamic && /^\d+$/.test(word.text)) word = null; else endWord();
            let j = i;
            if (src[j] === '&') j++;
            j++;
            while (src[j] === '>' || src[j] === '<' || src[j] === '|') j++;
            if (src[j] === '&') {
                let k = j + 1;
                while (k < n && /[0-9-]/.test(src[k])) k++;
                if (k > j + 1) { i = k - 1; continue; }
                j++;
            }
            redirNext = true;
            i = j - 1;
            continue;
        }
        if (c === '\n') {
            endSeg();
            for (const h of pending) {
                let j = i + 1;
                const body = [];
                while (j < n) {
                    const e = src.indexOf('\n', j), end = e < 0 ? n : e;
                    let line = src.slice(j, end).replace(/\r$/, '');
                    if (h.tabs) line = line.replace(/^\t+/, '');
                    j = end + 1;
                    if (line === h.delim) break;
                    body.push(line);
                }
                h.seg.heredocs.push(body.join('\n'));
                i = j - 1;
            }
            pending = [];
            continue;
        }
        if (';&|()'.includes(c)) { endSeg(); continue; }
        if (c === ' ' || c === '\t' || c === '\r') { endWord(); continue; }
        if (c === '~' && !word) {
            const d = src[i + 1];
            if (d === undefined || d === '/' || /[\s;&|)]/.test(d)) { w().text += HOME_MARK; continue; }
            w().dynamic = true;
        }
        if ('*?['.includes(c)) w().glob = true;
        if ((c === '{' || c === '}') && (word || (src[i + 1] !== undefined && !/\s/.test(src[i + 1])))) w().brace = true;
        w().text += c;
    }
    endSeg();
    for (const h of pending) h.seg.heredocs.push('');
    return segs;
}

// $... in PowerShell. $PWD and $(pwd) / $(Get-Location) resolve; everything else is dynamic.
function readPsDollar(src, i) {
    const d = src[i + 1];
    if (d === '(') {
        const e = matchClose(src, i + 1, '(', ')', true);
        const inner = src.slice(i + 2, e);
        if (/^\s*(pwd|get-location)\s*$/i.test(inner)) return { end: e + 1, kind: 'pwd' };
        return { end: e + 1, kind: 'dynamic', inner };
    }
    if (d === '{') {
        const e = src.indexOf('}', i + 2);
        const name = src.slice(i + 2, e < 0 ? src.length : e);
        return { end: e < 0 ? src.length : e + 1, kind: /^pwd$/i.test(name) ? 'pwd' : /^home$/i.test(name) ? 'home' : 'dynamic' };
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*(:[A-Za-z_][A-Za-z0-9_]*)?/.exec(src.slice(i + 1));
    if (m) return { end: i + 1 + m[0].length, kind: /^pwd$/i.test(m[0]) ? 'pwd' : /^home$/i.test(m[0]) ? 'home' : 'dynamic' };
    if (d !== undefined && /[_?$^]/.test(d)) return { end: i + 2, kind: 'dynamic' };
    return null;
}

export function scanPs(src) {
    const segs = [];
    let seg = newSeg(), word = null, redirNext = false;
    const n = src.length;
    const w = () => (word ??= newWord());
    const endWord = () => {
        if (!word) return;
        if (redirNext) { seg.redirs.push(word); redirNext = false; } else seg.words.push(word);
        word = null;
    };
    const endSeg = () => {
        endWord();
        redirNext = false;
        if (seg.words.length || seg.nested.length) segs.push(seg);
        seg = newSeg();
    };
    const dollar = (i) => {
        const r = readPsDollar(src, i);
        if (!r) { w().text += '$'; return i; }
        w();
        if (r.kind === 'pwd') word.text += PWD_MARK;
        else if (r.kind === 'home') word.text += HOME_MARK;
        else { word.dynamic = true; word.text += src.slice(i, r.end); }
        if (r.inner !== undefined) seg.nested.push({ dialect: 'ps', src: r.inner });
        return r.end - 1;
    };
    for (let i = 0; i < n; i++) {
        const c = src[i];
        if (c === '`') { w().text += src[i + 1] ?? ''; i++; continue; }
        if (c === "'") {
            w();
            let j = i + 1;
            for (; j < n; j++) {
                if (src[j] === "'") { if (src[j + 1] === "'") { word.text += "'"; j++; continue; } break; }
                word.text += src[j];
            }
            i = j;
            continue;
        }
        if (c === '"') {
            w();
            let j = i + 1;
            for (; j < n; j++) {
                const d = src[j];
                if (d === '`') { word.text += src[j + 1] ?? ''; j++; continue; }
                if (d === '"') { if (src[j + 1] === '"') { word.text += '"'; j++; continue; } break; }
                if (d === '$') { j = dollar(j); continue; }
                word.text += d;
            }
            i = j;
            continue;
        }
        if (c === '$') { i = dollar(i); continue; }
        if (c === '@' && (src[i + 1] === '(' || src[i + 1] === '{')) {
            const e = matchClose(src, i + 1, src[i + 1], src[i + 1] === '(' ? ')' : '}', true);
            seg.nested.push({ dialect: 'ps', src: src.slice(i + 2, e) });
            w().dynamic = true;
            word.text += src.slice(i, e + 1);
            i = e;
            continue;
        }
        if (c === '(' || c === '{') {
            const e = matchClose(src, i, c, c === '(' ? ')' : '}', true);
            seg.nested.push({ dialect: 'ps', src: src.slice(i + 1, e) });
            w().dynamic = true;
            word.text += src.slice(i, e + 1);
            i = e;
            continue;
        }
        if (c === '<' && src[i + 1] === '#') {
            const e = src.indexOf('#>', i + 2);
            i = e < 0 ? n : e + 1;
            continue;
        }
        if (c === '#' && !word) {
            const e = src.indexOf('\n', i);
            i = (e < 0 ? n : e) - 1;
            continue;
        }
        if (c === '>' || c === '<') {
            if (word && !word.dynamic && /^(\d+|\*)$/.test(word.text)) word = null; else endWord();
            let j = i + 1;
            while (src[j] === '>') j++;
            if (src[j] === '&' && /\d/.test(src[j + 1] ?? '')) { i = j + 1; continue; }
            redirNext = true;
            i = j - 1;
            continue;
        }
        if (c === ';' || c === '|' || c === '\n' || c === '&') { endSeg(); continue; }
        if (c === ' ' || c === '\t' || c === '\r' || c === ',') { endWord(); continue; }
        if ('*?['.includes(c)) w().glob = true;
        w().text += c;
    }
    endSeg();
    return segs;
}

export function scanCmd(src) {
    const segs = [];
    let seg = newSeg(), word = null, quote = false, redirNext = false;
    const n = src.length;
    const w = () => (word ??= newWord());
    const endWord = () => {
        if (!word) return;
        if (redirNext) { seg.redirs.push(word); redirNext = false; } else seg.words.push(word);
        word = null;
    };
    const endSeg = () => {
        endWord();
        redirNext = false;
        if (seg.words.length) segs.push(seg);
        seg = newSeg();
    };
    for (let i = 0; i < n; i++) {
        const c = src[i];
        if (c === '^' && !quote) { w().text += src[i + 1] ?? ''; i++; continue; }
        if (c === '"') { w(); quote = !quote; continue; }
        if (c === '%') {
            if (src[i + 1] === '%') { w().text += '%'; i++; continue; }
            const m = /^%([A-Za-z_][A-Za-z0-9_]*)(:[^%]*)?%/.exec(src.slice(i)) || /^%~?[a-z]*\d/.exec(src.slice(i));
            if (m) {
                w();
                const name = (m[1] || '').toUpperCase();
                if (name === 'CD' && !m[2]) word.text += PWD_MARK;
                else if (name === 'USERPROFILE' && !m[2]) word.text += HOME_MARK;
                else { word.dynamic = true; word.text += m[0]; }
                i += m[0].length - 1;
                continue;
            }
        }
        if (c === '!' && /^![A-Za-z_][A-Za-z0-9_]*!/.test(src.slice(i))) {
            const e = src.indexOf('!', i + 1);
            w().dynamic = true;
            word.text += src.slice(i, e + 1);
            i = e;
            continue;
        }
        if (quote) { w().text += c; continue; }
        if (c === '>' || c === '<') {
            if (word && /^\d$/.test(word.text)) word = null; else endWord();
            let j = i + 1;
            while (src[j] === '>') j++;
            if (src[j] === '&' && /\d/.test(src[j + 1] ?? '')) { i = j + 1; continue; }
            redirNext = true;
            i = j - 1;
            continue;
        }
        if ('&|()\n'.includes(c)) { endSeg(); continue; }
        if (' \t\r,;='.includes(c)) { endWord(); continue; }
        if ('*?'.includes(c)) w().glob = true;
        w().text += c;
    }
    endSeg();
    return segs;
}

const SCANNERS = { bash: scanBash, ps: scanPs, cmd: scanCmd };

// --- commands -----------------------------------------------------------------------------------------------------

const WRAPPERS = new Set(['sudo', 'doas', 'command', 'builtin', 'exec', 'nohup', 'time', 'stdbuf', 'setsid', 'winpty',
    'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'nice', 'ionice', 'chrt', 'taskset']);

const cmdName = (t) => t.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');

function analyzeScript(src, dialect, st, depth) {
    if (depth > MAX_NESTING) {
        return refuse('too-deep', '', 'refused: the command nests shells or substitutions too deeply to check. ' +
            'Run the delete as its own plain command with literal paths.');
    }
    const segs = SCANNERS[dialect](src);
    for (const seg of segs) {
        for (const nested of seg.nested) {
            const r = analyzeScript(nested.src, nested.dialect, { ...st }, depth + 1);
            if (r) return r;
        }
        const r = analyzeSegment(seg, dialect, st, depth);
        if (r) return r;
    }
    return null;
}

function setCwd(st, word) {
    if (!word) { st.cwd = st.home; return; }
    if (word.dynamic || word.brace || word.text === '-') { st.cwd = null; return; }
    const p = resolvePath(word.text, st);
    st.cwd = p && !p.startsWith('msys:') ? p : null;
}

function analyzeSegment(seg, dialect, st, depth) {
    const words = seg.words;
    const assigns = {};
    let k = 0;
    while (k < words.length) {
        const t = words[k].text;
        const a = dialect === 'bash' && /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(t);
        if (a) { assigns[a[1]] = words[k].dynamic ? null : a[2]; k++; continue; }
        const name = cmdName(t);
        if (dialect === 'bash' && name === 'env') {
            k++;
            while (k < words.length) {
                const u = words[k].text;
                const ea = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(u);
                if (ea) { assigns[ea[1]] = words[k].dynamic ? null : ea[2]; k++; continue; }
                if (u === '-u' || u === '-C' || u === '--chdir' || u === '--unset') {
                    if (u === '-C' || u === '--chdir') setCwd(st, words[k + 1]);
                    k += 2;
                    continue;
                }
                if (u.startsWith('-')) { k++; continue; }
                break;
            }
            continue;
        }
        if (dialect === 'bash' && name === 'timeout') {
            k++;
            while (k < words.length && words[k].text.startsWith('-')) k += /^-(s|k|-signal|-kill-after)$/.test(words[k].text) ? 2 : 1;
            k++; // the duration
            continue;
        }
        if (WRAPPERS.has(name) && dialect === 'bash') {
            k++;
            while (k < words.length && words[k].text.startsWith('-')) k += words[k].text === '-n' ? 2 : 1;
            continue;
        }
        if (dialect === 'ps' && (t === '&' || t === '.')) { k++; continue; }
        break;
    }
    if (k >= words.length) return null;
    const name = cmdName(words[k].text);
    const args = words.slice(k + 1);

    switch (name) {
        case 'cd': case 'pushd': case 'chdir': case 'set-location': case 'sl': case 'push-location': {
            const pathArg = args.findIndex((w) => /^-(path|literalpath|lp)$/i.test(w.text));
            const chosen = pathArg >= 0 ? args[pathArg + 1]
                : args.find((w) => !(w.text.startsWith('-') && w.text.length > 1) && !/^\/d$/i.test(w.text));
            if (dialect === 'cmd' && !chosen) return null; // a bare cd in cmd only prints the directory
            setCwd(st, chosen ?? null);
            return null;
        }
        case 'popd': case 'pop-location':
            st.cwd = null;
            return null;
        case 'export':
            for (const w of args) if (/^MSYS_NO_PATHCONV=1$/.test(w.text) && !w.dynamic) st.pathconvOff = true;
            return null;
        case 'rm':
            return dialect === 'ps' ? removeItem(args, st) : gnuRm(args, st);
        case 'remove-item': case 'ri':
            return removeItem(args, st);
        case 'rd': case 'rmdir': case 'del': case 'erase': {
            if (dialect === 'ps') return removeItem(args, st);
            if (dialect === 'cmd' || args.some((w) => /^\/s$/i.test(w.text))) return cmdRemove(name, args, st);
            if (args.some((w) => /^-r/i.test(w.text))) return removeItem(args, st);
            return null;
        }
        case 'find':
            return dialect === 'bash' ? findCmd(args, st, depth) : null;
        case 'git':
            return gitClean(args, st);
        case 'docker': case 'podman':
            return dialect === 'bash' && st.win ? dockerMounts(args, st, assigns) : null;
        case 'rimraf':
            return targetsAll(args.filter((w) => !w.text.startsWith('-')), st);
        case 'npx': case 'pnpx': case 'bunx': case 'pnpm': case 'yarn': case 'npm': {
            let i = 0;
            while (i < args.length && (args[i].text.startsWith('-') || ['dlx', 'exec', 'x'].includes(args[i].text))) i++;
            if (args[i] && cmdName(args[i].text) === 'rimraf') return targetsAll(args.slice(i + 1).filter((w) => !w.text.startsWith('-')), st);
            return null;
        }
        case 'xargs': {
            const inner = args.findIndex((w) => ['rm', 'rimraf', 'remove-item'].includes(cmdName(w.text)));
            if (inner < 0) return null;
            const rest = args.slice(inner + 1);
            const recursive = cmdName(args[inner].text) !== 'rm' || rest.some((w) => /^-[^-]*[rR]|^--recursive$/.test(w.text));
            if (!recursive) return null;
            return refuse('unresolved-target', 'xargs input', 'delete refused: xargs hands the delete targets over from ' +
                `its input, so they cannot be checked. Write the literal paths inside ${st.rootShow}, or use ` +
                'find <literal dir inside the worktree> ... -exec rm -rf {} +.');
        }
        case 'bash': case 'sh': case 'zsh': case 'dash': case 'ksh': {
            const ci = args.findIndex((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w.text));
            if (ci >= 0 && args[ci + 1]) return analyzeScript(args[ci + 1].text, 'bash', { ...st }, depth + 1);
            for (const body of seg.heredocs) {
                const r = analyzeScript(body, 'bash', { ...st }, depth + 1);
                if (r) return r;
            }
            return null;
        }
        case 'eval':
            return analyzeScript(args.map((w) => w.text).join(' '), 'bash', { ...st }, depth + 1);
        case 'powershell': case 'pwsh': {
            let script = null;
            for (let i = 0; i < args.length; i++) {
                const t = args[i].text.toLowerCase();
                if (t.startsWith('-') && t.length > 1 && 'command'.startsWith(t.slice(1).split(':')[0])) {
                    script = args.slice(i + 1).map((w) => w.text).join(' ');
                    break;
                }
                if (t === '-ec' || (t.length > 2 && t.startsWith('-e') && 'encodedcommand'.startsWith(t.slice(1)))) {
                    try { script = Buffer.from(args[i + 1]?.text ?? '', 'base64').toString('utf16le'); } catch { script = ''; }
                    break;
                }
                if (t.startsWith('-') && t.length > 1 && 'file'.startsWith(t.slice(1))) return null;
                if (/^-(executionpolicy|ep|ex|inputformat|outputformat|of|if|windowstyle|w|workingdirectory|wd|configurationname|settingsfile)$/.test(t)) { i++; continue; }
                if (!t.startsWith('-')) { script = args.slice(i).map((w) => w.text).join(' '); break; }
            }
            return script ? analyzeScript(script, 'ps', { ...st }, depth + 1) : null;
        }
        case 'cmd': {
            const ci = args.findIndex((w) => /^\/\/?[ck]$/i.test(w.text));
            if (ci < 0) return null;
            return analyzeScript(args.slice(ci + 1).map((w) => w.text).join(' '), 'cmd', { ...st }, depth + 1);
        }
        case 'invoke-expression': case 'iex':
            return analyzeScript(args.map((w) => w.text).join(' '), 'ps', { ...st }, depth + 1);
        case 'node': case 'bun': case 'deno': case 'python': case 'python3': case 'py': case 'perl': case 'ruby': {
            const flag = ['node', 'bun', 'deno'].includes(name) ? /^(-e|--eval|-p|--print|-pe|eval)$/ :
                ['perl', 'ruby'].includes(name) ? /^-[a-zA-Z]*e$/ : /^-[a-zA-Z]*c$/;
            const ci = args.findIndex((w) => flag.test(w.text));
            if (ci >= 0 && args[ci + 1]) return inlineCode(args[ci + 1], st, depth);
            for (const body of seg.heredocs) {
                const r = inlineCode(literal(body), st, depth);
                if (r) return r;
            }
            return null;
        }
        default:
            return null;
    }
}

function targetsAll(targets, st, opts) {
    for (const w of targets) {
        const r = checkDeleteTarget(w, st, opts);
        if (r) return r;
    }
    return null;
}

function gnuRm(args, st) {
    let recursive = false, endOpts = false;
    const targets = [];
    for (const w of args) {
        const t = w.text;
        if (!endOpts && t === '--') endOpts = true;
        else if (!endOpts && t.startsWith('--') && !w.dynamic) { if (t === '--recursive') recursive = true; }
        else if (!endOpts && t.startsWith('-') && t.length > 1 && !w.dynamic) { if (/[rR]/.test(t.slice(1))) recursive = true; }
        else targets.push(w);
    }
    return recursive ? targetsAll(targets, st) : null;
}

// Remove-Item and its aliases: recursive with any -Recurse spelling PowerShell accepts.
function removeItem(args, st) {
    let recursive = false;
    const targets = [];
    for (let i = 0; i < args.length; i++) {
        const w = args[i];
        const t = w.text;
        if (!w.dynamic && /^-[A-Za-z]/.test(t)) {
            const [rawName, value] = t.slice(1).split(/:(.*)/s);
            const name = rawName.toLowerCase();
            if ('recurse'.startsWith(name)) { recursive = value === undefined || !/^\$?false$/i.test(value); continue; }
            const isPath = 'path'.startsWith(name) || 'literalpath'.startsWith(name) || 'pspath'.startsWith(name) || name === 'lp';
            const takesValue = isPath || ['filter', 'include', 'exclude', 'credential', 'stream'].some((v) => name.length > 1 && v.startsWith(name));
            if (takesValue) {
                const v = value !== undefined ? { ...w, text: value } : args[++i];
                if (isPath && v) targets.push(v);
            }
            continue;
        }
        targets.push(w);
    }
    if (!recursive) return null;
    if (!targets.length) {
        return refuse('unresolved-target', 'pipeline input', 'delete refused: Remove-Item -Recurse takes its targets ' +
            `from the pipeline here, so they cannot be checked. Write the literal path inside ${st.rootShow}.`);
    }
    return targetsAll(targets.map((w) => (/[*?[]/.test(w.text) ? { ...w, glob: true } : w)), st);
}

function cmdRemove(name, args, st) {
    if (!args.some((w) => /^\/s$/i.test(w.text))) return null;
    const targets = args.filter((w) => !/^\/[A-Za-z]$/.test(w.text));
    if (!targets.length) return null;
    return targetsAll(targets, st);
}

// find deletes with -delete or with -exec rm (or a shell that runs rm); its start paths must stay in the worktree.
function findCmd(args, st, depth) {
    let i = 0;
    while (i < args.length && /^-(H|L|P|D|O\d*)$/.test(args[i].text)) i += args[i].text === '-D' ? 2 : 1;
    const paths = [];
    while (i < args.length && !/^[-(!)]/.test(args[i].text)) paths.push(args[i++]);
    const expr = args.slice(i);
    let deletes = false;
    for (let j = 0; j < expr.length; j++) {
        const t = expr[j].text;
        if (t === '-delete') deletes = true;
        if (/^-(exec|execdir|ok|okdir)$/.test(t) && expr[j + 1]) {
            const prog = cmdName(expr[j + 1].text);
            if (prog === 'rm' || prog === 'rimraf') deletes = true;
            if (['sh', 'bash'].includes(prog) && expr.slice(j + 2).some((w) => /\brm\b/.test(w.text))) deletes = true;
        }
    }
    if (!deletes) return null;
    return targetsAll(paths.length ? paths : [literal('.')], st, { allowRoot: true });
}

function gitClean(args, st) {
    let i = 0, dir = st.cwd;
    const local = { ...st };
    while (i < args.length && args[i].text.startsWith('-')) {
        const t = args[i].text;
        if (t === '-C') {
            const dirWord = args[i + 1];
            if (!dirWord || dirWord.dynamic) dir = null;
            else { local.cwd = dir; dir = resolvePath(dirWord.text, local); }
            i += 2;
            continue;
        }
        if (t.startsWith('--work-tree')) {
            const v = t.includes('=') ? literal(t.slice(t.indexOf('=') + 1)) : args[++i];
            local.cwd = dir;
            dir = v && !v.dynamic ? resolvePath(v.text, local) : null;
            i++;
            continue;
        }
        i += ['-c', '--git-dir', '--namespace'].includes(t) ? 2 : 1;
    }
    if (args[i]?.text !== 'clean') return null;
    if (!dir) {
        return refuse('unresolved-target', 'git clean', 'git clean refused: the folder it runs in cannot be known. ' +
            `Run git clean only inside ${st.rootShow}, with literal paths.`);
    }
    if (!st.roots.some((r) => within(dir, r, st.win, false))) {
        return refuse('git-clean-outside', dir, `git clean refused: it would run in ${dir}, outside the worktree. ` +
            `Run git clean only inside ${st.rootShow}.`);
    }
    return null;
}

const DOCKER_VALUE_OPTS = new Set(['-v', '--volume', '--mount', '-e', '--env', '--env-file', '-w', '--workdir', '--name',
    '-p', '--publish', '-m', '--memory', '--network', '--net', '-u', '--user', '--entrypoint', '-l', '--label', '--platform',
    '--cpus', '--hostname', '-h', '--add-host', '--device', '--gpus', '--log-driver', '--log-opt', '--restart', '--shm-size',
    '--tmpfs', '--ulimit', '--cap-add', '--cap-drop', '--security-opt', '--pull', '--cidfile', '--dns', '--expose', '--ipc',
    '--pid', '--runtime', '--stop-signal', '--stop-timeout', '--userns', '--uts', '--volumes-from', '--link', '--group-add',
    '--memory-swap', '-c', '--cpu-shares', '--cpuset-cpus', '-a', '--attach', '--label-file', '--network-alias', '--ip',
    '--sysctl', '--isolation', '--health-cmd', '--mac-address', '--storage-opt', '--oom-score-adj']);

function hostSide(spec) {
    if (/^[A-Za-z]:[\\/]/.test(spec)) {
        const e = spec.indexOf(':', 2);
        return e < 0 ? spec : spec.slice(0, e);
    }
    const e = spec.indexOf(':');
    return e < 0 ? spec : spec.slice(0, e);
}

// Git Bash rewrites -v and --mount paths unless MSYS_NO_PATHCONV=1, and a backslash host path leaves a stray folder.
function dockerMounts(args, st, assigns) {
    let i = 0;
    while (i < args.length && args[i].text.startsWith('-')) i += ['--context', '-H', '--host', '--config', '-l', '--log-level'].includes(args[i].text) ? 2 : 1;
    let sub = args[i]?.text;
    if (sub === 'container') sub = args[++i]?.text;
    if (sub !== 'run' && sub !== 'create') return null;
    const hosts = [];
    for (let j = i + 1; j < args.length; j++) {
        const t = args[j].text;
        if (!t.startsWith('-')) break; // the image: what follows runs inside the container
        let opt = t, value;
        const eq = t.indexOf('=');
        if (t.startsWith('--') && eq > 0) { opt = t.slice(0, eq); value = t.slice(eq + 1); }
        else if (/^-v./.test(t)) { opt = '-v'; value = t.slice(2).replace(/^=/, ''); }
        else if (DOCKER_VALUE_OPTS.has(t)) value = args[++j]?.text ?? '';
        if (opt === '-v' || opt === '--volume') hosts.push(hostSide(value ?? ''));
        else if (opt === '--mount') {
            const src = /(?:^|,)(?:source|src)=([^,]*)/.exec(value ?? '');
            hosts.push(src ? src[1] : '');
        }
    }
    if (!hosts.length) return null;
    const bad = hosts.find((h) => h.includes('\\'));
    if (bad) {
        return refuse('docker-backslash', bad, `docker refused: the bind mount host path ${bad} has a backslash, and Git ` +
            'Bash turns it into a stray folder named like a drive. Write it with forward slashes and set MSYS_NO_PATHCONV=1: ' +
            'MSYS_NO_PATHCONV=1 docker run -v "C:/path/to/worktree:/work" ...');
    }
    const off = assigns.MSYS_NO_PATHCONV === '1' || st.pathconvOff || st.env?.MSYS_NO_PATHCONV === '1';
    if (!off) {
        return refuse('docker-pathconv', hosts[0], 'docker refused: docker run or create with -v or --mount needs ' +
            'MSYS_NO_PATHCONV=1 in the same command, or Git Bash rewrites the paths. Use: ' +
            'MSYS_NO_PATHCONV=1 docker run -v "C:/path/to/worktree:/work" ...');
    }
    return null;
}

// --- inline code (node -e, python -c, heredocs) ------------------------------------------------------------------

const CODE_DELETES = [
    { re: /\b(?:rmSync|rmdirSync|rm|rmdir)\s*\(/g, needs: /recursive\s*:\s*true/ },
    { re: /\b(?:rimraf(?:Sync)?|rimraf\.sync|removeSync|emptyDirSync|emptydirSync)\s*\(/g },
    { re: /\b(?:fse|fsExtra)\.(?:remove|emptyDir)\s*\(/g },
    { re: /\brequire\(\s*['"]rimraf['"]\s*\)(?:\.sync|\.rimraf(?:Sync)?)?\s*\(/g },
    { re: /\brmtree\s*\(/g },
    { re: /\bremove_tree\s*\(/g },
    { re: /\bFileUtils\.(?:rm_rf|rm_r|remove_dir|remove_entry(?:_secure)?)\s*\(?/g },
    { re: /\[(?:System\.)?IO\.Directory\]::Delete\s*\(/gi },
];
const CODE_SHELLS = /\b(?:os\.system|subprocess\.(?:run|call|check_call|check_output|Popen)|execSync|execFileSync|spawnSync|exec|spawn)\s*\(/g;

// A string literal at code[i], or a dynamic word when the argument is anything else.
function readCodeArg(code, i) {
    while (/\s/.test(code[i] ?? '')) i++;
    let raw = false, fstr = false;
    const pre = /^([rRbBuUfF]{1,2})(?=['"])/.exec(code.slice(i, i + 3));
    if (pre) { raw = /r/i.test(pre[1]); fstr = /f/i.test(pre[1]); i += pre[1].length; }
    const q = code[i];
    if (q !== '"' && q !== "'" && q !== '`') {
        return { word: { ...newWord(), text: /^[^,)\n]{0,60}/.exec(code.slice(i))[0].trim() || '(expression)', dynamic: true }, end: i };
    }
    let j = i + 1, text = '';
    for (; j < code.length && code[j] !== q; j++) {
        if (code[j] === '\\' && !raw) {
            const d = code[++j];
            text += { n: '\n', t: '\t', r: '\r' }[d] ?? d;
            continue;
        }
        text += code[j];
    }
    let k = j + 1;
    while (/[ \t]/.test(code[k] ?? '')) k++;
    const after = code[k];
    const dynamic = (fstr && text.includes('{')) || (q === '`' && text.includes('${')) ||
        !(after === undefined || [',', ')', ';', '\n', '\r', ']'].includes(after));
    return { word: { ...newWord(), text, dynamic, glob: false }, end: k };
}

function readCodeArray(code, i) {
    while (/\s/.test(code[i] ?? '')) i++;
    if (code[i] !== '[') return null;
    const words = [];
    i++;
    while (i < code.length) {
        while (/[\s,]/.test(code[i] ?? '')) i++;
        if (code[i] === ']') break;
        const { word, end } = readCodeArg(code, i);
        words.push(word);
        if (word.dynamic && end === i) break;
        i = end;
    }
    return words;
}

function inlineCode(word, st, depth) {
    const code = word.text;
    for (const { re, needs } of CODE_DELETES) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(code))) {
            if (needs && !needs.test(code)) continue;
            const { word: target } = readCodeArg(code, m.index + m[0].length);
            const r = checkDeleteTarget(target, st);
            if (r) return r;
        }
    }
    CODE_SHELLS.lastIndex = 0;
    let m;
    while ((m = CODE_SHELLS.exec(code))) {
        const at = m.index + m[0].length;
        const list = readCodeArray(code, at);
        let words;
        if (list) words = list;
        else {
            const { word: first, end } = readCodeArg(code, at);
            if (first.dynamic) continue;
            const rest = code[end] === ',' ? readCodeArray(code, end + 1) : null;
            if (!rest) {
                const r = analyzeScript(first.text, 'bash', { ...st }, depth + 1);
                if (r) return r;
                continue;
            }
            words = [first, ...rest];
        }
        if (words.length) {
            const r = analyzeSegment({ ...newSeg(), words }, 'bash', { ...st }, depth + 1);
            if (r) return r;
        }
    }
    return null;
}

// --- entry points -------------------------------------------------------------------------------------------------

/**
 * Decide whether a shell command may run.
 * @param {string} command the command as the worker wrote it
 * @param {object} opts { cwd, root, roots, platform, env, home, dialect ('bash' | 'ps' | 'cmd'), fs }
 * @returns {{allow: true} | {allow: false, rule: string, target: string, message: string}}
 */
export function decide(command, opts = {}) {
    if (typeof command !== 'string' || !command.trim()) return ALLOW;
    const platform = opts.platform ?? process.platform;
    const win = platform === 'win32';
    const rootsIn = (opts.roots ?? [opts.root]).filter(Boolean);
    const fsx = { ...defaultFs, ...opts.fs };
    const roots = rootsIn.map(absRoot);
    const realRoots = roots.map((r) => {
        const x = fsx.realpath(r);
        return x ? normPath(fwd(x)) : r;
    });
    const st = {
        cwd: opts.cwd ? absRoot(opts.cwd) : (roots[0] ?? null), roots, realRoots, win,
        home: absRoot(opts.home ?? os.homedir()), env: opts.env ?? process.env, fs: fsx, pathconvOff: false,
        rootShow: rootsIn[0] ? fwd(String(rootsIn[0])) : 'the worktree',
    };
    const r = analyzeScript(command, opts.dialect ?? 'bash', st, 0);
    return r ?? ALLOW;
}

const DELETE_WORDS = /\b(rm|rmdir|rd|del|erase|remove-item|ri|find|rimraf|rmtree|rmSync|clean|docker|Delete)\b/i;

/**
 * The plugin's check for one OpenCode tool call: null to let it run, or the refusal (already logged).
 * The worker's folders come from the environment warriorgpt-delegate sets.
 */
export function guardToolCall(event, env = process.env, { log = appendLog, decideFn = decide } = {}) {
    const tool = String(event?.tool ?? '').toLowerCase();
    if (tool !== 'shell' && tool !== 'bash') return null;
    const input = event.input ?? {};
    const command = input.command ?? input.cmd;
    if (typeof command !== 'string') return null;
    const roots = [env.WARRIORGPT_GUARD_ROOT, env.WARRIORGPT_GUARD_RUN_DIR].filter(Boolean);
    if (!roots.length) roots.push(process.cwd());
    let cwd = env.WARRIORGPT_GUARD_CWD || roots[0];
    const workdir = input.workdir ?? input.cwd;
    if (typeof workdir === 'string' && workdir) cwd = path.isAbsolute(workdir) || /^[A-Za-z]:/.test(workdir) ? workdir : path.join(cwd, workdir);
    let verdict;
    try {
        verdict = decideFn(command, { cwd, roots, env });
    } catch (err) {
        verdict = DELETE_WORDS.test(command)
            ? refuse('guard-error', '', `refused: the delete guard could not read this command (${err.message}). ` +
                'Write the delete as its own plain command with literal paths inside the worktree.')
            : ALLOW;
    }
    if (verdict.allow) return null;
    try {
        log(env.WARRIORGPT_GUARD_LOG, {
            time: new Date().toISOString(), job: env.WARRIORGPT_GUARD_JOB || null, command, rule: verdict.rule,
            target: verdict.target, cwd,
        });
    } catch { /* a log that cannot be written never lets the command through */ }
    return verdict;
}

export function appendLog(file, entry) {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}
