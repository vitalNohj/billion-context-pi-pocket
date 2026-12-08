import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs, { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, unlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ContextEpochStore, PROOF_GRACE_MS } from '../billion-context-pi-pocket/context.mjs';
import { applyProofPlan, planProofs } from '../scripts/proof-collector.mjs';

const A = 'live-aaaaaaaaaaaaaaaa', B = 'live-bbbbbbbbbbbbbbbb';
const prefix = [`${A}:1`, `${B}:2`];
const grown = (store, id) => store.observe(id, A, false, prefix);
const initial = (store, id) => store.observe(id, A, false, prefix.slice(0, 1));
const old = Date.now() - PROOF_GRACE_MS * 2;
const age = (path, mtime = old) => utimes(path, new Date(mtime), new Date(mtime));
const markerText = marker => JSON.stringify({ format: 2, ...marker });
const script = join(import.meta.dirname, '..', 'scripts', 'collect-proofs.mjs');
const run = (store, ...args) => promisify(execFile)(process.execPath, [script, store, ...args]);

async function fixture(t) {
    const data = await mkdtemp(join(tmpdir(), 'bcp-proof-gc-'));
    t.after(() => rm(data, { recursive: true, force: true }));
    const path = join(data, 'bcp');
    const root = join(path, 'contexts');
    const proofs = join(root, 'proofs');
    const object = marker => join(proofs, `${marker.proof}.json`);
    const epoch = (id, n = 0) => join(root, 'epochs', `${id}.${n}.json`);
    return { data, path, root, proofs, object, epoch, store: new ContextEpochStore(root) };
}

async function orphan({ store, object }, id) {
    const first = await initial(store, id);
    await grown(store, id);
    await age(object(first));
    return first;
}

// Inject pauses at the real filesystem operations rather than relying on timing between publishers and collectors.
function intercept(t, method, handle) {
    const original = fs[method];
    const mocked = t.mock.method(fs, method, (...args) => handle(original, ...args));
    syncBuiltinESMExports();
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
}

test('sweep keeps both indexes as roots, age grace, and unknown entries', async t => {
    const fixtureData = await fixture(t);
    const { store, path, proofs, object, epoch } = fixtureData;
    const discard = await orphan(fixtureData, 12);
    const currentOnly = await initial(store, 13);
    await unlink(epoch(13));
    const epochOnly = await initial(store, 14);
    await store.observe(14, B, true, [`${B}:2`]);
    const shared = await initial(store, 15);
    const referencedByAnotherChat = await orphan(fixtureData, 16);
    // No live request or per-chat state for this archived chat. Its marker alone is a root.
    await writeFile(store.file(99), markerText(referencedByAnotherChat));
    const recent = await initial(store, 17);
    await grown(store, 17);
    for (const marker of [currentOnly, epochOnly, shared, referencedByAnotherChat]) await age(object(marker));

    const sidecar = join(path, '12.jsonl.acp.json');
    const unknown = join(proofs, 'unrecognized.json');
    const linkName = join(proofs, `${'a'.repeat(64)}.json`);
    const hardlink = join(proofs, `${'b'.repeat(64)}.json`);
    const directory = join(proofs, `${'c'.repeat(64)}.json`);
    const oversized = join(proofs, `${'d'.repeat(64)}.json`);
    const empty = join(proofs, `${'e'.repeat(64)}.json`);
    await writeFile(sidecar, 'KEEP_STATE');
    await writeFile(unknown, 'KEEP_UNKNOWN');
    await writeFile(oversized, '');
    await truncate(oversized, 128 * 1024 * 1024 + 1);
    await writeFile(empty, '');
    await symlink(sidecar, linkName);
    await link(sidecar, hardlink);
    await mkdir(directory);
    await writeFile(join(directory, 'nested'), 'KEEP_NESTED');
    for (const path of [unknown, hardlink, directory, sidecar, oversized, empty]) await age(path);

    const bytes = (await stat(object(discard))).size;
    assert.deepEqual(await store.collectProofs(), { count: 1, bytes });
    await assert.rejects(stat(object(discard)), { code: 'ENOENT' });
    for (const marker of [currentOnly, epochOnly, shared, recent, referencedByAnotherChat]) assert.ok(await stat(object(marker)));
    assert.equal(await readFile(unknown, 'utf8'), 'KEEP_UNKNOWN');
    assert.equal(await readFile(linkName, 'utf8'), 'KEEP_STATE');
    assert.equal(await readFile(hardlink, 'utf8'), 'KEEP_STATE');
    assert.equal(await readFile(sidecar, 'utf8'), 'KEEP_STATE');
    assert.equal(await readFile(join(directory, 'nested'), 'utf8'), 'KEEP_NESTED');
    assert.ok(await stat(oversized));
    assert.ok(await stat(empty));
    assert.equal((await store.read(12)).epoch, 0);
});

