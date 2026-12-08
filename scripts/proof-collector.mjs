import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { directory, proofDisposition, proofEntries, proofRoots, removeOrphanProof, syncProofIndexes } from '../billion-context-pi-pocket/context.mjs';

export const tally = () => ({ count: 0, bytes: 0, allocatedBytes: 0 });
function account(total, info) {
    total.count++;
    total.bytes += info.size;
    total.allocatedBytes += (info.blocks ?? 0) * 512;
}

export async function planProofs(store, cutoff, listCandidates = false) {
    const root = join(store, 'contexts');
    if (!await directory(join(root, 'proofs'), false)) throw new Error('The store path has no contexts/proofs directory');
    const roots = await proofRoots(root);
    const report = { current: tally(), epoch: tally(), recent: tally(), unrecognized: tally(), toDelete: tally() };
    const candidates = listCandidates ? [] : undefined;
    for await (const { name, info } of proofEntries(root)) {
        const reason = proofDisposition(name, info, roots, cutoff);
        account(report[reason], info);
        if (reason === 'toDelete') candidates?.push(name);
    }
    return { report, candidates, cutoff };
}

export async function assertServerStopped(store) {
    for (const name of ['harness.lock', 'launcher.lock']) {
        try { await lstat(join(dirname(store), name)); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        // Do not interpret PIDs or remove a stale lock. An ambiguous lock is also a reason to refuse.
        throw new Error(`Pocket data directory contains ${name}; cannot verify that Pocket is stopped`);
    }
}

export async function applyProofPlan(store, { cutoff, candidates }, deleted = tally()) {
    await assertServerStopped(store);
    if (!candidates.length) return deleted;
    const root = join(store, 'contexts');
    await syncProofIndexes(root);
    const roots = await proofRoots(root); // Never delete from a root snapshot taken during candidate discovery.
    for (const [i, name] of candidates.entries()) {
        if (i % 64 === 0) await assertServerStopped(store);
        const info = await removeOrphanProof(root, name, roots, cutoff);
        if (info) account(deleted, info);
    }
    return deleted;
}
