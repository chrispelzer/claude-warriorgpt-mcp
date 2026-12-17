import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyFiles } from '../lib/copy.mjs';

let dir;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'warriorgpt-copy-test-'));
});

test('copies byte for byte and creates nested parent folders', () => {
    const from = join(dir, 'upstream.txt');
    const to = join(dir, 'project', 'src', 'deep', 'upstream.txt');
    writeFileSync(from, 'a\nb\nc\n');
    const res = copyFiles({ copies: [{ from, to }] });
    assert.equal(res.text, `copied ${from} -> ${to} (3 lines)`);
    assert.deepEqual(readFileSync(to), readFileSync(from));
    assert.equal(readFileSync(to, 'utf8'), 'a\nb\nc\n');
});

test('one call copies several files, one line each', () => {
    const one = join(dir, 'one.txt');
    const two = join(dir, 'two.txt');
    writeFileSync(one, 'x\n');
    writeFileSync(two, 'y');
    const res = copyFiles({ copies: [
        { from: one, to: join(dir, 'out', 'one.txt') },
        { from: two, to: join(dir, 'out', 'two.txt') },
    ] });
    assert.equal(res.text.split('\n').length, 2);
    assert.match(res.text, /^copied .*one\.txt -> .*one\.txt \(1 lines\)$/m);
    assert.match(res.text, /copied .*two\.txt -> .*two\.txt \(1 lines\)/);
});

test('refuses a relative path and a URL, copying nothing', () => {
    const from = join(dir, 'a.txt');
    writeFileSync(from, 'x\n');
    assert.throws(
        () => copyFiles({ copies: [{ from: 'relative/a.txt', to: join(dir, 'out.txt') }] }),
        /copies\[0\]\.from must be an absolute local path, not a relative path/,
    );
    assert.throws(
        () => copyFiles({ copies: [{ from, to: 'https://example.com/out.txt' }] }),
        /copies\[0\]\.to must be an absolute local path, not a URL/,
    );
    // Both problems come back in one error, one line each.
    assert.throws(
        () => copyFiles({ copies: [{ from: 'rel.txt', to: join(dir, 'a.txt') }, { from: 'https://x.example/y', to: join(dir, 'b.txt') }] }),
        (err) => err.message.includes('not a relative path') && err.message.includes('not a URL')
            && err.message.split('\n').length === 2,
    );
    assert.equal(existsSync(join(dir, 'out.txt')), false);
    assert.equal(existsSync(join(dir, 'a.txt')) && readFileSync(join(dir, 'a.txt'), 'utf8'), 'x\n');
});

test('a missing source copies nothing, not even the valid entries', () => {
    const good = join(dir, 'good.txt');
    const goodTo = join(dir, 'out', 'good.txt');
    const missing = join(dir, 'missing.txt');
    writeFileSync(good, 'g\n');
    assert.throws(
        () => copyFiles({ copies: [{ from: missing, to: join(dir, 'out', 'm.txt') }, { from: good, to: goodTo }] }),
        /no such file/,
    );
    assert.equal(existsSync(goodTo), false);
    assert.equal(existsSync(join(dir, 'out', 'm.txt')), false);
});

test('a directory source is refused', () => {
    const folder = join(dir, 'folder');
    mkdirSync(folder);
    assert.throws(
        () => copyFiles({ copies: [{ from: folder, to: join(dir, 'out.txt') }] }),
        /not a regular file/,
    );
    assert.equal(existsSync(join(dir, 'out.txt')), false);
});

test('an existing target is refused without overwrite and replaced with it', () => {
    const from = join(dir, 'from.txt');
    const to = join(dir, 'to.txt');
    writeFileSync(from, 'new\ncontent\n');
    writeFileSync(to, 'old\n');
    assert.throws(
        () => copyFiles({ copies: [{ from, to }] }),
        /already exists \(pass overwrite: true to replace it\)/,
    );
    assert.equal(readFileSync(to, 'utf8'), 'old\n');
    const res = copyFiles({ copies: [{ from, to }], overwrite: true });
    assert.equal(res.text, `overwrote ${from} -> ${to} (2 lines)`);
    assert.equal(readFileSync(to, 'utf8'), 'new\ncontent\n');
});

test('copies needs 1 to 100 entries', () => {
    const from = join(dir, 'a.txt');
    writeFileSync(from, 'x\n');
    assert.throws(() => copyFiles({}), /copies must be an array/);
    assert.throws(() => copyFiles({ copies: [] }), /copies must be an array/);
    assert.throws(() => copyFiles({ copies: Array.from({ length: 101 }, () => ({ from, to: join(dir, 'o.txt') })) }),
        /copies must be an array/);
});
