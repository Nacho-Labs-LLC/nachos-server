#!/usr/bin/env python3
"""Validate a built image on disposable tmpfs PG + pinned transaction pool, never Compose/live state."""
import argparse,hashlib,json,pathlib,secrets,shlex,subprocess,time
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--host',required=True);p.add_argument('--host-root',required=True);p.add_argument('--image',required=True)
p.add_argument('--pool-image',required=True,help='Isolated build of deploy/pgbouncer/Dockerfile')
p.add_argument('--test-image',required=True,help='Same Dockerfile build target, before production pruning')
p.add_argument('--rollback-image',required=True,help='Exact previously approved runtime image; exercised against the same logical database')
p.add_argument('--evidence-dir',type=pathlib.Path,help='Retain raw disposable fixture PG backup and checksum (never production data)')
a=p.parse_args(); root=pathlib.Path(__file__).resolve().parents[1]
suffix=secrets.token_hex(5); db='nachos-image-db-'+suffix; pool='nachos-image-pool-'+suffix; app='nachos-image-app-'+suffix
password=secrets.token_hex(24); created=[]; cache='nachos-image-cache-'+suffix; cache_created=False
pgimage='pgvector/pgvector:pg16@sha256:e6d8e5e37ceb25639628e11ca011b90ff6f2b7beb9c2698b2575f3b0038a4c30'
poolimage=a.pool_image
def remote(argv,**kwargs):
 returncode = subprocess.run(['ssh',a.host,shlex.join(argv)],timeout=1200,**kwargs)
 if returncode.returncode: raise RuntimeError(f'remote {argv[0]} command failed (arguments withheld); exit {returncode.returncode}')
 return returncode
def sql(s):
 return remote(['docker','exec','-i',db,'psql','-U','test_owner','-d','test_db','-v','ON_ERROR_STOP=1'],input=s,text=True)
def start(name,argv):
 remote(['docker','run','-d','--name',name,*argv]);created.append(name)
def ready():
 for _ in range(120):
  r=remote(['docker','inspect','--format','{{.State.Health.Status}}',app],capture_output=True,text=True)
  if r.stdout.strip()=='healthy':return
  time.sleep(1)
 raise RuntimeError('built app health deadline exceeded')
