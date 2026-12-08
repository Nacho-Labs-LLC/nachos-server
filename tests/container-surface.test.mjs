import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync, unlinkSync, lstatSync, realpathSync, openSync, closeSync } from 'node:fs';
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

// Run with the default writable rootfs, not --read-only. Opening r+ never
// modifies bytes, but challenges overwrite access to EVERY existing file.
// Mount this oracle outside /app so the probe is not part of the shipped tree.
test('all shipped application/native entries are root-owned and nonroot immutable', () => {
  assert.equal(process.getuid(), 65532);
  let files = 0, directories = 0, links = 0, executables = 0;
  function visit(path) {
    const stat = lstatSync(path);
    assert.equal(stat.uid, 0, path + ' owner');
    assert.equal(stat.gid, 0, path + ' group');
    if (stat.isSymbolicLink()) {
      const target = realpathSync(path);
      assert.ok(target.startsWith('/app/'), path + ' escapes app: ' + target);
      links++;
      return;
    }
    if (stat.isDirectory()) {
      assert.equal(stat.mode & 0o7777, 0o755, path + ' directory mode');
      directories++;
      for (const name of readdirSync(path)) visit(path + '/' + name);
    } else {
      assert.ok(stat.isFile(), path + ' unexpected entry type');
      let fd;
      try {
        fd = openSync(path, 'r+');
        assert.fail(path + ' existing file is writable by UID65532');
      } catch (error) {
        assert.equal(error.code, 'EACCES', path + ' must deny via permissions, not read-only mount');
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      assert.ok([0o644, 0o755].includes(stat.mode & 0o7777), path + ' file mode');
      files++;
      if (stat.mode & 0o111) executables++;
    }
  }
  visit('/app');
  assert.ok(files > 100 && directories > 10 && executables > 0);
  console.log(JSON.stringify({ files, directories, links, executables, existingFileWriteDenial: 'EACCES' }));
});
