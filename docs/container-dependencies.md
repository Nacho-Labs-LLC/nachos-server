# Container runtime and isolated validation

## Stable runtime boundary

The npm consumer floor remains Node >=20.9.0. Container build uses exact Node26.14.0 Trixie slim; production uses the exact official distroless/nodejs26-debian13 nonroot digest in Dockerfile, independently checked to run Node26.14.0. Both are maintained stable Debian13/glibc, not unstable or Alpine/musl. The normal optional onnxruntime/sharp install is retained. Use the complete maintained Node distroless image, not an ad-hoc copied Node binary (which also needs libatomic).

Source inspection finds no application subprocess/shell filesystem callers. The HTTP service, admin CLI and healthcheck are Node programs. Production therefore contains no shell, coreutils/tar/sed, npm, mount or gzip CLI, nor their unused libacl dependency. This is a changed operational boundary, not a patched Debian acl package or a claim that nonroot alone fixes CVE-2026-54369. Debian13's full acl package is still vulnerable; do not add it or copy libraries from another distro. OS-level filesystem/ACL backup operations must use trusted host tooling outside this application image. Never use this image as a general-purpose backup shell. PG backups remain separate PostgreSQL16 custom-format dumps; schema/owners/database ACL/RLS must be preserved. Keep named-user filesystem ACLs when copying operational backups; do not replace ACL-aware tooling with lossy Node copies.

## Least privilege, data and upgrade/rollback

Production defaults to UID:GID65532:65532, root-owned immutable /app, HOME=/home/nonroot and writable NACHOS_EMBEDDINGS_CACHE=/var/cache/nachos-embeddings. Compose drops all capabilities, sets no-new-privileges, uses a read-only root and bounded writable /tmp. Application data remains in unchanged PostgreSQL16 storage; there is no database major/schema/volume-format migration.

Compose intentionally uses a NEW model-cache-nonroot volume. Docker copies the empty image mountpoint's UID65532 ownership into a fresh named volume; no privileged entrypoint, recursive chmod/chown or existing-home mutation occurs. A cold first model download is expected. Existing root-owned model-cache remains untouched and declared for rollback. Do not mount that old volume at the new path, use nocopy, or reuse a precreated root-owned volume. An operator-provided bind cache must be provisioned separately for UID65532 with least-privilege ownership/ACLs before startup; an inaccessible cache must fail, not trigger automatic permission repair. No host home is required or mounted. Cold-cache health can take time; wait for actual healthy state before routing traffic.

Before an authorized rollout retain the prior exact image and Compose, existing PostgreSQL/backups/model-cache volumes, and a verified raw PG16 custom-format backup. No rollout is performed by local tests. Rollback selects the previous image/Compose and its original model-cache; keep the new cache available rather than deleting either cache or PostgreSQL data. Never run compose down -v. Shell diagnostics now run with operator-approved external tools, not docker exec sh. Admin operations use the absolute runtime Node path /nodejs/bin/node and dist/admin.js. This change does not authorize copying private memories or changing credentials.

## Other dependencies and exact holds

PgBouncer remains immutable v1.26.1-p0, with supported same-distro patches and SCRAM/transaction pooling. Its startup wrapper tracks statement_timeout, preserving the production15-second deadline and cross-client reset. PostgreSQL and backup tools remain major16. Within-major floating tags require resolved identities before deployment. No unrelated image is rescanned by this work.

Node26.14.0 is the actual latest available maintained26 release at the recorded probe. The official December9 security announcement affects maintained22/24/26 lines at HIGH severity; the announced replacements were not available at inspection. Keep the prepublication Node/image/embedded-runtime security recheck HOLD. npm audit zero does not certify image or statically bundled native code. Raw all-severity image/config results and unresolved reachability must be retained without ignorefiles or VEX exemptions. Unchanged ecosystem inventory is read-only and remains separate from server runtime evidence.

## Executable disposable gate

Build the isolated checkout only (never invoke live Compose):

```sh
docker build --target build -t nachos-server-validation-tests .
docker build -t nachos-pool-validation deploy/pgbouncer
docker build -t nachos-server-validation .
python3 tests/run-container-disposable.py --host APPROVED_DOCKER_HOST \
  --host-root ABSOLUTE_HOST_PATH_TO_THIS_CHECKOUT --image nachos-server-validation \
  --test-image nachos-server-validation-tests --pool-image nachos-pool-validation \
  --rollback-image EXACT_PREVIOUS_IMAGE --evidence-dir DISPOSABLE_EVIDENCE_DIR
```

The runner creates uniquely named tmpfs PG16, pool/app containers and one disposable model-cache volume, with no host ports or new networks. It proves default identity/library/CLI boundary; nonowner/nonsuperuser/non-BYPASSRLS role and9RLS denials; production pool deadline/cancel/reset; real DB/model384 suite; actual default-entrypoint health/auth/write/search/private denial; app restart; offline new-container cache reuse under read-only/cap-drop settings; raw custom-format backup checksum/list/fresh restore and full logical data/vectors/audit/schema/owners/database ACL/RLS equality; final-image and previous-image restored-DB native search. Post-readback comparison excludes only the operational principal last_used_at clock. It removes only owned disposable containers/cache volume and verifies absence. It does not cover live rollout, production sidecar scheduling/retention, filesystem host ACL backup matrices, cross-adapter admission or PG-process restart. Preserve these limits; skipped adapter tests are not passes. Permanent package tests guard immutable pins, default identity/cache and backup separation.

Run `bash tests/operational-acl.sh DISPOSABLE_FIXTURE_PARENT` on the trusted filesystem host with existing getfacl/setfacl/cp/mv/tar/sed/cmp tools. This creates only its own temporary fixture, attaches named UID12345 read ACL, proves ACL-preserving copy/move/raw tar/fresh restore/in-place edit plus unchanged original rollback bytes/ACL, then removes the fixture. It does not require host Python or install tools in the application image. This finite POSIX ACL oracle does not certify every host filesystem or Windows ACL adapter.

Native-runtime inspection must include `process.versions` and ONNX/sharp versions from the actual final image, not only the build stage. Node bundles OpenSSL separately from Debian libssl; a patched distro libssl does not patch Node's embedded OpenSSL. ONNX shared libraries, optional GPU providers, libvips bundled libraries and web WASM stay installed normally. Image/npm scanners do not establish exhaustive advisory coverage of those static payloads; retain this explicit coverage gap and the Node security hold rather than deleting native dependencies or claiming zero findings means safe.
