import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { NachosStore } from '../src/store.js';
import { createServer } from '../src/server.js';
import { hashToken } from '../src/auth.js';
import { RateLimiter } from '../src/rateLimit.js';
import { withIdentity } from '../src/db.js';

const ownerUrl = process.env.NACHOS_TEST_OWNER_DB_URL;
const appUrl = process.env.NACHOS_TEST_DB_URL;
const A = {principalId:'77777777-aaaa-aaaa-aaaa-aaaaaaaaaaaa',teamId:'77777777-1111-1111-1111-111111111111'};
const B = {principalId:'77777777-bbbb-bbbb-bbbb-bbbbbbbbbbbb',teamId:A.teamId};
const C = {principalId:'77777777-cccc-cccc-cccc-cccccccccccc',teamId:'77777777-2222-2222-2222-222222222222'};
const tokens = ['namespace-a-fixture','namespace-b-fixture','namespace-c-fixture'];

test('namespace: actual HTTP/model/DB same aliases, shared IDs, ownership, revocation and version fence', {timeout:180000}, async () => {
  assert.ok(ownerUrl && appUrl, 'explicit disposable resources required');
  const owner = new pg.Pool({connectionString:ownerUrl});
  const pool = new pg.Pool({connectionString:appUrl});
  const store = new NachosStore(pool);
  const server = createServer({pool,rateLimiter:new RateLimiter(1000,1000)});
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = (i:number,path:string,method='GET',body?:unknown) => fetch(base+path,{method,headers:{Authorization:`Bearer ${tokens[i]}`},...(body === undefined ? {} : {body:JSON.stringify(body)})});
  const input = {key:'deployment-conventions',title:'Namespace fixture',summary:'deployment conventions',category:'fixture',body:'A-PRIVATE-SENTINEL'};
  try {
    const role = await pool.query("SELECT rolsuper,rolbypassrls,(SELECT tableowner=current_user FROM pg_tables WHERE schemaname='public' AND tablename='entries') AS owns FROM pg_roles WHERE rolname=current_user");
    assert.deepEqual(role.rows[0],{rolsuper:false,rolbypassrls:false,owns:false});
    await owner.query("INSERT INTO teams(id,name) VALUES($1,'namespace-fixture-team'),($2,'namespace-outside-team')",[A.teamId,C.teamId]);
    for (const [i,p] of [A,B,C].entries()) await owner.query('INSERT INTO principals(id,name,team_id,token_hash) VALUES($1,$2,$3,$4)',[p.principalId,`namespace-fixture-${i}`,p.teamId,hashToken(tokens[i])]);
    assert.equal((await req(0,'/v1/entries/deployment-conventions')).status,410);
    assert.equal((await req(0,'/v1/entries','POST',input)).status,410);
    assert.equal((await req(0,'/v1/search?q=deployment')).status,410);
    const cap = await (await req(0,'/v2/capabilities')).json() as any;
    assert.equal(cap.apiVersion,2); assert.equal(cap.aliases,'owner-scoped');
    assert.equal(cap.model.dimensions,384); assert.ok(cap.unsupported.includes('batch'));
    assert.equal((await req(0,'/v2/entries','POST',{...input,visibility:'common'})).status,400);
    const aResponse = await req(0,'/v2/entries','POST',input); assert.equal(aResponse.status,200);
    const a = (await aResponse.json() as any).entry;
    const bResponse = await req(1,'/v2/entries','POST',{...input,body:'B-PRIVATE-SENTINEL'}); assert.equal(bResponse.status,200);
    const b = (await bResponse.json() as any).entry;
    assert.equal(a.embeddingModel,cap.model.id);
    assert.equal(a.embeddingModel,'Xenova/all-MiniLM-L6-v2');
    assert.notEqual(a.id,b.id); assert.equal(a.ownerId,A.principalId); assert.equal(a.visibility,'private');
    assert.equal((await store.get(A,input.key))!.id,a.id); assert.equal((await store.get(B,input.key))!.id,b.id);
    assert.equal((await req(1,'/v2/entries/'+a.id)).status,404);
    for (const i of [1,2]) {
      for (const path of ['/v2/entries?includeBody=true','/v2/search?q=deployment']) {
        const response = await req(i,path); assert.equal(response.status,200);
        assert.ok(!(await response.text()).includes('A-PRIVATE-SENTINEL'));
      }
    }
    assert.equal((await req(2,'/v2/aliases/'+input.key)).status,404);
    assert.equal((await req(0,`/v2/entries/${a.id}/promote`,'POST',{visibility:'team'})).status,200);
    assert.equal((await req(1,'/v2/entries/'+a.id)).status,200);
    const peerPage = await (await req(1,'/v2/entries?limit=100')).json() as {entries:Array<{id:string;key:string}>};
    assert.deepEqual(peerPage.entries.filter(e => e.key === input.key).map(e => e.id).sort(),[a.id,b.id].sort(),'same visible alias never collapses two IDs');
    assert.equal((await req(2,'/v2/entries/'+a.id)).status,404);
    await owner.query('UPDATE principals SET team_id=$1 WHERE id=$2',[C.teamId,B.principalId]);
    assert.equal((await req(1,'/v2/entries/'+a.id)).status,404,'team change takes effect on next authenticated request');
    assert.ok(!(await (await req(1,'/v2/entries?includeBody=true')).text()).includes('A-PRIVATE-SENTINEL'));
    await owner.query('UPDATE principals SET team_id=$1 WHERE id=$2',[A.teamId,B.principalId]);
    assert.equal((await req(1,'/v2/entries/'+a.id)).status,200);
    assert.equal((await store.get(B,input.key))!.id,b.id,'own alias never picks the visible shared entry');
    for (const path of [`/v2/entries/${a.id}/promote`,`/v2/entries/${a.id}/alias`]) {
      const method = path.endsWith('/alias') ? 'PATCH' : 'POST';
      const body = method === 'PATCH' ? {key:'stolen'} : {visibility:'common'};
      assert.equal((await req(1,path,method,body)).status,404);
    }
    assert.equal((await req(1,'/v2/entries/'+a.id,'DELETE')).status,404);
    const updated = await store.put(B,{...input,body:'B-updated'}); assert.equal(updated.id,b.id);
    assert.equal((await store.getById(A,a.id))!.body,input.body);
    await store.put(A,{...input,key:'occupied'});
    assert.equal((await req(0,`/v2/entries/${a.id}/alias`,'PATCH',{key:'occupied'})).status,409);
    assert.equal((await req(0,`/v2/entries/${a.id}/alias`,'PATCH',{key:'renamed'})).status,200);
    assert.equal(await store.get(A,input.key),null); assert.equal((await store.get(A,'renamed'))!.id,a.id);
    assert.equal((await store.getById(B,a.id))!.key,'renamed');
    await assert.rejects(withIdentity(pool,A,client => client.query('UPDATE entries SET id=gen_random_uuid() WHERE id=$1',[a.id])),/immutable/);
    await assert.rejects(withIdentity(pool,A,client => client.query('UPDATE entries SET owner_id=$1 WHERE id=$2',[B.principalId,a.id])),/immutable/);
    await store.promoteById(A,a.id,'common'); await store.promoteById(A,a.id,'common');
    assert.equal((await store.getById(C,a.id))!.id,a.id);
    const audit = (await owner.query('SELECT entry_id,entry_key,actor_id,from_tier,to_tier FROM visibility_audit_log WHERE entry_id=$1 ORDER BY id',[a.id])).rows;
    assert.deepEqual(audit,[{entry_id:a.id,entry_key:input.key,actor_id:A.principalId,from_tier:'private',to_tier:'team'},{entry_id:a.id,entry_key:'renamed',actor_id:A.principalId,from_tier:'team',to_tier:'common'}]);
    assert.equal((await owner.query('SELECT vector_dims(embedding) AS dim FROM entries WHERE id=$1',[a.id])).rows[0].dim,384);
    await store.promoteById(A,a.id,'private');
    assert.equal((await req(1,'/v2/entries/'+a.id)).status,404);
    assert.ok(!(await (await req(1,'/v2/search?q=deployment')).text()).includes('A-PRIVATE-SENTINEL'));
    await owner.query('UPDATE principals SET token_hash=$1 WHERE id=$2',[hashToken('revoked-fixture'),B.principalId]);
    assert.equal((await req(1,'/v2/entries')).status,401);
  } finally {
    server.close(); server.closeAllConnections(); await pool.end();
    await owner.query('DELETE FROM entries WHERE owner_id=ANY($1::uuid[])',[[A.principalId,B.principalId,C.principalId]]);
    await owner.end();
  }
});

