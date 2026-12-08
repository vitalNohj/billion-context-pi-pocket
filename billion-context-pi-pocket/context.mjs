import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, rename, unlink, readdir } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const EMPTY_HEAD = 'live-0000000000000000';
const HEX = /^[a-f0-9]{64}(?![\s\S])/;
const HEAD = /^live-[a-f0-9]{16}(?![\s\S])/;
const MAX_PROOF = 128 * 1024 * 1024;
const MAX_MARKER = 4096;
export const PROOF_GRACE_MS = 24 * 60 * 60 * 1000;
const SWEEP_BATCH = 64;
export const digest = prefix => createHash('sha256').update(JSON.stringify(prefix)).digest('hex');
export const sameMarker = (a, b) => ['epoch', 'head', 'prefixLength', 'prefixHash', 'proof', 'boundary', 'generation', 'replayFloor'].every(key => a[key] === b[key]);
// Reloaded helpers/wrappers share commit lines per chat and per store.
const lockKey = Symbol.for('billion-context-pi-pocket.context-commits');
const gcKey = Symbol.for('billion-context-pi-pocket.proof-sweeps');
// A hot upgrade from a pre-collection helper can leave readers and writers that do not take the store lock.
const collection = globalThis[gcKey] ??= { enabled: !globalThis[lockKey], sweeps: new Map() };
const commits = globalThis[lockKey] ??= new Map();
async function commitLine(key, action) {
    const previous = commits.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    commits.set(key, current);
    try { await previous; return await action(); }
    finally { release(); if (commits.get(key) === current) commits.delete(key); }
}

export async function directory(path, create) {
    const absolute = resolve(path);
    let current = parse(absolute).root;
    for (const part of absolute.slice(current.length).split(sep).filter(Boolean)) {
        current = join(current, part);
        let info;
        try { info = await lstat(current); }
        catch (error) {
            if (error.code !== 'ENOENT') throw error;
            if (!create) return false;
            try { await mkdir(current, { mode: 0o700 }); }
            catch (creation) { if (creation.code !== 'EEXIST') throw creation; }
            info = await lstat(current);
        }
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe context-marker directory');
    }
    return true;
}
async function boundedOpen(target, maximum, label) {
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = await file.stat();
        if (!info.isFile() || info.size > maximum || info.nlink !== 1) throw new Error(`Unsafe ${label} file`);
        return { file, length: info.size };
    } catch (error) { await file.close(); throw error; }
}
async function readOpened({ file, length }, label) {
    try {
        const bytes = Buffer.alloc(length + 1);
        let size = 0;
        while (size < bytes.length) {
            const result = await file.read(bytes, size, bytes.length - size, null);
            if (!result.bytesRead) break;
            size += result.bytesRead;
        }
        if (size > length) throw new Error(`Unsafe ${label} file size`);
        return bytes.subarray(0, size).toString('utf8');
    } finally { await file.close(); }
}
export async function boundedRead(target, maximum, label) {
    return readOpened(await boundedOpen(target, maximum, label), label);
}
async function atomic(target, content, signal) {
    signal?.throwIfAborted();
    const temporary = join(dirname(target), `.context-${randomBytes(16).toString('hex')}.tmp`);
    const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
        await file.writeFile(content);
        await file.sync();
        await file.close();
        signal?.throwIfAborted();
        await rename(temporary, target);
    } catch (error) {
        await file.close().catch(() => {});
        await unlink(temporary).catch(() => {});
        throw error;
    }
}
function multiset(instances) {
    const values = new Map();
    for (const instance of instances) {
        if (!Array.isArray(instance) || instance.length !== 2 || typeof instance[0] !== 'string' || instance[0].length > 512
            || typeof instance[1] !== 'string' || instance[1].length > 512) throw new Error('Invalid context instances');
        const key = JSON.stringify(instance);
        values.set(key, (values.get(key) ?? 0) + 1);
    }
    return [...values].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, count]) => [...JSON.parse(key), count]);
}
function contains(previous, current) {
    const present = new Map(current.map(([id, time, count]) => [JSON.stringify([id, time]), count]));
    return previous.every(([id, time, count]) => (present.get(JSON.stringify([id, time])) ?? 0) >= count);
}
const count = entries => entries.reduce((sum, entry) => sum + entry[2], 0);
function markerValue(value) {
    if (!value || ![1, 2].includes(value.format) || !Number.isSafeInteger(value.epoch) || value.epoch < 0 || !HEAD.test(value.head)) throw new Error('Invalid context marker');
    const hasProof = value.prefixLength !== undefined || value.prefixHash !== undefined;
    if (hasProof && (!Number.isSafeInteger(value.prefixLength) || value.prefixLength < 0 || !HEX.test(value.prefixHash))) throw new Error('Invalid context-prefix proof');
    if (value.generation !== undefined && (!Number.isSafeInteger(value.generation) || value.generation < 0)) throw new Error('Invalid repair generation');
    if (value.replayFloor !== undefined && (!Number.isSafeInteger(value.replayFloor) || value.replayFloor < 0 || value.replayFloor > value.epoch)) throw new Error('Invalid context replay floor');
    if (value.format === 2 && (typeof value.proof !== 'string' || !HEX.test(value.proof)
        || typeof value.boundary !== 'string' || !HEX.test(value.boundary))) throw new Error('Invalid context-proof pointer');
    return { epoch: value.epoch, head: value.head, ...(hasProof ? { prefixLength: value.prefixLength, prefixHash: value.prefixHash } : {}),
        ...(value.generation === undefined ? {} : { generation: value.generation }),
        ...(value.replayFloor === undefined ? {} : { replayFloor: value.replayFloor }),
        ...(value.format === 2 ? { proof: value.proof, boundary: value.boundary } : {}) };
}

