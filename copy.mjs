// copy_files: place unmodified copies of existing local files (such as upstream files downloaded to a
// scratch folder) into a project, byte for byte, without the content passing through Claude or a model.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

const MAX_COPIES = 100;

// An absolute local path: not a URL, not relative. Returns an error line, or null when it is one.
function pathProblem(p, label) {
    if (typeof p !== 'string' || p.length === 0) {
        return `${label} must be a non-empty string`;
    }
    if (p.includes('://')) {
        return `${label} must be an absolute local path, not a URL: ${p}`;
    }
    if (!isAbsolute(p)) {
        return `${label} must be an absolute local path, not a relative path: ${p}`;
    }
    return null;
}

// The number of lines in a file; a last line without a final newline still counts.
function lineCount(path) {
    const text = readFileSync(path).toString('latin1');
    if (text === '') {
        return 0;
    }
    let n = 0;
    for (const ch of text) {
        if (ch === '\n') {
            n++;
        }
    }
    return text.endsWith('\n') ? n : n + 1;
}

// Check every copy before any is made, then copy them byte for byte. Returns { text } with one line per
// copy; throws with one line per problem otherwise.
export function copyFiles(args) {
    const copies = args?.copies;
    if (!Array.isArray(copies) || copies.length < 1 || copies.length > MAX_COPIES) {
        throw new Error(`copies must be an array of 1 to ${MAX_COPIES} objects, each {from, to} with absolute local paths`);
    }
    const overwrite = args?.overwrite === true;
    const problems = [];
    const planned = [];
    copies.forEach((c, i) => {
        const from = c?.from;
        const to = c?.to;
        const pf = pathProblem(from, `copies[${i}].from`);
        const pt = pathProblem(to, `copies[${i}].to`);
        if (pf) {
            problems.push(pf);
        }
        if (pt) {
            problems.push(pt);
        }
        if (pf || pt) {
            return;
        }
        let st;
        try {
            st = statSync(from);
        } catch {
            problems.push(`${from}: no such file`);
            return;
        }
        if (!st.isFile()) {
            problems.push(`${from}: not a regular file`);
            return;
        }
        let existed = false;
        if (existsSync(to)) {
            if (!overwrite) {
                problems.push(`${to}: already exists (pass overwrite: true to replace it)`);
                return;
            }
            existed = true;
        }
        planned.push({ from, to, existed });
    });
    if (problems.length) {
        throw new Error(problems.join('\n'));
    }
    const lines = [];
    for (const { from, to, existed } of planned) {
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
        lines.push(`${existed ? 'overwrote' : 'copied'} ${from} -> ${to} (${lineCount(to)} lines)`);
    }
    return { text: lines.join('\n') };
}
