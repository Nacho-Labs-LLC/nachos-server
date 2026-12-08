import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync, unlinkSync } from 'node:fs';
import test from 'node:test';
import { gzipSync, gunzipSync } from 'node:zlib';

// Explicit production-image gate. OS backup/ACL tools belong outside this service.
test('default identity has no privilege or unused CLI and no libacl anywhere in OS library trees', () => {
  assert.equal(process.getuid(), 65532);
  assert.equal(process.getgid(), 65532);
  const status = readFileSync('/proc/self/status', 'utf8');
  assert.match(status, /^CapEff:\s+0+$/m);
  for (const prefix of ['/bin/', '/usr/bin/', '/usr/local/bin/']) {
    for (const tool of ['sh', 'bash', 'cp', 'mv', 'tar', 'sed', 'mount', 'umount', 'infocmp', 'gzip', 'gunzip', 'npm', 'npx', 'corepack', 'apt', 'dpkg']) {
      assert.equal(existsSync(prefix + tool), false, prefix + tool);
    }
  }
  for (const root of ['/lib', '/usr/lib', '/usr/local/lib']) {
    if (existsSync(root)) for (const path of readdirSync(root, { recursive: true })) assert.doesNotMatch(path, /(^|\/)libacl\.so/);
  }
  assert.equal(existsSync('/usr/local/lib/node_modules/npm'), false);
});

test('Node compression, cache write and immutable application ownership work as nonroot', () => {
  const data = Buffer.from('backup compression stays in Node/PG, not shell');
  assert.deepEqual(gunzipSync(gzipSync(data)), data);
  assert.equal(process.env.NACHOS_EMBEDDINGS_CACHE, '/var/cache/nachos-embeddings');
  const path = process.env.NACHOS_EMBEDDINGS_CACHE + '/surface-' + process.pid;
  writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
  assert.deepEqual(readFileSync(path), data);
  unlinkSync(path);
  assert.throws(() => writeFileSync('/app/forbidden', data), { code: /EACCES|EROFS/ });
  assert.ok(existsSync('/app/dist/index.js'));
  assert.ok(existsSync('/app/schema/003_entry_namespace.sql'));
});