const currentName = /^[1-9][0-9]*\.json(?![\s\S])/;
const epochName = /^([1-9][0-9]*)\.([0-9]+)\.json(?![\s\S])/;
const emptyRoots = () => ({ current: new Set(), epochs: new Set() });
const proofFileHash = name => name.endsWith('.json') && HEX.test(name.slice(0, -5)) ? name.slice(0, -5) : undefined;
const isRoot = (hash, roots) => roots.current.has(hash) || roots.epochs.has(hash);
const readMarker = async path => markerValue(JSON.parse(await boundedRead(path, MAX_MARKER, 'context-marker')));

/** All on-disk markers are roots, regardless of the chat's status. A bad marker aborts collection. */
export async function proofRoots(root, roots = emptyRoots(), signal) {
    for (const [folder, pattern, keep] of [[root, currentName, roots.current], [join(root, 'epochs'), epochName, roots.epochs]]) {
        if (!await directory(folder, false)) continue;
        for (const name of await readdir(folder)) {
            signal?.throwIfAborted();
            const match = pattern.exec(name);
            if (!match) continue;
            const marker = await readMarker(join(folder, name));
            if (match[1] && name !== `${match[1]}.${marker.epoch}.json`) throw new Error('Invalid archived context epoch');
            if (marker.proof) keep.add(marker.proof);
        }
    }
    return roots;
}
async function entryStat(path) {
    try { return await lstat(path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}
export async function* proofEntries(root, signal) {
    const folder = join(root, 'proofs');
    if (!await directory(folder, false)) return;
    for await (const { name } of await opendir(folder)) {
        signal?.throwIfAborted();
        const info = await entryStat(join(folder, name));
        if (info) yield { name, info };
    }
}
export function proofDisposition(name, info, roots, cutoff) {
    const hash = proofFileHash(name);
    if (!hash || !info.isFile() || info.nlink !== 1 || info.size === 0 || info.size > MAX_PROOF) return 'unrecognized';
    if (roots.current.has(hash)) return 'current';
    if (roots.epochs.has(hash)) return 'epoch';
    return info.mtimeMs >= cutoff ? 'recent' : 'toDelete';
}
export async function removeOrphanProof(root, name, roots, cutoff, signal) {
    const hash = proofFileHash(name);
    if (!hash || isRoot(hash, roots)) return;
    const target = join(root, 'proofs', name);
    const info = await entryStat(target);
    if (!info || proofDisposition(name, info, roots, cutoff) !== 'toDelete') return;
    signal?.throwIfAborted();
    await unlink(target);
    return info;
}

/** Make prior file renames durable before unlinking anything they used to reference. */
export async function syncProofIndexes(root) {
    for (const folder of [join(root, 'proofs'), join(root, 'epochs'), root]) {
        if (!await directory(folder, false)) continue;
        const handle = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await handle.sync(); }
        finally { await handle.close(); }
    }
}

function checkProofBinding(proof, id, marker) {
    if (proof.format !== 1 || proof.conversationId !== String(id) || proof.epoch !== marker.epoch || proof.head !== marker.head
        || proof.boundary !== marker.boundary || proof.replayFloor !== marker.replayFloor) throw new Error('Invalid context proof');
}

/** Request-message-only boundary witness. No unbounded native-head read is treated as request provenance. */
export class ContextEpochStore {
    #lastProof;
    #resolvedProofs = new WeakMap();
    constructor(root) { this.root = resolve(root); }
    file(id) {
        const value = String(id);
        if (!/^[1-9][0-9]*(?![\s\S])/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid conversation ID');
        return join(this.root, `${value}.json`);
    }
    async read(id) {
        const target = this.file(id);
        return this.#resolveMarker(id, async () => {
            if (!await directory(this.root, false)) return { epoch: 0 };
            try { return await readMarker(target); }
            catch (error) { if (error.code === 'ENOENT') return { epoch: 0 }; throw error; }
        });
    }
    async #resolveMarker(id, resolveMarker) {
        // Acquire the file handle before letting a collector unlink its name. Read the bytes off the lock.
        const { marker, opened } = await commitLine(this.root, async () => {
            const marker = await resolveMarker();
            return { marker, opened: marker?.proof ? await this.#openProof(marker.proof) : undefined };
        });
        if (opened) this.#resolvedProofs.set(marker, { hash: marker.proof, proof: await this.#readProof(id, marker, opened) });
        return marker;
    }
    async #openProof(hash) {
        if (typeof hash !== 'string' || !HEX.test(hash)) throw new Error('Invalid context-proof pointer');
        const folder = join(this.root, 'proofs');
        if (!await directory(folder, false)) throw new Error('Missing context proof; explicit repair required');
        return boundedOpen(join(folder, `${hash}.json`), MAX_PROOF, 'context-proof');
    }
    async #readProof(id, marker, opened) {
        const hash = marker.proof;
        const text = await readOpened(opened, 'context-proof');
        if (createHash('sha256').update(text).digest('hex') !== hash) throw new Error('Context proof hash mismatch; explicit repair required');
        // Fresh resolutions always verify the disk bytes; reuse only already parsed, immutable data.
        const cached = this.#lastProof?.hash === hash ? this.#lastProof.value.deref() : undefined;
        const proof = cached ?? JSON.parse(text);
        checkProofBinding(proof, id, marker);
        if (!cached) {
            if (!Array.isArray(proof.instances) || proof.instances.some(entry => !Array.isArray(entry) || entry.length !== 3
                || typeof entry[0] !== 'string' || entry[0].length > 512 || typeof entry[1] !== 'string' || entry[1].length > 512 || !Number.isSafeInteger(entry[2]) || entry[2] <= 0)
                || new Set(proof.instances.map(([id, time]) => JSON.stringify([id, time]))).size !== proof.instances.length) throw new Error('Invalid context proof');
            this.#lastProof = { hash, value: new WeakRef(proof) };
        }
        return proof;
    }
    async #publish(id, next, instances, signal) {
        const proof = instances === undefined ? undefined : { format: 1, conversationId: String(id), epoch: next.epoch, head: next.head, boundary: next.boundary, instances,
            ...(next.replayFloor === undefined ? {} : { replayFloor: next.replayFloor }) };
        const text = proof && JSON.stringify(proof);
        if (text) {
            if (Buffer.byteLength(text) > MAX_PROOF) throw new Error('Context proof too large');
            next.proof = createHash('sha256').update(text).digest('hex');
        }
        return commitLine(this.root, async () => {
            const sweep = collection.sweeps.get(this.root);
            if (sweep) {
                sweep.dirty = true;
                // The scan need not see a moving pointer: protect every target published during it,
                // including an old content-addressed object that this publish reuses.
                if (next.proof) sweep.roots.current.add(next.proof);
            }
            await directory(this.root, true);
            if (text) {
                const folder = join(this.root, 'proofs');
                await directory(folder, true);
                const target = join(folder, `${next.proof}.json`);
                try {
                    if (await boundedRead(target, MAX_PROOF, 'context-proof') !== text) throw new Error('Context proof hash mismatch');
                } catch (error) {
                    if (error.code !== 'ENOENT') throw error;
                    await atomic(target, text, signal);
                }
            }
            const marker = { format: next.proof ? 2 : 1, ...next };
            const archives = join(this.root, 'epochs');
            await directory(archives, true);
            await atomic(join(archives, `${id}.${next.epoch}.json`), JSON.stringify(marker), signal);
            await atomic(this.file(id), JSON.stringify(marker) + '\n', signal); // A superseded proof loses its last root here, not on proof creation.
            if (proof) this.#resolvedProofs.set(next, { hash: next.proof, proof });
            return next;
        });
    }
    async *archived(id, boundary) {
        this.file(id);
        const folder = join(this.root, 'epochs');
        if (!await directory(folder, false)) return;
        const candidates = (await readdir(folder)).flatMap(name => {
            const match = epochName.exec(name);
            return match?.[1] === String(id) ? [{ name, epoch: Number(match[2]) }] : [];
        }).sort((a, b) => b.epoch - a.epoch);
        // Resolve one proof at a time. The caller can stop after the first usable epoch.
        for (const { name } of candidates) {
            const resolved = await this.#resolveMarker(id, async () => {
                const marker = await readMarker(join(folder, name));
                if (name !== `${id}.${marker.epoch}.json`) throw new Error('Invalid archived context epoch');
                if (marker.proof && marker.boundary === boundary) return marker;
            });
            if (resolved) yield resolved;
        }
    }
    async fits(id, marker, instances) {
        if (!marker.proof) return false;
        const snapshot = this.#resolvedProofs.get(marker);
        // A resolved marker can outlive the pointer in its index. Keep its validated proof only as long as the marker lives.
        const proof = snapshot?.hash === marker.proof ? snapshot.proof
            : await this.#readProof(id, marker, await commitLine(this.root, () => this.#openProof(marker.proof)));
        checkProofBinding(proof, id, marker);
        return contains(proof.instances, multiset(instances));
    }
    async collectProofs({ cutoff = Date.now() - PROOF_GRACE_MS, signal } = {}) {
        if (!collection.enabled) throw new Error('Restart Pi Pocket to enable proof collection after upgrading from an older add-on');
        const sweep = { roots: emptyRoots(), dirty: true };
        const started = await commitLine(this.root, () => {
            if (collection.sweeps.has(this.root)) return false;
            collection.sweeps.set(this.root, sweep);
            return true;
        });
        if (!started) return;
        const result = { count: 0, bytes: 0 };
        const names = [];
        const removeBatch = async () => {
            if (!names.length) return;
            await commitLine(this.root, async () => {
                signal?.throwIfAborted();
                if (sweep.dirty) {
                    await syncProofIndexes(this.root);
                    sweep.dirty = false;
                }
                for (const name of names) {
                    const info = await removeOrphanProof(this.root, name, sweep.roots, cutoff, signal);
                    if (info) { result.count++; result.bytes += info.size; }
                }
            });
            names.length = 0;
        };
        try {
            await proofRoots(this.root, sweep.roots, signal);
            let scanned = 0;
            for await (const { name, info } of proofEntries(this.root, signal)) {
                if (proofDisposition(name, info, sweep.roots, cutoff) === 'toDelete') names.push(name);
                if (++scanned % SWEEP_BATCH === 0) {
                    await removeBatch();
                    await delay(5, undefined, { signal }); // Keep I/O pressure and time on the store lock bounded.
                }
            }
            await removeBatch();
            return result;
        } finally { collection.sweeps.delete(this.root); }
    }
    async observe(id, head, reset = false, prefix, options = {}) {
        return commitLine(this.file(id), () => this.#observeLocked(id, head, reset, prefix, options));
    }
    async #observeLocked(id, head, reset, prefix, options) {
        const previous = await this.read(id);
        if (options.expected && !sameMarker(previous, options.expected)) throw new Error('Context changed while preparing request; retry with current context');
        if (prefix !== undefined && (!Array.isArray(prefix) || prefix.some(value => typeof value !== 'string' || value.length > 512))) throw new Error('Invalid context prefix');
        if (head === undefined) {
            if (prefix === undefined) return previous;
            if (prefix.length) throw new Error('A non-empty context requires a head');
            if (previous.head === undefined && !reset) return previous;
            head = previous.head ?? EMPTY_HEAD;
        }
        if (!HEAD.test(head)) throw new Error('Invalid context identity');
        const instances = prefix === undefined ? undefined : multiset(options.instances ?? prefix.map(value => {
            const split = value.lastIndexOf(':');
            return [value.slice(0, split), value.slice(split + 1)];
        }));
        const old = this.#resolvedProofs.get(previous)?.proof;
        let verified = false;
        let legacyBoundary = false;
        if (!reset && instances !== undefined && old) verified = contains(old.instances, instances);
        else if (!reset && prefix !== undefined && previous.prefixLength !== undefined) {
            verified = [prefix, ...(options.legacyOrders ?? [])].some(order => order.length >= previous.prefixLength && digest(order.slice(0, previous.prefixLength)) === previous.prefixHash);
            if (!verified) {
                // Fewer instances cannot be a permutation. Otherwise retain ambiguous migration files,
                // except when a complete saved pass proves missing IDs or the user explicitly restores raw history.
                legacyBoundary = prefix.length < previous.prefixLength || options.incompatibleLegacy === true || options.allowLegacyReset === true;
                if (!legacyBoundary) throw new Error('Legacy context digest cannot be proved; explicit repair required (files retained)');
            }
        }
        else if (!reset && prefix !== undefined && previous.head !== undefined && previous.prefixLength === undefined) {
            // Head-only releases stored no counts/timestamps. Retain their compatibility fallback,
            // but require the old anchor (or its exact proven alias) to occur in the current request.
            verified = options.legacyHeadProved === true || prefix.some(value => value.startsWith(`${previous.head}:`));
        }
        const becameEmpty = instances?.length === 0 && previous.head !== undefined && (old ? count(old.instances) !== 0 : previous.prefixLength !== 0);
        const mismatch = old && instances !== undefined && !verified;
        const changedHead = previous.head !== undefined && previous.head !== head && previous.prefixLength !== 0 && !verified;
        const changed = reset || mismatch || becameEmpty || changedHead || legacyBoundary
            || (options.incompatibleLegacy === true && previous.prefixLength === undefined);
        const minimum = previous.epoch + Number(changed);
        const epoch = changed && options.allocateEpoch ? await options.allocateEpoch(minimum) : minimum;
        if (!Number.isSafeInteger(epoch) || epoch < minimum) throw new Error('Context epoch exhausted');
        const anchor = !changed && previous.head !== undefined && previous.prefixLength !== 0 ? previous.head : head;
        const proof = prefix !== undefined ? { prefixLength: prefix.length, prefixHash: digest(prefix) }
            : !changed && previous.prefixLength !== undefined ? { prefixLength: previous.prefixLength, prefixHash: previous.prefixHash } : {};
        const boundary = changed || !previous.boundary ? randomBytes(32).toString('hex') : previous.boundary;
        // A verified permutation must not churn the marker or the stable checkpoint anchor.
        if (!changed && old && instances && digest(old.instances) === digest(instances)) return previous;
        if (previous.epoch === epoch && previous.head === anchor && prefix === undefined) return previous;
        const replayFloor = changed && prefix !== undefined ? epoch : previous.replayFloor;
        return this.#publish(id, { epoch, head: anchor, ...proof, ...(!changed && previous.generation !== undefined ? { generation: previous.generation } : {}),
            ...(replayFloor === undefined ? {} : { replayFloor }), ...(instances ? { boundary } : {}) }, instances, options.signal);
    }
    /** A proven derived state selects a fresh epoch but retains its native boundary witness. */
    async repair(id, epoch, prefix, instances, signal, expected) {
        return commitLine(this.file(id), () => this.#repairLocked(id, epoch, prefix, instances, signal, expected));
    }
    async #repairLocked(id, epoch, prefix, instances, signal, expected) {
        const previous = await this.read(id);
        if (expected && !sameMarker(previous, expected)) throw new Error('Context changed during repair; retry required');
        if (!Number.isSafeInteger(epoch) || epoch <= previous.epoch || !previous.boundary) throw new Error('Invalid context repair epoch');
        return this.#publish(id, { epoch, head: previous.head, boundary: previous.boundary, prefixLength: prefix.length, prefixHash: digest(prefix),
            ...(previous.replayFloor === undefined ? {} : { replayFloor: previous.replayFloor }) }, multiset(instances), signal);
    }
}