test('unknown marker formats fail closed without changing other chats', async t => {
    const fixtureData = await fixture(t);
    const { store, object } = fixtureData;
    const first = await orphan(fixtureData, 12);
    await writeFile(store.file(99), JSON.stringify({ format: 3, proof: first.proof }));
    await assert.rejects(store.collectProofs(), /Invalid context marker/);
    assert.ok(await stat(object(first)));
    assert.ok((await initial(store, 13)).proof);
});

test('a sweep must sync the indexes before it can unlink a proof', async t => {
    const fixtureData = await fixture(t);
    const { store, root, object } = fixtureData;
    const before = await orphan(fixtureData, 12);
    let fail = true;
    intercept(t, 'open', async (open, path, ...args) => {
        const handle = await open(path, ...args);
        if (path === root && fail) handle.sync = async () => { throw new Error('directory sync failed'); };
        return handle;
    });
    await assert.rejects(store.collectProofs(), /directory sync failed/);
    assert.ok(await stat(object(before)));
    assert.ok((await initial(store, 13)).proof);
    fail = false;
    assert.equal((await store.collectProofs()).count, 1);
});

test('an interrupted publication leaves both the old current proof and new epoch proof rooted', async t => {
    const { store, epoch, object } = await fixture(t);
    const before = await initial(store, 12);
    intercept(t, 'rename', (rename, from, to) => {
        if (to === store.file(12)) throw new Error('interrupted current-marker rename');
        return rename(from, to);
    });
    await assert.rejects(grown(store, 12), /interrupted current-marker rename/);
    const archived = JSON.parse(await readFile(epoch(12), 'utf8'));
    assert.notEqual(archived.proof, before.proof);
    for (const marker of [before, archived]) await age(object(marker));
    assert.equal((await store.collectProofs()).count, 0);
    assert.equal((await store.read(12)).proof, before.proof);
    assert.ok(await stat(object(archived)));
});

test('a collector protects an old proof republished after its root scan, including across helper reloads', { timeout: 5000 }, async t => {
    const { root, proofs, store, object, epoch } = await fixture(t);
    const before = await initial(store, 12);
    const after = await grown(store, 12);
    await age(object(after));
    // Restore the old markers so that the next publish can reuse the now old, unreferenced object.
    await writeFile(store.file(12), markerText(before));
    await writeFile(epoch(12), markerText(before));
    const inode = (await stat(object(after))).ino;
    const paused = Promise.withResolvers();
    const release = Promise.withResolvers();
    intercept(t, 'opendir', async (opendir, path, ...args) => {
        if (path === proofs) { paused.resolve(); await release.promise; }
        return opendir(path, ...args);
    });
    const collecting = store.collectProofs();
    await paused.promise;
    try {
        const reloaded = await import('../billion-context-pi-pocket/context.mjs?reload');
        const published = await grown(new reloaded.ContextEpochStore(root), 12);
        assert.equal(published.proof, after.proof);
    } finally { release.resolve(); }
    assert.equal((await collecting).count, 0);
    assert.equal((await stat(object(after))).ino, inode, 'it reused the object and the sweep did not unlink it');
    assert.equal((await store.read(12)).proof, after.proof);
});

