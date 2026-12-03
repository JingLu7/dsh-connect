// Offline regression test of the quarantined apply entry ONLY.
// Does not import the plugin, inspect credentials, or contact any server.
import { readFile, writeFile } from 'node:fs/promises';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const startedAt = new Date().toISOString();
const source = await readFile(new URL('./index.js', import.meta.url), 'utf8');
const start = source.indexOf('export function apply(ctx) {');
const end = source.indexOf('\n/**\n * The proxy performs its own', start);
assert.ok(start >= 0 && end > start, 'Unable to isolate the apply function safely');
const entry = source.slice(start, end).replace('export function apply', 'function apply');
let contextAccesses = 0;
let blockedCalls = 0;
const forbidden = () => { blockedCalls++; throw new Error('Forbidden in offline check'); };
const context = vm.createContext({
  fetch: forbidden,
  startForwardingProxy: forbidden,
  readAccessToken: forbidden,
  discoverPorts: forbidden,
  createSerializer: forbidden,
  buildProvider: forbidden,
});
new vm.Script(entry + '\nthis.testApply = apply;').runInContext(context, { timeout: 1000 });
const ctx = new Proxy({}, { get() { contextAccesses++; throw new Error('Unexpected context access'); } });
assert.equal(context.testApply(ctx), undefined);
assert.equal(contextAccesses, 0);
assert.equal(blockedCalls, 0);
const record = {
  experiment: 'OFFLINE-QUARANTINE-001',
  startedAt,
  finishedAt: new Date().toISOString(),
  result: 'PASS',
  method: 'Execute extracted apply function in isolated VM with forbidden operations stubbed',
  contextAccesses,
  blockedCalls,
  phanthyHttpRequests: 0,
  retries: 0,
  limitation: 'Checks quarantined entry only, not provider/inference correctness or current account health',
};
await writeFile(new URL('./offline-quarantine-result.json', import.meta.url), JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
