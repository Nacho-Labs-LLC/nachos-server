import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { createServer } from '../src/server.js';
import { hashToken } from '../src/auth.js';
import { RateLimiter } from '../src/rateLimit.js';

const mcp = process.env.NACHOS_STAGE2_MCP_ROOT;
const plugin = process.env.NACHOS_STAGE2_PLUGIN_ROOT;
const listen = (s:http.Server) => new Promise<string>(resolve => s.listen(0,'127.0.0.1',() => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const close = (s:http.Server) => { s.close(); s.closeAllConnections(); };
const input = (key:string, body = 'REMOTE-PRIVATE-SENTINEL') => ({key,title:'Deployment fixture',summary:'deployment',category:'fixture',body});

test('stage2: actual installed provider hooks and compiled MCP stdio over real HTTP/PG/model', {skip: !mcp || !plugin, timeout:180000}, async () => {
  assert.ok(process.env.NACHOS_TEST_DB_URL && process.env.NACHOS_TEST_OWNER_DB_URL);
  const root = await mkdtemp(join(tmpdir(),'nachos-stage2-'));
  const owner = new pg.Pool({connectionString:process.env.NACHOS_TEST_OWNER_DB_URL});
  const pool = new pg.Pool({connectionString:process.env.NACHOS_TEST_DB_URL});
  const server = createServer({pool,rateLimiter:new RateLimiter(10000,10000)});
  const base = await listen(server);
  const teams = [randomUUID(),randomUUID()];
  const principals = [randomUUID(),randomUUID(),randomUUID()];
  const tokens = principals.map(() => randomUUID());
  try {
    assert.deepEqual((await pool.query("SELECT rolsuper,rolbypassrls,(SELECT tableowner=current_user FROM pg_tables WHERE schemaname='public' AND tablename='entries') AS owns FROM pg_roles WHERE rolname=current_user")).rows[0],{rolsuper:false,rolbypassrls:false,owns:false});
    await owner.query("INSERT INTO teams(id,name) VALUES($1,'stage2-team'),($2,'stage2-outside')",teams);
    for (let i=0;i<3;i++) await owner.query('INSERT INTO principals(id,name,team_id,token_hash) VALUES($1,$2,$3,$4)',[principals[i],`stage2-${i}`,teams[i===2?1:0],hashToken(tokens[i]!)]);
    // Warm the actual production embedding model once, not a fake embedder.
    const cap = await (await fetch(base+'/v2/capabilities',{headers:{Authorization:`Bearer ${tokens[0]}`}})).json() as any;
    assert.equal(cap.model.id,'Xenova/all-MiniLM-L6-v2');
    assert.equal(cap.model.dimensions,384);
    for(const endpoint of ['batch','atomic-batch','history','revert','reconciliation','provenance']) {
      const rejected=await fetch(base+'/v2/'+endpoint,{method:'POST',headers:{Authorization:`Bearer ${tokens[0]}`},body:'{}'});
      assert.equal(rejected.status,400);assert.equal((await rejected.json() as any).code,'unsupported');
    }
    assert.equal((await fetch(base+'/v2/entries',{method:'POST',headers:{Authorization:`Bearer ${tokens[0]}`,'Idempotency-Key':'fixture-not-supported'},body:JSON.stringify(input('must-not-write'))})).status,400);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM entries WHERE owner_id=$1',[principals[0]])).rows[0].n,0);
    for (const query of ['', '?key=', '?key=.&key=..', '?key=.&extra=ignored', '?other=.']) {
      assert.equal((await fetch(base+'/v2/aliases'+query,{headers:{Authorization:`Bearer ${tokens[0]}`}})).status,400);
    }
    const require = createRequire(join(mcp!,'package.json'));
    const { Client } = await import(require.resolve('@modelcontextprotocol/sdk/client/index.js'));
    const { StdioClientTransport } = await import(require.resolve('@modelcontextprotocol/sdk/client/stdio.js'));
    for (const adapter of ['hermes','mcp']) {
      let mode = 'normal'; let trapHits = 0;
      const trap = http.createServer((_req,res) => {trapHits++;res.end('{}');});
      const trapUrl = await listen(trap);
      const proxy = http.createServer((req,res) => { void (async () => {
        const chunks:Buffer[]=[]; for await(const chunk of req) chunks.push(Buffer.from(chunk));
        const path=req.url!;
        if(mode==='redirect') { res.writeHead(307,{Location:trapUrl+'/trap'});res.end();return; }
        if(mode==='capability' && path==='/v2/capabilities') {res.end(JSON.stringify({...cap,apiVersion:3}));return;}
        if(mode.startsWith('caps-') && path==='/v2/capabilities') {
          const replacement = mode==='caps-null-model' ? {model:null} : mode==='caps-null-features' ? {features:null} : {model:{id:null,dimensions:384}};
          res.end(JSON.stringify({...cap,...replacement}));return;
        }
        if(mode==='trickle' && path==='/v2/stats') {
          res.writeHead(200);res.write('{"padding":"');
          const timer=setInterval(()=>res.write('x'),100);
          res.once('close',()=>clearInterval(timer));return;
        }
        if(mode==='readback-loss' && path.startsWith('/v2/aliases?')) {mode='normal';res.destroy();return;}
        if(path==='/trap') {trapHits++;res.end('{}');return;}
        if(mode==='oversize' && path==='/v2/stats') {res.end(JSON.stringify({padding:'x'.repeat(32*1024*1024)}));return;}
        const response=await fetch(base+path,{method:req.method!,headers:{Authorization:req.headers.authorization ?? ''},...(chunks.length?{body:Buffer.concat(chunks)}:{})});
        const body=await response.text();
        if(mode==='drop' && req.method==='POST' && path==='/v2/entries') {mode='normal';res.destroy();return;}
        if(mode==='post-readback-loss' && req.method==='POST' && path==='/v2/entries') mode='readback-loss';
        if(mode==='promotion-drop' && path.endsWith('/promote')) {mode='normal';res.destroy();return;}
        if(mode==='promotion-readback-loss' && path.endsWith('/promote')) {mode='entry-readback-loss';}
        else if(mode==='entry-readback-loss' && req.method==='GET' && path.startsWith('/v2/entries/')) {mode='normal';res.destroy();return;}
        res.writeHead(response.status,{'Content-Type':'application/json'});res.end(body);
      })().catch(()=>res.destroy()); });
      const url=await listen(proxy);
      const homes:string[]=[];
      const clients:any[]=[];
      const processes:any[]=[];
      async function make(i:number,context='primary'): Promise<any> {
        const home=join(root,`${adapter}-${i}-${context}`);homes.push(home);
        await mkdir(join(home,'nachos'),{recursive:true});
        await writeFile(join(home,'.env'),`FIXTURE_TOKEN=${tokens[i]}\n`,{mode:0o600});
        await writeFile(join(home,'nachos','config.json'),JSON.stringify({mode:'remote',remote_url:url,remote_secret_ref:'FIXTURE_TOKEN',remote_fixture_http:true,remote_timeout_s:2}));
        if(adapter==='hermes') {
          const proc=spawn('/opt/hermes/.venv/bin/python',[join(plugin!,'tests','remote_bridge.py')],{env:{...process.env,PYTHONPATH:plugin+':/opt/hermes',HERMES_HOME:home},stdio:['pipe','pipe','pipe']});
          const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
          const rpc=async (value:unknown) => {proc.stdin.write(JSON.stringify(value)+'\n');const line=await lines.next();assert.ok(!line.done,'provider driver exited');const result=JSON.parse(line.value);assert.ok(!result.driver_error,JSON.stringify(result));return result;};
          processes.push(proc);
          assert.equal((await rpc({action:'init',home,context})).ready,true);
          return {call:async(op:string,args:unknown={}) => rpc({action:'tool',args:{operation:op,arguments:args}}),rpc,home};
        }
        const transport=new StdioClientTransport({command:process.env.NACHOS_STAGE2_MCP_NODE ?? process.execPath,args:[join(mcp!,'dist','index.js')],cwd:root,env:{...process.env,MCP_SEMANTIC_STORAGE:'remote',MCP_SEMANTIC_REMOTE_HOME:home,MCP_SEMANTIC_STORE:join(home,'MUST-NOT-EXIST.json'),MCP_SEMANTIC_MODEL:'NO-LOCAL-MODEL'},stderr:'pipe'});
        const client=new Client({name:'stage2-fixture',version:'1'});clients.push(client);
        await client.connect(transport,{timeout:30000});
        assert.deepEqual((await client.listTools()).tools.map((v:any)=>v.name),['nachos_remote']);
        return {call:async(op:string,args:unknown={}) => {const result=await client.callTool({name:'nachos_remote',arguments:{operation:op,arguments:args}});return JSON.parse(result.content[0].text);},client,home};
      }
      try {
        const a=await make(0), b=await make(1), c=await make(2);
        // Exact aliases must survive URL normalization and repeated reconciliation.
        // Compare SQL text, not JS Date milliseconds (which lose PG precision).
        const aliasIds = new Map<string,string>();
        for (const exactKey of ['ordinary-control','a/b?c#d%','MiXeD','mixed','.','..','%2e','%2E%2e','a+b c']) {
          const item = input(exactKey, 'EXACT-ALIAS-'+exactKey);
          const written = (await a.call('put', item)).entry;
          assert.equal(written.key, exactKey);
          assert.equal((await a.call('get',{id:written.id})).entry.body,item.body);
          assert.equal((await a.call('alias',{key:exactKey})).entry?.id,written.id,`${adapter} exact alias ${exactKey}`);
          assert.equal((await b.call('alias',{key:exactKey})).error,'http_404','query alias is owner-scoped');
          if (exactKey==='ordinary-control') {
            const legacy=await fetch(base+'/v2/aliases/'+encodeURIComponent(exactKey),{headers:{Authorization:`Bearer ${tokens[0]}`}});
            assert.equal(legacy.status,200);assert.equal((await legacy.json() as any).entry.id,written.id);
          }
          aliasIds.set(exactKey,written.id);
          const before = (await owner.query('SELECT updated_at::text AS exact FROM entries WHERE id=$1',[written.id])).rows;
          for (let replay=0;replay<2;replay++) {
            const result=await a.call('multi_put',{items:[item],start:0});
            assert.deepEqual(result,{atomic:false,complete:true,next:1,outcomes:[{index:0,outcome:'canonical_match',id:written.id}]});
            assert.deepEqual((await owner.query('SELECT updated_at::text AS exact FROM entries WHERE id=$1',[written.id])).rows,before,'canonical match must not rewrite exact SQL timestamp');
          }
          if (exactKey==='.' || exactKey==='..') {
            // Lost committed response must converge, including a second explicit resume.
            assert.equal((await a.call('remove',{id:written.id})).ok,true);
            mode='drop';
            const unknown=await a.call('multi_put',{items:[item]});
            assert.equal(unknown.complete,false);assert.equal(unknown.next,0);
            assert.equal(unknown.outcomes[0].outcome,'unknown');
            const canonical=(await a.call('alias',{key:exactKey})).entry;
            assert.equal(canonical.key,exactKey);assert.notEqual(canonical.id,written.id);
            const saved=(await owner.query('SELECT updated_at::text AS exact FROM entries WHERE id=$1',[canonical.id])).rows;
            for(let replay=0;replay<2;replay++) {
              const resumed=await a.call('multi_put',{items:[item],start:unknown.next});
              assert.equal(resumed.complete,true);assert.equal(resumed.next,1);
              assert.deepEqual(resumed.outcomes,[{index:0,outcome:'canonical_match',id:canonical.id}]);
              assert.deepEqual((await owner.query('SELECT updated_at::text AS exact FROM entries WHERE id=$1',[canonical.id])).rows,saved,'unknown resume must not rewrite');
            }
          }
          console.log(`STAGE2 exact alias ${adapter} ${JSON.stringify(exactKey)}: roundtrip/repeated no-rewrite resume PASS`);
        }
        assert.notEqual(aliasIds.get('MiXeD'),aliasIds.get('mixed'));
        const key=`same-alias-${adapter}`;
        const entry=(await a.call('put',input(key))).entry;
        const peer=(await b.call('put',input(key,'PEER-PRIVATE-SENTINEL'))).entry;
        assert.notEqual(entry.id,peer.id);assert.equal(entry.visibility,'private');assert.equal(entry.ownerId,principals[0]);
        assert.equal((await a.call('alias',{key})).entry.id,entry.id);
        assert.equal((await b.call('alias',{key})).entry.id,peer.id);
        assert.equal((await c.call('alias',{key})).error,'http_404');
        for(const denied of [b,c]) {
          assert.equal((await denied.call('get',{id:entry.id})).error,'http_404');
          assert.equal((await denied.call('resource',{id:entry.id})).error,'http_404');
          for(const op of ['list','manifest','resources','search']) {
            const result=await denied.call(op,op==='search'?{q:'deployment'}:{});
            assert.ok(!JSON.stringify(result).includes(entry.id));assert.ok(!JSON.stringify(result).includes(entry.body));
          }
        }
        const outsideCount=(await c.call('stats')).counts.readable;
        await a.call('put',input('hidden-'+adapter));
        assert.equal((await c.call('stats')).counts.readable,outsideCount,'hidden counts unchanged');
        assert.equal((await a.call('promote',{id:entry.id,visibility:'team'})).entry.id,entry.id);
        assert.equal((await b.call('get',{id:entry.id})).entry.id,entry.id);
        assert.equal((await c.call('get',{id:entry.id})).error,'http_404');
        const two=(await b.call('list',{limit:100})).entries.filter((v:any)=>v.key===key);
        assert.equal(two.length,2,'same readable alias remains distinct UUIDs');
        assert.ok(two.every((v:any)=>!('body' in v)));
        const auditBefore=(await owner.query('SELECT * FROM visibility_audit_log WHERE entry_id=$1',[entry.id])).rows;
        const rowBefore=(await owner.query('SELECT * FROM entries WHERE id=$1',[entry.id])).rows;
        await owner.query('UPDATE principals SET team_id=NULL WHERE id=$1',[principals[0]]);
        await a.call('promote',{id:entry.id,visibility:'team'});
        assert.deepEqual((await owner.query('SELECT * FROM entries WHERE id=$1',[entry.id])).rows,rowBefore);
        assert.deepEqual((await owner.query('SELECT * FROM visibility_audit_log WHERE entry_id=$1',[entry.id])).rows,auditBefore);
        await owner.query('UPDATE principals SET team_id=$1 WHERE id=$2',[teams[0],principals[0]]);
        await owner.query('UPDATE principals SET team_id=$1 WHERE id=$2',[teams[1],principals[1]]);
        assert.equal((await b.call('get',{id:entry.id})).error,'http_404');
        for(const op of ['list','resources','manifest','search']) assert.ok(!JSON.stringify(await b.call(op,op==='search'?{q:'deployment'}:{})).includes(entry.id));
        await owner.query('UPDATE principals SET team_id=$1 WHERE id=$2',[teams[0],principals[1]]);
        assert.equal((await b.call('promote',{id:entry.id,visibility:'common'})).error,'http_404');
        assert.equal((await b.call('remove',{id:entry.id})).error,'http_404');
        await a.call('promote',{id:entry.id,visibility:'common'});
        assert.equal((await c.call('resource',{id:entry.id})).entry.id,entry.id);
        const ranked=(await c.call('search',{q:'deployment'})).results;
        assert.ok(ranked.some((v:any)=>v.id===entry.id && typeof v.rank==='number'));
        if(adapter==='hermes') {
          const prompt=(await a.rpc({action:'prompt'})).prompt;
          assert.ok(!prompt.includes(entry.body) && !prompt.includes(key));
          assert.ok((await a.rpc({action:'prefetch',query:'deployment'})).recall.includes(entry.id));
          for(const context of ['cron','subagent','flush']) {
            const worker=await make(0,context);
            for(const op of ['put','remove','promote','multi_put']) assert.equal((await worker.call(op,{})).error,'primary_only');
          }
          await a.rpc({action:'checkpoint',home:a.home});
        } else {
          const listed=await b.client.listResources();assert.ok(listed.resources.some((v:any)=>v.uri.endsWith(entry.id)));
          assert.equal(JSON.parse((await b.client.readResource({uri:'nachos-remote://entries/'+entry.id})).contents[0].text).entry.id,entry.id);
        }
        const page=await a.call('manifest',{limit:1});assert.equal(page.entries.length,1);assert.ok(page.nextCursor);
        const page2=await a.call('manifest',{limit:1,after:page.nextCursor});assert.notEqual(page2.entries[0].id,page.entries[0].id);
        assert.equal((await a.call('manifest',{limit:101})).error,'invalid_limit');
        assert.equal((await a.call('get',{id:key})).error,'invalid_id');
        for(const op of ['history','revert','reconciliation','provenance','batch','atomic-batch','idempotency-key']) assert.equal((await a.call(op,{})).error,'unsupported');
        assert.equal((await a.call('put',{...input('no-write'),metadata:{visibility:'common'}})).error,'unsupported');
        assert.equal((await a.call('put',input('large','x'.repeat(262144)))).error,'request_too_large');
        mode='capability';assert.equal((await a.call('stats')).error,'capability_mismatch');mode='normal';
        for(const invalid of ['caps-null-model','caps-null-features','caps-missing-identity']) {mode=invalid;assert.equal((await a.call('stats')).error,'capability_mismatch');}mode='normal';
        assert.equal((await a.call('capabilities',{unexpected:true})).error,'unsupported_fields');
        mode='redirect';assert.equal((await a.call('stats')).error,'redirect_rejected');assert.equal(trapHits,0);mode='normal';
        mode='oversize';assert.equal((await a.call('stats')).error,'response_too_large');mode='normal';
        mode='trickle';const started=Date.now();assert.equal((await a.call('stats')).error,'transport_or_invalid_response');assert.ok(Date.now()-started<5000,'total deadline bounds trickling body');mode='normal';
        for(const failure of ['promotion-drop','promotion-readback-loss']) {
          const target=(await a.call('put',input(failure+adapter))).entry;
          mode=failure;const failed=await a.call('promote',{id:target.id,visibility:'common'});assert.equal(failed.outcome,'unknown');
          const canonical=(await a.call('get',{id:target.id})).entry;assert.equal(canonical.visibility,'common');
          const audit=(await owner.query('SELECT * FROM visibility_audit_log WHERE entry_id=$1',[target.id])).rows;
          await a.call('promote',{id:target.id,visibility:'common'});
          assert.deepEqual((await owner.query('SELECT * FROM visibility_audit_log WHERE entry_id=$1',[target.id])).rows,audit);
        }
        // Partial sequential result, then resumable retry: first item's ID must survive.
        const items=[input('multi-first-'+adapter),{...input('multi-second-'+adapter),title:''}];
        const partial=await a.call('multi_put',{items});assert.equal(partial.complete,false);assert.equal(partial.next,1);assert.equal(partial.outcomes[0].outcome,'canonical_match');
        const firstId=partial.outcomes[0].id;items[1]!.title='Corrected';
        const resumed=await a.call('multi_put',{items,start:partial.next});assert.equal(resumed.complete,true);assert.equal((await a.call('alias',{key:items[0]!.key})).entry.id,firstId);
        mode='drop';
        const uncertain=await a.call('multi_put',{items:[input('uncertain-'+adapter)]});assert.equal(uncertain.complete,false);assert.equal(uncertain.outcomes[0].outcome,'unknown');
        const beforeReplay=(await a.call('alias',{key:'uncertain-'+adapter})).entry;
        const retry=await a.call('multi_put',{items:[input('uncertain-'+adapter)],start:uncertain.next});assert.equal(retry.complete,true);assert.equal(retry.outcomes[0].id,beforeReplay.id);
        assert.equal((await a.call('alias',{key:'uncertain-'+adapter})).entry.updatedAt,beforeReplay.updatedAt,'reconciliation does not issue another put');
        mode='post-readback-loss';
        const lost=await a.call('multi_put',{items:[input('readback-lost-'+adapter)]});assert.equal(lost.outcomes[0].outcome,'unknown');
        const saved=(await a.call('alias',{key:'readback-lost-'+adapter})).entry;
        const recovered=await a.call('multi_put',{items:[input('readback-lost-'+adapter)],start:lost.next});assert.equal(recovered.outcomes[0].id,saved.id);
        assert.equal((await a.call('alias',{key:'readback-lost-'+adapter})).entry.updatedAt,saved.updatedAt);
        // Revoke after successful recall: all fresh paths fail without cached metadata/body.
        await owner.query('UPDATE principals SET token_hash=$1 WHERE id=$2',[hashToken(randomUUID()),principals[1]]);
        for(const op of ['get','resource','stats','list','manifest','resources','search']) {const result=await b.call(op,['get','resource'].includes(op)?{id:entry.id}:op==='search'?{q:'deployment'}:{});assert.equal(result.error,'http_401');assert.ok(!JSON.stringify(result).includes(entry.body));}
        if(adapter==='hermes') assert.ok(!(await b.rpc({action:'prefetch',query:'deployment'})).recall.includes(entry.body));
        else await assert.rejects(b.client.listResources());
        await owner.query('UPDATE principals SET token_hash=$1 WHERE id=$2',[hashToken(tokens[1]!),principals[1]]);
        assert.equal((await a.call('remove',{id:entry.id})).ok,true);
        assert.equal((await a.call('get',{id:entry.id})).error,'http_404');
        close(proxy);
        const offline=await a.call('stats');assert.equal(offline.error,'transport_or_invalid_response');
        for(const home of homes) {const names=await readdir(join(home,'nachos'));assert.ok(!names.some(v=>v.includes('sqlite') || v.includes('index')));}
        console.log(`STAGE2 ${adapter}: actual transport/identity/capability/bounds/partial-unknown/readback PASS`);
      } finally {
        close(trap);
        close(proxy);
        for(const client of clients) await client.close();
        for(const proc of processes) {proc.stdin.end();await new Promise<void>(resolve=>{if(proc.exitCode!==null)resolve();else proc.once('exit',()=>resolve());});}
        await owner.query('DELETE FROM entries WHERE owner_id=ANY($1::uuid[])',[principals]);
      }
    }
  } finally {
    close(server);await pool.end();await owner.end();await rm(root,{recursive:true,force:true});
    await assert.rejects(readdir(root));console.log('STAGE2 disposable profile homes/children cleaned and absence verified');
  }
});