test('a reader can finish reading an opened proof after publication and unlink', { timeout: 5000 }, async t => {
    const { store, root, object } = await fixture(t);
    const before = await initial(store, 12);
    await age(object(before));
    const paused = Promise.withResolvers();
    const release = Promise.withResolvers();
    let first = true;
    intercept(t, 'open', async (open, path, ...args) => {
        const file = await open(path, ...args);
        if (path === object(before) && first) {
            first = false;
            const read = file.read.bind(file);
            file.read = async (...args) => { paused.resolve(); await release.promise; return read(...args); };
        }
        return file;
    });
    const reading = store.read(12);
    await paused.promise;
    try {
        await grown(new ContextEpochStore(root), 12);
        assert.equal((await store.collectProofs()).count, 1);
        await assert.rejects(stat(object(before)), { code: 'ENOENT' });
    } finally { release.resolve(); }
    const resolved = await reading;
    assert.equal(resolved.proof, before.proof);
    assert.equal(await store.fits(12, resolved, [[A, '1']]), true);
});

test('archive fitting uses the validated snapshot after its epoch pointer moves', async t => {
    const { store, object } = await fixture(t);
    const before = await initial(store, 12);
    const candidates = store.archived(12, before.boundary);
    const { value: held } = await candidates.next();
    await candidates.return();
    await age(object(before));
    await grown(store, 12);
    assert.equal((await store.collectProofs()).count, 1);
    await assert.rejects(stat(object(before)), { code: 'ENOENT' });
    assert.equal(await store.fits(12, held, [[A, '1']]), true);
    assert.equal(await store.fits(12, held, [[B, '2']]), false);
});

test('archive lookup resolves proofs newest first without reading unused candidates', async t => {
    const { store, object } = await fixture(t);
    const first = await initial(store, 12);
    const middle = await store.repair(12, 2, prefix.slice(0, 1), [[A, '1']]);
    const latest = await store.repair(12, 10, prefix.slice(0, 1), [[A, '1']]);
    const files = new Set([first, middle, latest].map(object));
    const opened = [];
    intercept(t, 'open', (open, path, ...args) => {
        if (files.has(path)) opened.push(path);
        return open(path, ...args);
    });
    const candidates = store.archived(12, first.boundary);
    const { value: candidate } = await candidates.next();
    assert.equal(candidate.epoch, 10);
    assert.equal(await store.fits(12, candidate, [[A, '1']]), true);
    await candidates.return();
    assert.deepEqual(opened, [object(latest)]);
});

test('CLI defaults to dry-run and refuses apply without acknowledgement or with a Pocket lock', async t => {
    const fixtureData = await fixture(t);
    const { path, data, proofs, object } = fixtureData;
    const before = await orphan(fixtureData, 12);
    const size = (await stat(object(before))).size;
    const names = (await readdir(proofs)).sort();
    await assert.rejects(run(path, '--apply'), { code: 2 });
    for (const lock of ['harness.lock', 'launcher.lock']) {
        const lockFile = join(data, lock);
        await writeFile(lockFile, String(process.pid));
        const { stdout } = await run(path);
        assert.match(stdout, /^mode: dry-run\ngraceHours: 24/m);
        assert.match(stdout, new RegExp(`^toDelete:\\n  count: 1\\n  bytes: ${size}$`, 'm'));
        await assert.rejects(run(path, '--apply', '--server-stopped'), error => error.code === 1 && error.stdout.includes(lock));
        assert.deepEqual((await readdir(proofs)).sort(), names);
        await unlink(lockFile);
    }
    const { stdout } = await run(path, '--apply', '--server-stopped');
    assert.match(stdout, /^deleted:\n  count: 1$/m);
    await assert.rejects(stat(object(before)), { code: 'ENOENT' });
});

test('offline apply uses both fresh indexes and fresh proof age, not the dry-run decision', async t => {
    const fixtureData = await fixture(t);
    const { path, store, epoch, object } = fixtureData;
    const [current, archived, renewed, discard] = await Promise.all([12, 13, 14, 15].map(id => orphan(fixtureData, id)));
    const plan = await planProofs(path, Date.now() - PROOF_GRACE_MS, true);
    assert.equal(plan.report.toDelete.count, 4);
    await writeFile(store.file(12), markerText(current));
    await writeFile(epoch(13), markerText(archived));
    await age(object(renewed), Date.now());
    const size = (await stat(object(discard))).size;
    const applied = await applyProofPlan(path, plan);
    assert.equal(applied.count, 1);
    assert.equal(applied.bytes, size);
    for (const marker of [current, archived, renewed]) assert.ok(await stat(object(marker)));
    await assert.rejects(stat(object(discard)), { code: 'ENOENT' });
});
