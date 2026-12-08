import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Actual npm payload, not a projection of the files whitelist. prepack must compile it.
test('clean consumers receive the executable, declarations and ordered migrations, not private build state', () => {
  const output = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8', shell: process.platform === 'win32' });
  const payload = JSON.parse(output);
  const [pack] = Array.isArray(payload) ? payload : Object.values(payload);
  const files = new Set(pack.files.map(file => file.path));
  for (const path of ['package.json', 'dist/index.js', 'dist/index.d.ts', 'dist/server.js', 'dist/store.js', 'schema/001_init.sql', 'schema/002_token_hash_unique.sql', 'schema/003_entry_namespace.sql', 'schema/003_entry_namespace.rollback.sql', 'RELEASE.md']) assert.ok(files.has(path), path);
  for (const path of files) assert.doesNotMatch(path, /(^|\/)(?:\.env(?:\.|$)|node_modules|tests|\.git|\.cache|src)(?:\/|$)|\.(?:dump|log|tgz)$/);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pack.version, pkg.version);
  assert.equal(pkg.scripts.prepack, 'npm run build');
  assert.equal(pkg.scripts.start, 'node dist/index.js');
});

test('fresh Docker bootstrap retains ordered v2 migrations before serving', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  const positions = ['001_init.sql', '002_token_hash_unique.sql', '003_entry_namespace.sql'].map(name => compose.indexOf(`./schema/${name}:`));
  assert.ok(positions.every(position => position >= 0));
  assert.ok(positions[0] < positions[1] && positions[1] < positions[2]);
  assert.doesNotMatch(compose, /003_entry_namespace\.rollback\.sql:/);
});