try:
 remote(['docker','run','--rm','-v',a.host_root+'/tests/container-surface.test.mjs:/app/container-surface.test.mjs:ro',a.image,'--test','--test-reporter=tap','container-surface.test.mjs'])
 start(db,['--tmpfs','/var/lib/postgresql/data:rw','-e','POSTGRES_USER=test_owner','-e','POSTGRES_DB=test_db','-e','POSTGRES_PASSWORD='+password,pgimage])
 for _ in range(60):
  r=subprocess.run(['ssh',a.host,shlex.join(['docker','exec',db,'pg_isready','-U','test_owner'])],capture_output=True)
  if r.returncode==0:break
  time.sleep(.5)
 else:raise RuntimeError('PG not ready')
 for name in ['001_init.sql','002_token_hash_unique.sql','003_entry_namespace.sql']:sql((root/'schema'/name).read_text())
 sql(f"CREATE ROLE nachos_app LOGIN PASSWORD '{password}' NOSUPERUSER NOBYPASSRLS; GRANT CONNECT ON DATABASE test_db TO nachos_app; GRANT USAGE ON SCHEMA public TO nachos_app; GRANT SELECT,INSERT,UPDATE,DELETE ON entries TO nachos_app; GRANT SELECT,INSERT ON visibility_audit_log TO nachos_app; GRANT SELECT ON teams,principals TO nachos_app; GRANT UPDATE(last_used_at) ON principals TO nachos_app; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO nachos_app;")
 remote(['env','CONTAINER='+db,'DB=test_db','OWNER=test_owner','APP_ROLE=nachos_app','bash',a.host_root+'/tests/proof_rls.sh'])
 sql('DELETE FROM entries; DELETE FROM visibility_audit_log;')
 start(pool,['--network','container:'+db,'-e','DATABASE_URL=postgresql://nachos_app:'+password+'@127.0.0.1:5432/test_db','-e','LISTEN_PORT=6432','-e','AUTH_TYPE=scram-sha-256','-e','POOL_MODE=transaction','-e','MAX_CLIENT_CONN=200','-e','DEFAULT_POOL_SIZE=20','-v',a.host_root+'/deploy/pgbouncer-start.sh:/opt/nachos/pgbouncer-start.sh:ro',poolimage,'/bin/sh','/opt/nachos/pgbouncer-start.sh'])
 version=remote(['docker','exec',pool,'pgbouncer','--version'],capture_output=True,text=True).stdout
 print(version,flush=True);assert '1.26.1' in version
 # Prove the non-superuser/non-owner app role through actual SCRAM transaction pooling.
 check=None
 for _ in range(40):
  check=subprocess.run(['ssh',a.host,shlex.join(['docker','exec','-e','PGPASSWORD='+password,db,'psql','-h','127.0.0.1','-p','6432','-U','nachos_app','-d','test_db','-Atc',"SELECT rolsuper,rolbypassrls,(SELECT tableowner=current_user FROM pg_tables WHERE schemaname='public' AND tablename='entries') FROM pg_roles WHERE rolname=current_user"])],capture_output=True,text=True)
  if check.returncode==0:break
  time.sleep(.5)
 assert check is not None
 assert check.returncode==0,check.stderr
 assert check.stdout.strip()=='f|f|f',check.stdout
 print('SCRAM transaction-pool nonowner/non-superuser/non-BYPASSRLS PASS',flush=True)
 remote(['docker','run','--rm','--network','container:'+db,'-v',a.host_root+'/tests:/app/tests:ro','-e','NACHOS_TEST_DB_URL=postgresql://nachos_app:'+password+'@127.0.0.1:6432/test_db',a.image,'--test','--test-reporter=tap','tests/container-pool.test.mjs'])
 remote(['docker','run','--rm','--network','container:'+db,'-v',a.host_root+'/tests:/app/tests:ro','-v',a.host_root+'/src:/app/src:ro','-e','NACHOS_TEST_DB_URL=postgresql://nachos_app:'+password+'@127.0.0.1:6432/test_db','-e','NACHOS_TEST_OWNER_DB_URL=postgresql://test_owner:'+password+'@127.0.0.1:5432/test_db',a.test_image,'node','--test','--test-reporter=tap','--test-concurrency=1','--test-force-exit','--test-timeout=180000','--import','tsx/esm','tests/*.test.ts'])
 for i,token in enumerate(['container-owner-fixture','container-other-fixture']):
  digest=hashlib.sha256(token.encode()).hexdigest()
  sql(f"INSERT INTO principals(id,name,token_hash) VALUES('aaaa0000-0000-0000-0000-00000000000{i}','container-fixture-{i}','{digest}')")
 remote(['docker','volume','create',cache]);cache_created=True
 app_args=['--network','container:'+db,'--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--tmpfs','/tmp:rw,noexec,nosuid,size=64m,mode=1777','-v',cache+':/var/cache/nachos-embeddings','--health-interval=1s','--health-start-period=1s','-e','DATABASE_URL=postgresql://nachos_app:'+password+'@127.0.0.1:6432/test_db']
 start(app,[*app_args,a.image])
 ready()
 for phase in ['write','readback']:
  if phase=='readback':remote(['docker','restart',app]);ready()
  remote(['docker','run','--rm','--network','container:'+db,'-v',a.host_root+'/tests/container-http.test.mjs:/app/container-http.test.mjs:ro','-e','NACHOS_CONTAINER_PHASE='+phase,a.image,'--test','--test-reporter=tap','container-http.test.mjs'])
 print('Built image health + model384 + private ACL + post-restart recall PASS',flush=True)
 remote(['docker','rm','-f',app])
 # A new container, offline provider, same populated volume: no root init/chown.
 remote(['docker','run','-d','--name',app,*app_args,'-e','NACHOS_EMBEDDINGS_OFFLINE=1',a.image])
 ready()
 remote(['docker','run','--rm','--network','container:'+db,'-v',a.host_root+'/tests/container-http.test.mjs:/app/container-http.test.mjs:ro','-e','NACHOS_CONTAINER_PHASE=readback',a.image,'--test','--test-reporter=tap','container-http.test.mjs'])
 print('Read-only/cap-drop/no-new-privileges default nonroot fresh-volume cold model then offline recreate recall PASS',flush=True)
 # Necessary backup contract: custom-format pg_dump uses internal compression,
 # not the removed application-image gzip CLI. Rehearse in the same tmpfs PG16.
 remote(['docker','stop',app],capture_output=True)
 dump=remote(['docker','exec',db,'pg_dump','-U','test_owner','-d','test_db','-F','c'],capture_output=True).stdout
 assert dump.startswith(b'PGDMP') and len(dump)>1000
 print('Disposable custom-format backup bytes',len(dump),'raw sha256',hashlib.sha256(dump).hexdigest(),flush=True)
 if a.evidence_dir:
  a.evidence_dir.mkdir(parents=True,exist_ok=True)
  backup=a.evidence_dir/'disposable-pg16.dump';backup.write_bytes(dump)
  assert hashlib.sha256(backup.read_bytes()).digest()==hashlib.sha256(dump).digest()
  (a.evidence_dir/'disposable-pg16.sha256').write_text(hashlib.sha256(dump).hexdigest()+'  disposable-pg16.dump\n')
 remote(['docker','exec','-i',db,'pg_restore','--list'],input=dump,capture_output=True)
 sql('CREATE DATABASE restored_db OWNER test_owner;')
 remote(['docker','exec','-i',db,'pg_restore','-U','test_owner','-d','restored_db','--exit-on-error'],input=dump,capture_output=True)
 def snapshot(database):
  # Compare logical rows/vectors/identity/audit and full schema/owners/ACL/RLS.
  rows="SELECT format('SELECT %L AS table_name, COALESCE(jsonb_agg(to_jsonb(t) - ''last_used_at'' ORDER BY (to_jsonb(t) - ''last_used_at'')::text), ''[]''::jsonb) FROM public.%I t;',tablename,tablename) FROM pg_tables WHERE schemaname='public' ORDER BY tablename;"
  statements=remote(['docker','exec',db,'psql','-U','test_owner','-d',database,'-Atc',rows],capture_output=True,text=True).stdout
  data=remote(['docker','exec','-i',db,'psql','-U','test_owner','-d',database,'-At','-v','ON_ERROR_STOP=1'],input=statements,text=True,capture_output=True).stdout
  schema=remote(['docker','exec',db,'pg_dump','-U','test_owner','-d',database,'--schema-only'],capture_output=True,text=True).stdout
  schema='\n'.join(line for line in schema.splitlines() if not line.startswith(('\\restrict ', '\\unrestrict ')))
  return data,schema
 original=snapshot('test_db');restored=snapshot('restored_db')
 assert original==restored,'logical data or schema/ACL/RLS backup restore mismatch'
 print('PG16 custom-format backup/restored complete logical rows/vectors/audit and schema/owners/ACL/RLS PASS',flush=True)
 # Prove restore works through native inference and HTTP, not only a dump diff.
 remote(['docker','rm','-f',app])
 restored_args=[*app_args,'-e','DATABASE_URL=postgresql://nachos_app:'+password+'@127.0.0.1:5432/restored_db','-e','NACHOS_EMBEDDINGS_OFFLINE=1']
 remote(['docker','run','-d','--name',app,*restored_args,a.image]);ready()
 http=['docker','run','--rm','--network','container:'+db,'-v',a.host_root+'/tests/container-http.test.mjs:/app/container-http.test.mjs:ro','-e','NACHOS_CONTAINER_PHASE=readback',a.image,'--test','--test-reporter=tap','container-http.test.mjs']
 remote(http)
 remote(['docker','rm','-f',app])
 # Old image uses a disposable writable layer for its root cache; do not mount
 # or rewrite either the new cache or any real pre-upgrade volume/home.
 remote(['docker','run','-d','--name',app,'--network','container:'+db,'--health-interval=1s','-e','DATABASE_URL=postgresql://nachos_app:'+password+'@127.0.0.1:5432/restored_db',a.rollback_image]);ready()
 remote(http)
 assert snapshot('restored_db')==restored,'read-only rollback changed logical state'
 print('Fresh restored DB actual final image native search and previous-image rollback readback/no logical mutation PASS',flush=True)
finally:
 for name in reversed(created):
  remote(['docker','rm','-f',name])
  assert not remote(['docker','ps','-aq','--filter','name=^/'+name+'$'],capture_output=True,text=True).stdout.strip()
 if cache_created:
  remote(['docker','volume','rm',cache])
  assert not remote(['docker','volume','ls','-q','--filter','name=^'+cache+'$'],capture_output=True,text=True).stdout.strip()
 print('Verified all owned disposable containers/cache volume removed; no live resources changed',flush=True)