test('namespace migration: real legacy rows, references, audit, replay and transactional failure rollback',async () => {
  assert.ok(ownerUrl,'explicit disposable resource required');
  const client = new pg.Client({connectionString:ownerUrl}); await client.connect();
  const bootstrap = await readFile(new URL('../schema/001_init.sql',import.meta.url),'utf8');
  const migration = await readFile(new URL('../schema/003_entry_namespace.sql',import.meta.url),'utf8');
  const seed = `INSERT INTO principals(id,name,token_hash) VALUES('${A.principalId}','migration-fixture','migration-hash');
    INSERT INTO entries(key,title,summary,category,body,owner_id) VALUES('old-a','title','summary','fixture','ORIGINAL','${A.principalId}'),('old-b','title','','fixture','LINKED','${A.principalId}');
    UPDATE entries SET superseded_by='old-b' WHERE key='old-a';
    INSERT INTO visibility_audit_log(entry_key,actor_id,from_tier,to_tier) VALUES('old-a','${A.principalId}','private','common'),('deleted-key','${A.principalId}','team','private');`;
  // Keep extension-owned objects in public while all application objects are isolated.
  const init = bootstrap.replace(/CREATE EXTENSION IF NOT EXISTS [^;]+;/g,'');
  try {
    await client.query('CREATE SCHEMA namespace_upgrade; SET search_path=namespace_upgrade,public');
    await client.query(init); await client.query(seed);
    const oldRows = (await client.query('SELECT key,title,summary,category,body,owner_id,created_at,updated_at,embedding::text,search_vector::text,visibility,team_id,approx_timestamps FROM entries ORDER BY key')).rows;
    await client.query(migration);
    const migrated = (await client.query('SELECT id,key,legacy_key,superseded_by_id FROM entries ORDER BY key')).rows;
    assert.equal(migrated[0].legacy_key,'old-a'); assert.equal(migrated[0].superseded_by_id,migrated[1].id);
    assert.deepEqual((await client.query('SELECT key,title,summary,category,body,owner_id,created_at,updated_at,embedding::text,search_vector::text,visibility,team_id,approx_timestamps FROM entries ORDER BY key')).rows,oldRows);
    const audit = (await client.query('SELECT entry_id,entry_key,from_tier,to_tier FROM visibility_audit_log ORDER BY id')).rows;
    assert.deepEqual(audit,[{entry_id:null,entry_key:'old-a',from_tier:'private',to_tier:'common'},{entry_id:null,entry_key:'deleted-key',from_tier:'team',to_tier:'private'}]);
    await client.query(migration);
    assert.deepEqual((await client.query('SELECT id,key,legacy_key,superseded_by_id FROM entries ORDER BY key')).rows,migrated);
    assert.equal((await client.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='entries'::regclass")).rows[0].relforcerowsecurity,true);
    const down = await readFile(new URL('../schema/003_entry_namespace.rollback.sql',import.meta.url),'utf8');
    await client.query(down);
    assert.deepEqual((await client.query('SELECT key,title,summary,category,body,owner_id,created_at,updated_at,embedding::text,search_vector::text,visibility,team_id,approx_timestamps FROM entries ORDER BY key')).rows,oldRows);
    assert.equal((await client.query("SELECT superseded_by FROM entries WHERE key='old-a'")).rows[0].superseded_by,'old-b');
    assert.equal((await client.query('SELECT count(*) FROM visibility_audit_log')).rows[0].count,'2');
    await client.query(migration);
    const beforeRefusal = (await client.query('SELECT id FROM entries ORDER BY key')).rows;
    await client.query(`INSERT INTO entries(key,title,summary,category,body,owner_id) VALUES('new-v2','t','','fixture','NEW',$1)`,[A.principalId]);
    await assert.rejects(client.query(down),/prevent lossless/); await client.query('ROLLBACK');
    assert.deepEqual((await client.query("SELECT id FROM entries WHERE key <> 'new-v2' ORDER BY key")).rows,beforeRefusal);
    assert.equal((await client.query("SELECT body FROM entries WHERE key='new-v2'")).rows[0].body,'NEW');
    // A conflicting pre-existing DDL name fails after earlier writes in the migration.
    await client.query('CREATE SCHEMA namespace_failed; SET search_path=namespace_failed,public');
    await client.query(init); await client.query(seed);
    await client.query('ALTER TABLE entries ADD CONSTRAINT entries_owner_key_unique CHECK(true)');
    await assert.rejects(client.query(migration),/already exists/); await client.query('ROLLBACK');
    assert.equal((await client.query("SELECT count(*) FROM information_schema.columns WHERE table_schema='namespace_failed' AND table_name='entries' AND column_name='id'")).rows[0].count,'0');
    assert.equal((await client.query('SELECT body,superseded_by FROM entries WHERE key=\'old-a\'')).rows[0].body,'ORIGINAL');
    assert.equal((await client.query('SELECT superseded_by FROM entries WHERE key=\'old-a\'')).rows[0].superseded_by,'old-b');
    assert.equal((await client.query('SELECT count(*) FROM visibility_audit_log')).rows[0].count,'2');
    assert.equal((await client.query("SELECT to_regclass('namespace_failed.nachos_schema_versions') AS version")).rows[0].version,null);
    await client.query('ALTER TABLE entries DROP CONSTRAINT entries_owner_key_unique');
    await client.query(migration); await client.query(migration);
    assert.equal((await client.query('SELECT count(*) FROM entries')).rows[0].count,'2');
  } finally {
    await client.query('ROLLBACK; SET search_path=public; DROP SCHEMA IF EXISTS namespace_upgrade CASCADE; DROP SCHEMA IF EXISTS namespace_failed CASCADE');
    await client.end();
  }
});
