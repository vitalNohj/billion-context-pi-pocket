import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { PROOF_GRACE_MS } from '../billion-context-pi-pocket/context.mjs';
import { applyProofPlan, assertServerStopped, planProofs, tally } from './proof-collector.mjs';

const HOUR_MS = 60 * 60 * 1000;
const help = `Usage: node scripts/collect-proofs.mjs <store-path> [--dry-run | --apply --server-stopped] [--grace-hours <hours>]

<store-path>    Directory containing contexts/proofs, directly under the Pocket data directory
--dry-run       Report what would be removed without changing files (default)
--apply         Remove only the verified, unreferenced proof files
--server-stopped  Confirm that Pocket and any launcher or other writer will stay stopped
--grace-hours   Keep proofs at least this recent; non-negative number, default 24
--help          Print this help

Examples:
  node scripts/collect-proofs.mjs ~/.pi-pocket/billion-context-pi-pocket-runtime
  node scripts/collect-proofs.mjs ~/.pi-pocket/billion-context-pi-pocket-runtime --apply --server-stopped`;

function parse(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
        'dry-run': { type: 'boolean' },
        apply: { type: 'boolean' },
        'server-stopped': { type: 'boolean' },
        'grace-hours': { type: 'string', default: String(PROOF_GRACE_MS / HOUR_MS) },
        help: { type: 'boolean' },
    } });
    if (values.help) return;
    if (positionals.length !== 1 || !positionals[0]) throw new Error('Specify exactly one <store-path>');
    if (values.apply && values['dry-run']) throw new Error('Use either --dry-run or --apply, not both');
    if (Boolean(values.apply) !== Boolean(values['server-stopped'])) throw new Error('--apply requires --server-stopped, and vice versa');
    const hours = Number(values['grace-hours']);
    if (!values['grace-hours'].trim() || !Number.isFinite(hours) || hours < 0 || hours * HOUR_MS > Number.MAX_SAFE_INTEGER) {
        throw new Error('--grace-hours must be a non-negative number of hours within the supported range');
    }
    return { store: resolve(positionals[0]), apply: values.apply === true, hours };
}

function printReport(plan, hours, apply, deleted) {
    console.log(`mode: ${apply ? 'apply' : 'dry-run'}\ngraceHours: ${hours}`);
    console.log('kept[4]{reason,count,bytes,allocatedBytes}:');
    for (const reason of ['current', 'epoch', 'recent', 'unrecognized']) {
        const totals = plan.report[reason];
        console.log(`  ${reason},${totals.count},${totals.bytes},${totals.allocatedBytes}`);
    }
    for (const [label, totals] of [['toDelete', plan.report.toDelete], ...(deleted ? [['deleted', deleted]] : [])]) {
        console.log(`${label}:\n  count: ${totals.count}\n  bytes: ${totals.bytes}\n  allocatedBytes: ${totals.allocatedBytes}`);
    }
}

async function main() {
    let options;
    try { options = parse(process.argv.slice(2)); }
    catch (error) {
        console.log(`error: ${JSON.stringify(error.message)}\n\n${help}`);
        process.exitCode = 2;
        return;
    }
    if (!options) { console.log(help); return; }
    const { store, apply, hours } = options;
    let plan, deleted;
    try {
        if (apply) await assertServerStopped(store);
        plan = await planProofs(store, Date.now() - hours * HOUR_MS, apply);
        if (apply) {
            deleted = tally();
            await applyProofPlan(store, plan, deleted);
        }
    } catch (error) {
        console.log(`error: ${JSON.stringify(error.message)}`);
        process.exitCode = 1;
    }
    if (plan) printReport(plan, hours, apply, deleted);
}

await main();
