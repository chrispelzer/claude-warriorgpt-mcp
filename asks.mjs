// The "Asks:" header of a brief. Every brief names the ask(s) it answers on one header line near the top:
//   Asks: ask-20261211-2350-abc123, ask-20261211-2351-def456
//   Asks: none (lead's own records cleanup)
// start_warriorgpt_job and start_opencode_job refuse a brief without one unless the caller passes no_ask with a reason,
// and record what they read as asks, asks_state, asks_why and no_ask. This is the same parse, rule for rule, as
// Ask-Checked's (AskCheckedAsks.ps1) and the desk's, so a brief one accepts is never "missing" on the other:
//   - the header is the first line within the first 40 whose text, after trimming, starts with exactly "Asks:";
//   - an ask id is ask-<8 digits>-<4 digits>-<letters, digits, underscores>; ids may be split by commas, spaces or
//     both, and the same id twice counts once;
//   - "none" followed by a non-empty reason in parentheses is "none-given"; "Asks:" alone, "Asks: none" and
//     "Asks: none ()" are "missing", the same as no header at all.

import { closeSync, openSync, readSync } from 'node:fs';
import { UsageError } from './ask.mjs';

export const ASKS_HEADER_LINES = 40;
const RE_ASK_ID = /ask-[0-9]{8}-[0-9]{4}-[A-Za-z0-9_]+/g;
const RE_NONE_REASON = /^none\s*\(\s*(\S.*)\)$/;
// A brief file is read up to here; 40 lines never need more, and an instruction file can be a large reference.
const READ_BYTES = 64 * 1024;

// -> { asks: string[] (in order, each once), state: 'linked' | 'none-given' | 'missing', why: '' or the reason
// inside "none (...)", line: the header's 1-based line number, 0 when there is none }.
export function parseAsks(text) {
    const res = { asks: [], state: 'missing', why: '', line: 0 };
    let t = String(text ?? '');
    if (t.charCodeAt(0) === 0xFEFF) t = t.slice(1);
    const lines = t.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    let header = null;
    for (let i = 0; i < Math.min(lines.length, ASKS_HEADER_LINES); i++) {
        const line = lines[i].trim();
        if (line.startsWith('Asks:')) {
            header = line.slice(5).trim();
            res.line = i + 1;
            break;
        }
    }
    if (header === null) return res;
    const ids = [...new Set(header.match(RE_ASK_ID) || [])];
    if (ids.length) return { ...res, asks: ids, state: 'linked' };
    const none = RE_NONE_REASON.exec(header);
    if (none) return { ...res, state: 'none-given', why: none[1].trim() };
    return res;
}

function readHead(path) {
    let fd;
    try {
        fd = openSync(path, 'r');
        const buf = Buffer.alloc(READ_BYTES);
        const n = readSync(fd, buf, 0, READ_BYTES, 0);
        return buf.subarray(0, n).toString('utf8');
    } catch {
        return null;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

const tidy = (s) => String(s).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();

// Reads the Asks header from `brief` and then, when the brief has none, from each instruction file in order (the
// brief often only says "read the file", and the file is the real brief). Returns the four fields to record:
// { asks, asks_state, asks_why, no_ask }, and `header`, the line to put at the top of a brief that has none.
// Throws UsageError when there is no header and no no_ask reason.
export function resolveAsks({ brief, instructions = [], noAsk } = {}) {
    const given = noAsk !== undefined && noAsk !== null;
    if (given && typeof noAsk !== 'string') throw new UsageError('no_ask must be a string: why this run answers no ask');
    const noAskWhy = given ? tidy(noAsk) : '';
    if (given && !noAskWhy) throw new UsageError('no_ask needs a reason: no_ask "why this run answers no ask"');

    const own = parseAsks(brief);
    let head = own;
    if (head.state === 'missing') {
        for (const f of instructions) {
            const text = readHead(f);
            if (text === null) continue;
            const p = parseAsks(text);
            if (p.state !== 'missing') { head = p; break; }
        }
    }
    if (head.state === 'missing') {
        if (!given) {
            const where = own.line
                ? `its 'Asks:' line (line ${own.line}) names no ask id and no 'none (why)' reason`
                : `it has no 'Asks:' line in its first ${ASKS_HEADER_LINES} lines`;
            throw new UsageError(`the brief must name the ask it answers and ${where}; add 'Asks: ask-YYYYMMDD-HHMM-NNNN[, ...]' ` +
                `or 'Asks: none (why)', or pass no_ask "reason"`);
        }
        return { asks: [], asks_state: 'none-given', asks_why: noAskWhy, no_ask: noAskWhy, header: `Asks: none (${noAskWhy})` };
    }
    return {
        asks: head.asks, asks_state: head.state, asks_why: head.state === 'none-given' ? head.why : null,
        no_ask: given ? noAskWhy : null, header: null,
    };
}

// The header line for a brief written from these fields (the fallback worker's brief), or '' when there is none to say.
export function asksLine(f) {
    if (!f) return '';
    if (f.asks_state === 'linked' && f.asks?.length) return `Asks: ${f.asks.join(', ')}`;
    if (f.asks_state === 'none-given' && f.asks_why) return `Asks: none (${f.asks_why})`;
    return '';
}

// Just the four recorded fields.
export const asksFields = (r) => ({ asks: r.asks, asks_state: r.asks_state, asks_why: r.asks_why, no_ask: r.no_ask });
