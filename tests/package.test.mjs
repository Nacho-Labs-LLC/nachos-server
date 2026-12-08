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

test('container dependency pins retain supported glibc LTS, secure pool and consumer floor', () => {
  const docker = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const expected = 'node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389';
  const minimal = 'gcr.io/distroless/nodejs26-debian13:nonroot@sha256:856db4bb580bcae43603aeba041fb63ed778add6d65a48a09dcdf6005a271b2c';
  assert.deepEqual([...docker.matchAll(/^FROM (\S+) AS (\S+)$/gm)].map(match => [match[1], match[2]]), [[expected, 'base'], ['base', 'build'], ['build', 'production-dependencies'], [minimal, 'runtime']]);
  assert.match(docker, /apt-get update && apt-get upgrade -y/);
  assert.match(docker, /RUN npm prune --omit=dev/);
  const runtime = docker.split(' AS runtime')[1];
  assert.doesNotMatch(runtime, /^RUN /m, 'no runtime package/CLI surgery');
  assert.match(runtime, /USER 65532:65532/);
  assert.match(runtime, /ENTRYPOINT \["\/nodejs\/bin\/node"\]/);
  assert.match(runtime, /CMD \["dist\/index.js"\]/);
  assert.doesNotMatch(runtime, /^(?:RUN|CMD|ENTRYPOINT|  CMD)\s+(?:\["|["']?)(?:npm|npx|corepack)\b/gm);
  assert.match(compose, /build: \.\/deploy\/pgbouncer/);
  const poolDocker = readFileSync(new URL('../deploy/pgbouncer/Dockerfile', import.meta.url), 'utf8');
  assert.match(poolDocker, /FROM edoburu\/pgbouncer:v1\.26\.1-p0@sha256:488422e38cff912895d0d65d8963fcd306e6ac589a724398b6eb8e294e94d624/);
  assert.match(poolDocker, /USER root\s+RUN apk upgrade --no-cache\s+USER postgres/);
  assert.doesNotMatch(compose, /edoburu\/pgbouncer:latest/);
  assert.match(compose, /AUTH_TYPE: scram-sha-256/);
  assert.match(compose, /POOL_MODE: transaction/);
  assert.match(compose, /\.\/deploy\/pgbouncer-start\.sh:\/opt\/nachos\/pgbouncer-start\.sh:ro/);
  const startup = readFileSync(new URL('../deploy/pgbouncer-start.sh', import.meta.url), 'utf8');
  assert.match(startup, /track_extra_parameters = statement_timeout/);
  assert.doesNotMatch(startup, /ignore_startup_parameters[\s\S]*statement_timeout/);
  assert.equal(pkg.engines.node, '>=20.9.0', 'image update must not raise consumer floor');
});

test('minimal runtime keeps backup separate and fresh cache ownership rollback-safe', () => {
  const docker = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  const runtime = docker.split(' AS runtime')[1];
  assert.match(runtime, /NACHOS_EMBEDDINGS_CACHE=\/var\/cache\/nachos-embeddings/);
  assert.match(runtime, /COPY --from=production-dependencies --chown=65532:65532 \/runtime-cache\/ \/var\/cache\//);
  assert.match(docker, /RUN mkdir -p \/runtime-app && cp -a dist node_modules package\.json schema \/runtime-app\//);
  assert.match(docker, /chown -R 0:0 \/runtime-app/);
  assert.match(docker, /chmod -R u=rwX,go=rX,a-s,a-t \/runtime-app/);
  assert.match(runtime, /COPY --from=production-dependencies --chown=0:0 \/runtime-app\/ \/app\//);
  assert.doesNotMatch(runtime, /COPY.*(?:\/app\/(?:node_modules|dist|package\.json)|^schema)/m);
  assert.doesNotMatch(runtime, /chmod|RUN chown|libacl|COPY.*\/usr\/lib/);
  assert.match(runtime, /CMD \["\/nodejs\/bin\/node", "--input-type=module"/);
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  assert.match(compose, /model-cache-nonroot:\/var\/cache\/nachos-embeddings/);
  assert.doesNotMatch(compose, /model-cache:\/root/);
  assert.match(compose, /read_only: true/);
  assert.match(compose, /cap_drop: \[ALL\]/);
  assert.match(compose, /no-new-privileges:true/);
  const backup = compose.split('  backup:')[1].split('\nvolumes:')[0];
  assert.match(backup, /image: postgres:16-alpine/);
  assert.match(backup, /pg_dump[\s\S]*-F c -f/);
  assert.doesNotMatch(backup, /gzip|build:/);
});

test('fresh Docker bootstrap retains ordered v2 migrations before serving', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  const positions = ['001_init.sql', '002_token_hash_unique.sql', '003_entry_namespace.sql'].map(name => compose.indexOf(`./schema/${name}:`));
  assert.ok(positions.every(position => position >= 0));
  assert.ok(positions[0] < positions[1] && positions[1] < positions[2]);
  assert.doesNotMatch(compose, /003_entry_namespace\.rollback\.sql:/);
});
