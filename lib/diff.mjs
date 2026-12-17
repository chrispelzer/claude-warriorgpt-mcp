// A unified diff of the changed files, computed in-process (no git): line based, three lines of context,
// capped, so a result can be reviewed without running git diff.

// Above this many line-pairs the LCS is skipped and the changed middle is shown as one block of - and + lines.
const DP_LIMIT = 1_000_000;

const linesOf = (text) => {
    if (text === null || text === undefined || text === '') {
        return [];
    }
    const lines = text.split('\n');
    if (lines.at(-1) === '') {
        lines.pop(); // a trailing newline is not an extra empty line
    }
    return lines;
};

// Common prefix and suffix lines off both sides; the middle is what changed.
function trimCommon(a, b) {
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) {
        start++;
    }
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
        endA--;
        endB--;
    }
    return { start, midA: a.slice(start, endA), midB: b.slice(start, endB) };
}

// Longest-common-subsequence script for two line arrays: ops of ['=' | '-' | '+', line].
function lcsOps(a, b) {
    const n = a.length;
    const m = b.length;
    if (n * m > DP_LIMIT) {
        return [...a.map((l) => ['-', l]), ...b.map((l) => ['+', l])];
    }
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
        const row = i * w;
        const next = (i + 1) * w;
        for (let j = m - 1; j >= 0; j--) {
            dp[row + j] = a[i] === b[j] ? dp[next + j + 1] + 1 : Math.max(dp[next + j], dp[row + j + 1]);
        }
    }
    const ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            ops.push(['=', a[i]]);
            i++;
            j++;
        } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
            ops.push(['-', a[i]]);
            i++;
        } else {
            ops.push(['+', b[j]]);
            j++;
        }
    }
    while (i < n) {
        ops.push(['-', a[i++]]);
    }
    while (j < m) {
        ops.push(['+', b[j++]]);
    }
    return ops;
}

// The full op sequence: common prefix and suffix lines around the middle's script.
function fileOps(before, after) {
    const a = linesOf(before);
    const b = linesOf(after);
    const { start, midA, midB } = trimCommon(a, b);
    const ops = a.slice(0, start).map((l) => ['=', l]);
    ops.push(...lcsOps(midA, midB));
    const tail = a.length - start - midA.length;
    for (let k = 0; k < tail; k++) {
        ops.push(['=', a[a.length - tail + k]]);
    }
    return ops;
}

// Group the ops into hunks with ctx context lines on each side of every change.
function hunkLines(ops, ctx) {
    const changes = [];
    ops.forEach((op, i) => {
        if (op[0] !== '=') {
            changes.push(i);
        }
    });
    if (!changes.length) {
        return [];
    }
    const groups = [];
    let group = [changes[0]];
    for (let k = 1; k < changes.length; k++) {
        if (changes[k] - changes[k - 1] <= 2 * ctx) {
            group.push(changes[k]);
        } else {
            groups.push(group);
            group = [changes[k]];
        }
    }
    groups.push(group);
    const lines = [];
    for (const g of groups) {
        const from = Math.max(0, g[0] - ctx);
        const to = Math.min(ops.length - 1, g[g.length - 1] + ctx);
        let oldPos = 0;
        let newPos = 0;
        for (let k = 0; k < from; k++) {
            if (ops[k][0] === '+') {
                newPos++;
            } else {
                oldPos++;
                newPos++;
            }
        }
        let oldCount = 0;
        let newCount = 0;
        const body = [];
        for (let k = from; k <= to; k++) {
            const [tag, line] = ops[k];
            if (tag === '-') {
                oldCount++;
                body.push(`-${line}`);
            } else if (tag === '+') {
                newCount++;
                body.push(`+${line}`);
            } else {
                oldCount++;
                newCount++;
                body.push(` ${line}`);
            }
        }
        const oldRange = oldCount ? `${oldPos + 1},${oldCount}` : '0,0';
        const newRange = newCount ? `${newPos + 1},${newCount}` : '0,0';
        lines.push(`@@ -${oldRange} +${newRange} @@`);
        lines.push(...body);
    }
    return lines;
}

// changed: [{ path, created, before, after, identical }]; before/after are strings, before null for a new file.
// Returns the diff as one string of at most maxLines lines; when it is cut, the last line says to run git diff.
export function diffText(changed, { context = 3, maxLines = 300 } = {}) {
    const out = [];
    let cut = false;
    const push = (line) => {
        if (out.length >= maxLines) {
            cut = true;
            return false;
        }
        out.push(line);
        return true;
    };
    for (const f of changed) {
        if (cut) {
            break;
        }
        if (f.identical) {
            cut = !push(`--- ${f.path}`) || !push(`+++ ${f.path}`)
                || !push(`(identical to ${f.identical}, diff skipped)`);
            continue;
        }
        const hunk = hunkLines(fileOps(f.before, f.after), context);
        if (!hunk.length) {
            continue;
        }
        if (!push(`--- ${f.created ? '/dev/null' : f.path}`) || !push(`+++ ${f.path}`)) {
            cut = true;
            break;
        }
        for (const line of hunk) {
            if (!push(line)) {
                break;
            }
        }
    }
    if (cut) {
        out.push(`... diff cut at ${maxLines} lines; run git diff for the rest`);
    }
    return out.join('\n');
}
