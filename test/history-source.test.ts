import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HarnessError, type Binding, type EvidenceMessage, type HarnessAdapter, type HarnessId, type ReadMeter } from '../src/harness/types.ts';
import { codexEvidence } from '../src/harness/codex/evidence.ts';
import { dshEvidence } from '../src/harness/dsh/evidence.ts';
import { openDatabase } from '../src/server/database.ts';
import { productMigrations } from '../src/server/migrations.ts';
import { createWorkbenchStore } from '../src/server/workbench-store.ts';
import { WorkspaceRegistry } from '../src/server/workspace-registry.ts';
import { HistoryInvestigation, renderHistory } from '../src/server/history/index.ts';
import { createAgentTools } from '../src/server/agent-tools.ts';
import { createHistoryTool } from '../src/server/history/tool.ts';

function fixture(t: TestContext, clock = Date.UTC(2026,9,10,16)) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'history-')));
  const db = openDatabase(join(root,'db'), productMigrations);
  t.after(() => { db.close(); rmSync(root,{recursive:true,force:true}); });
  const spaces = ['A','B'].map(id => ({id,label:id,directory:join(root,id)}));
  for (const space of spaces) mkdirSync(space.directory);
  const registry = new WorkspaceRegistry(db,spaces,[]);
  let now = clock;
  const store = createWorkbenchStore(db,{now:()=>now});
  const native = new Map<string,EvidenceMessage[]>();
  const compacted = new Set<string>();
  const calls: string[] = [];
  const failures = new Map<string,string>();
  const adapter = (id: HarnessId) => ({
    id, async *evidence(b: Binding, meter: ReadMeter) {
      const rows = native.get(b.id)!;
      for (let i=rows.length; i>=0; i-=2) {
        meter.begin(); calls.push(b.id);
        if (failures.has(b.id)) throw new HarnessError(failures.get(b.id)!);
        const messages = rows.slice(Math.max(0,i-2),i).reverse();
        meter.received(Buffer.byteLength(JSON.stringify(messages)));
        yield {messages,compacted:compacted.has(b.id)};
      }
    },
  } satisfies Pick<HarnessAdapter,'id'|'evidence'>);
  const adapters = new Map<HarnessId,Pick<HarnessAdapter,'id'|'evidence'>>([['codex',adapter('codex')],['dsh',adapter('dsh')]]);
  const deps = {store,registry,adapters,authorize:(): {workspace:string;principal:string}|null => ({workspace:'A',principal:'server'})};
  const open = (archive?: 'include'|'only') => new HistoryInvestigation(deps,{archive,now:()=>now});
  function create(host: HarnessId, workspaceId='A', parent?: {id:string;rows:EvidenceMessage[]}, binding:string=randomUUID()) {
    now++;
    const id = randomUUID(), cwd = join(root,workspaceId);
    const configuration = {modelId:'fixture',permissionId:'read-only'};
    const fork = parent && {sourceId:parent.id,runId:parent.rows.at(-1)!.runId};
    const run = (n:number) => host==='codex' ? 'turn-'+n : 'dsh:'+binding+':turn:'+n;
    store.createConversation({id,harnessId:host,cwd,workspaceId,configuration,title:'同名'},fork);
    const rows = parent?.rows.map((r,i)=>({...r,runId:run(i)})) ?? [];
    store.saveBinding(id,{id:binding,cwd,configuration,details:fork ? {atSeq:rows.length-1,inheritedRunId:run(rows.length-1)} : {}});
    store.setConversationState(id,{readiness:'ready',state:{status:'idle',configurationVerified:true,pendingInputs:0}});
    native.set(binding,rows);
    function say(text:string,kind: 'user'|'assistant'='user',record=true) {
      const runId=run(rows.length);
      const operationId=kind==='user' ? randomUUID() : undefined;
      if (operationId && record) {
        store.enqueueOperation({id:operationId,conversationId:id,type:'message',payload:{text}});
        store.claimOperation(operationId);store.settleOperation(operationId,{outcome:'accepted',runId});
      }
      rows.push({id:String(rows.length),runId,seq:rows.length,text,kind,operationId,time:null});
    }
    return {id,binding,rows,say};
  }
  return {root,db,open,create,deps,store,registry,native,compacted,failures,calls,advance:(n:number)=>{now+=n;}};
}

const find = {action:'find',terms:['简称','甲股份','123456']};
test('server scope, partial coverage, literal variants, user correction and passive read',async t=>{
  const f=fixture(t);
  const a=f.create('codex'); a.say('甲股份'); a.say('一或二','assistant'); a.say('改第二个'); a.say('建议不动','assistant');
  const b=f.create('dsh','B'); b.say('甲股份 elsewhere');
  const x=f.create('dsh'); x.say('甲股份 unavailable'); f.failures.set(x.binding,'disabled');
  const outside=f.create('codex','A',undefined,b.binding); outside.say('另一端同号');
  const h=f.open();
  const changes=f.db.prepare('SELECT total_changes() n').get()!.n;
  const r=await h.run(find);
  assert.equal(r.status,'partial'); assert.deepEqual(r.stop,['disabled']);
  assert.deepEqual(r.terms?.tried,find.terms);
  assert.equal(r.items.length,1); const at=r.items[0]!.at;
  assert.equal(r.items[0]?.conversation,a.id);
  assert.equal(r.items[0]?.time,null);
  assert.doesNotMatch(JSON.stringify(r)+renderHistory(r),/elsewhere|unavailable/);
  const after=await h.run({action:'after',at});
  assert.deepEqual(after.items.map(i=>i.text),['改第二个']);
  const around=await h.run({action:'around',at:after.items[0]!.at});
  assert.deepEqual(around.items.map(i=>i.text),['一或二','改第二个','建议不动']);
  assert.equal(f.db.prepare('SELECT total_changes() n').get()!.n,changes);
  assert.deepEqual((await h.run({...find,cwd:f.root})).stop,['invalid']);
  assert.deepEqual((await h.run({...find,terms:['a\nb']})).stop,['invalid']);
  f.deps.authorize=()=>null;
  assert.deepEqual((await h.run({action:'read',at})).stop,['caller_unbound']);
  assert.deepEqual((await f.open().run({action:'list'})).stop,['caller_unbound']);
});

test('NFC positions, paging the same match, role and range without gaps',async t=>{
  const f=fixture(t); const a=f.create('codex');
  a.say('🧭E\u0301甲股份'); a.say('甲股份1'); a.say('甲股份2'); a.say('甲股份3');
  const h=f.open();
  const r=await h.run({...find,terms:['é','甲股份']});
  assert.deepEqual(r.items[0]?.matched?.map(m=>m.span),[[1,3],[3,6]]);
  const at=r.items[0]!.at;
  const first=await h.run({action:'locate',at,terms:find.terms,limit:2});
  const second=await h.run({action:'more',cursor:first.cursor});
  assert.deepEqual([...first.items,...second.items].map(i=>i.text),a.rows.map(m=>m.text));
  assert.equal(second.cursor,undefined);
  assert.deepEqual((await h.run({action:'more',cursor:first.cursor})).stop,['expired']);
  const tail=await h.run({action:'after',at,limit:1});
  const rest=await h.run({action:'more',cursor:tail.cursor});
  assert.deepEqual([tail.items[0]?.text,rest.items[0]?.text],['甲股份1','甲股份2']);
  const range=await h.run({action:'read',at,count:2});
  assert.deepEqual(range.items.map(i=>i.text),a.rows.slice(0,2).map(i=>i.text));
});

test('long message round trip, fixed cut and escaped human output',async t=>{
  const f=fixture(t);const a=f.create('dsh');
  const long='甲'.repeat(598)+'🧭甲股份\u001b[2J'+'乙'.repeat(640);
  a.say(long);
  const h=f.open(); const hit=await h.run(find);
  assert.deepEqual(hit.items[0]?.matched?.[0]?.span,[599,602]);
  assert.doesNotMatch(renderHistory(hit),/\u001b/);
  let page=await h.run({action:'read',at:hit.items[0]!.at});
  let assembled='';
  for (;;) {
    assert.ok([...JSON.stringify(page)].length<=1600);
    const row=page.items[0]!;
    assert.equal(row.span![0],[...assembled].length); assembled+=row.text;
    if (!page.cursor) break;
    page=await h.run({action:'more',cursor:page.cursor});
  }
  assert.equal(assembled,long);
  const first=await h.run({action:'read',at:hit.items[0]!.at,size:2});
  a.say('新增');
  assert.deepEqual((await h.run({action:'more',cursor:first.cursor})).stop,['source_changed']);
});

test('reopen checks text, native identity, compaction, archive and deletion',async t=>{
  const f=fixture(t); const a=f.create('codex');a.say('甲股份','assistant');
  const h=f.open();const at=(await h.run(find)).items[0]!.at;
  const source=JSON.parse(JSON.stringify(h.location(at)));
  const reopen=()=>f.open().run({action:'reopen',source});
  f.store.renameConversation(a.id,'新名字');
  assert.equal((await reopen()).items[0]?.text,'甲股份');
  a.rows[0]!.text='乙股份';
  assert.deepEqual((await reopen()).stop,['source_changed']);
  a.rows[0]!.text='甲股份';
  f.store.setArchived(a.id,true,()=>true);
  assert.deepEqual((await reopen()).stop,['denied']);
  assert.equal((await f.open('only').run({action:'reopen',source})).status,'ok');
  f.store.setArchived(a.id,false,()=>true);
  a.rows.length=0; f.create('codex').say('甲股份');
  assert.deepEqual((await reopen()).stop,['source_missing']);
  f.compacted.add(a.binding);assert.deepEqual((await reopen()).stop,['compacted_no_original']);
  f.store.deletions.begin(a.id);
  assert.deepEqual((await reopen()).stop,['denied']);
  f.store.deletions.nativeDone(a.id);f.store.deletions.complete(a.id);
  assert.deepEqual((await reopen()).stop,['denied']);
});

for (const host of ['dsh','codex'] as const) test(host+' verifies inherited prefix and keeps the independent correction',async t=>{
  const f=fixture(t); const a=f.create(host); a.say('甲股份');a.say('等订单','assistant');
  const b=f.create(host,'A',a);b.say('改等公告');
  const h=f.open();const hit=await h.run(find);
  assert.equal(hit.items.length,1);assert.equal(hit.items[0]!.inherited,true);
  const split=f.open();
  const first=await split.run({...find,limit:1});
  const next=await split.run({action:'more',cursor:first.cursor});
  assert.equal(next.status,'ok');
  assert.deepEqual(next.items,[]);
  const trace=await h.run({action:'trace',at:hit.items[0]!.at});
  assert.deepEqual(trace.items.map(r=>r.relation),['self','parent']);
  assert.equal((await h.run({action:'after',at:trace.items[0]!.boundary})).items[0]?.text,'改等公告');
  b.rows[1]!.text='伪造的前缀';
  const invalid=await f.open().run(find);
  assert.deepEqual(invalid.stop,['source_changed']);
  assert.equal(invalid.items[0]?.conversation,a.id);
});

test('ambiguous, changed, revoked and foreign mappings fail closed',async t=>{
  const f=fixture(t); const a=f.create('codex');a.say('甲股份');
  const b=f.create('dsh','B');b.say('甲股份');
  const h=f.open();const at=(await h.run(find)).items[0]!.at;
  assert.ok(f.calls.every(c=>c===a.binding));
  const source=h.location(at)!;
  for (const change of [{workspace:'B'},{conversation:b.id},{binding:'unmapped'}]) {
    const r=await f.open().run({action:'reopen',source:{...source,...change}});
    assert.deepEqual(r.stop,['denied']);assert.equal(r.scope,undefined);
  }
  f.create('codex','B',undefined,a.binding);
  assert.deepEqual((await h.run({action:'read',at})).stop,['denied']);
  assert.equal((await f.open().run({action:'list'})).items.length,0);
  renameSync(join(f.root,'A'),join(f.root,'old'));mkdirSync(join(f.root,'A'));
  assert.deepEqual((await f.open().run(find)).stop,['denied']);
});

test('revalidation after await and on continuation, including removal',async t=>{
  const f=fixture(t); const a=f.create('codex');a.say('甲股份');a.say('甲股份2');
  const h=f.open();const hit=await h.run(find);
  const r=await h.run({action:'locate',terms:find.terms,limit:1,at:hit.items[0]!.at});
  const pending=f.open().run(find);
  f.registry.remove('A');
  for (const result of [await pending,await h.run({action:'more',cursor:r.cursor})]) {
    assert.deepEqual(result.stop,['denied']);assert.deepEqual(result.items,[]);assert.equal(result.scope,undefined);
  }
});

test('unknown roles, untried terms and explicit gaps do not produce no_match',async t=>{
  const f=fixture(t);const a=f.create('dsh');a.say('甲股份','user',false);
  const gap=await f.open().run(find);
  assert.deepEqual(gap.stop,['unknown_role']);assert.deepEqual(gap.items,[]);
  f.failures.set(a.binding,'source_missing');const r=await f.open().run(find);
  assert.deepEqual(r.terms?.untried,find.terms);assert.equal(r.status,'partial');
  f.failures.set(a.binding,'private failure text');assert.deepEqual((await f.open().run(find)).stop,['offline']);
  f.advance(8*86400000);
  assert.equal((await f.open().run(find)).items.length,0);
});

test('pages pin the query, output is bounded, withheld terms and excessive reads remain partial',async t=>{
  const f=fixture(t);
  for (let i=0;i<3;i++) f.create('codex').say('甲股份'+i);
  const h=f.open();
  const first=await h.run({...find,limit:1});
  first.terms!.tried.length=0;
  const next=await h.run({action:'more',cursor:first.cursor});
  assert.deepEqual(next.terms?.tried,find.terms);
  assert.equal(next.items.length,1);
  assert.notEqual(first.items[0]?.at,next.items[0]?.at);
  assert.notEqual(first.items[0]?.conversation,next.items[0]?.conversation);
  assert.equal((await f.open().run({action:'find',terms:['none']})).status,'no_match');
  const adapter=f.deps.adapters.get('codex')!;
  f.deps.adapters.delete('codex');
  const missing=await f.open().run(find);
  assert.equal(missing.status,'partial');assert.deepEqual(missing.terms?.untried,find.terms);
  f.deps.adapters.set('codex',adapter);
  const expensive=f.create('codex');
  for (let i=0;i<52;i++) expensive.say(i?'普通话':'甲股份','assistant');
  const limited=await f.open().run(find);
  assert.equal(limited.status,'partial');
  assert.equal(limited.budget!.calls,24);
  assert.ok(limited.stop.includes('read_limit'));
  assert.ok(limited.cursor);
  assert.ok(Buffer.byteLength(JSON.stringify(limited))<=8192);
  assert.ok([...renderHistory(limited)].length<=1600);
});

test('partial scans with many failures preserve gaps and resume with the same permissions',async t=>{
  const f=fixture(t);
  for(let i=0;i<16;i++){
    const a=f.create('dsh');
    f.failures.set(a.binding,'source_unverifiable');
  }
  const h=f.open();
  let r=await h.run(find);const gaps=new Set<string>();
  for (;;) {
    assert.equal(r.status,'partial');
    for (const gap of r.coverage!.gaps) gaps.add(gap.conversation);
    if (!r.cursor) break;
    r=await h.run({action:'more',cursor:r.cursor});
  }
  assert.equal(gaps.size,16);
});

test('large original can be reopened at a given code point and is not returned on invalidation',async t=>{
  const f=fixture(t);const c=f.create('dsh');c.say('🧭'.repeat(16000)+'甲股份');
  const h=f.open();const r=await h.run(find);
  const source=h.location(r.items[0]!.at)!;
  assert.ok(source && !JSON.stringify(source).includes('甲股份'));
  const tail=await f.open().run({action:'reopen',source,start:15999});
  assert.equal(tail.items[0]?.text,'🧭甲股份');
  assert.deepEqual(tail.items[0]?.span,[15999,16003]);
  assert.deepEqual((await f.open().run({action:'reopen',source:{...source,epoch:randomUUID()}})).stop,['source_unverifiable']);
  const replacement=await f.open().run({action:'reopen',source:{...source,role:'assistant'}});
  assert.deepEqual(replacement.stop,['source_changed']);
  assert.deepEqual(replacement.items,[]);
  h.close();
  assert.equal(h.location(r.items[0]!.at),undefined);
  assert.deepEqual((await h.run(find)).stop,['expired']);
});

const binding: Binding = { id:'native',cwd:'/synthetic/A',configuration:{modelId:'fixed',permissionId:'read-only'},details:{} };
const meter: ReadMeter = { signal:new AbortController().signal, begin:()=>1000, received:()=>{} };

test('Codex checks the native directory before paging, never calls global search and rejects stuck cursors',async ()=>{
  const methods: string[]=[];
  let cwd='/synthetic/B';
  const rpc = {
    connect:async()=>{},connection:1,
    async requestConnected(method:string) {
      methods.push(method);
      if (method==='thread/read') return {thread:{id:'native',cwd,status:{type:'idle'},parentThreadId:null,forkedFromId:null}};
      return {data:[{turnId:'t',item:{id:'i',type:'agentMessage',text:'ok'},completedAtMs:123}],nextCursor:'stuck'};
    },
  };
  const first=codexEvidence(rpc,binding,meter)[Symbol.asyncIterator]();
  await assert.rejects(first.next(),{code:'denied'});
  assert.deepEqual(methods,['thread/read']);
  cwd=binding.cwd;
  const second=codexEvidence(rpc,binding,meter)[Symbol.asyncIterator]();
  assert.equal((await second.next()).value.messages[0].time,123);
  await assert.rejects(second.next(),{code:'no_progress'});
  assert.deepEqual(methods,['thread/read','thread/read','thread/items/list','thread/items/list']);
});

test('DSH passive events pin the cut, reject holes and exclude runtime and replacement material',async()=>{
  const event=(seq:number,type:string,data:object,surfaceOp?:string)=>({type:'event' as const,event:{seq,type,time:123,data:{...data},surfaceOp}});
  const end=event(4,'turn/end',{turn:1});
  const snapshot=async()=>({type:'snapshot' as const,header:{id:'native',cwd:binding.cwd},cursor:4,hasMore:true,
    projections:{asOfSeq:4,values:{turnOutline:[{seq:0,turn:1}]}},records:[end]});
  const content=[{type:'text',text:'fixed'}];
  const calls: unknown[]=[];
  let hole=false;
  const client={generation:{},async call(endpoint:string,args?:Record<string,unknown>){
    assert.equal(endpoint,'session/events');
    const {throughSeq,beforeSeq}=args!.request as {throughSeq:number;beforeSeq:number};
    calls.push([throughSeq,beforeSeq]);
    if (beforeSeq===5) return {cursor:4,hasMore:true,records:[
      event(2,'user/message',{source:{kind:'runtime-context'},content},'append'),
      event(3,'assistant/message',{turn:1,message:{content}},'replace'),end]};
    return {cursor:4,hasMore:false,records:[event(0,'turn/start',{turn:1}),
      event(hole?0:1,'user/message',{source:{kind:'user',rpcId:randomUUID()},content},'append')]};
  }};
  const read=async()=>{
    const pages=[];
    for await(const page of dshEvidence(client,binding,meter,snapshot)) pages.push(page);
    return pages;
  };
  const pages=await read();
  assert.equal(pages[0]!.compacted,true);
  assert.deepEqual(pages.flatMap(p=>p.messages.map(m=>m.seq)),[1]);
  assert.deepEqual(calls,[[4,5],[4,2]]);
  hole=true;
  await assert.rejects(read(),{code:'no_progress'});
});

function endpoint(t: TestContext) {
  const f = fixture(t, Date.now()-10000);
  const token = randomUUID();
  f.registry.rename('A','编程');
  f.registry.rename('B','投资');
  const tools = createAgentTools({token, port:0, version:'test', history:createHistoryTool(f.deps,'test'),
    notify:() => ({refused:'disabled'}), record:() => ({refused:'disabled'})});
  t.after(() => tools.close());
  const rpc = (method: string, args?: unknown, auth = token) => tools.inject({method:'POST',url:'/mcp',
    headers:{authorization:'Bearer '+auth}, payload:{jsonrpc:'2.0',id:1,method,params:{name:'history',arguments:args}}});
  const call = async (args: object) => JSON.parse((await rpc('tools/call',{...args,format:'json'})).json().result.content[0].text);
  return {...f,tools,token,rpc,call};
}

test('agent discovers history, names a single workspace and follows its positions across MCP calls',async t => {
  const f = endpoint(t);
  f.create('codex').say('甲股份 A_ONLY');
  const b = f.create('dsh','B');
  b.say('甲股份 B_ONLY'); b.say('选一或二','assistant'); b.say('改第二个');
  const other = f.create('codex','B'); other.say('123456');
  const bad = await f.rpc('tools/call',{action:'list',workspace:'投资'},randomUUID());
  assert.equal(bad.statusCode,401);
  assert.doesNotMatch(bad.body,/投资|同名/);
  const schema = (await f.rpc('tools/list')).json().result.tools.at(-1);
  assert.equal(schema.name,'history');
  assert.ok(schema.inputSchema.properties.action.enum.includes('after'));
  assert.match((await f.call({action:'help'})).next,/after/);
  assert.match((await f.call({action:'doctor',workspace:'投资'})).next,/codex.*dsh/);
  for (const input of [find,{...find,workspace:'未知'},{...find,cwd:f.root}]) {
    assert.deepEqual((await f.call(input)).stop,['workspace_required']);
  }
  for (const input of [{...find,workspace:'投资',cwd:f.root+'/A'}, {...find,principal:'admin'}, {...find,terms:['\n']},
    {action:'read',at:'bad'}, {action:'reopen',source:{}}, {...find,cwd:f.root+'/A/../B'}]) {
    assert.deepEqual((await f.call(input)).stop,['invalid']);
  }
  assert.equal(f.calls.length,0);
  const a = await f.call({...find,cwd:f.root+'/A/src'});
  assert.match(a.items[0].text,/A_ONLY/);
  const r = await f.call({...find,workspace:'投资',limit:1});
  assert.deepEqual(r.terms.tried,find.terms);
  assert.equal(r.scope.label,'投资');
  assert.ok(r.cursor);
  const more = {action:'more',cursor:r.cursor};
  assert.deepEqual((await f.call({...more,workspace:'编程'})).stop,['denied']);
  const page = await f.call(more);
  assert.deepEqual((await f.call(more)).stop,['expired']);
  assert.doesNotMatch(JSON.stringify([r,page]),/A_ONLY/);
  const at = [...r.items,...page.items].find(row => row.conversation === b.id).at;
  assert.deepEqual((await f.call({action:'read',at,workspace:'编程'})).stop,['denied']);
  assert.deepEqual((await f.call({action:'trace',at,archive:'include'})).stop,['denied']);
  const correction = await f.call({action:'after',at});
  assert.equal(correction.items[0].text,'改第二个');
  assert.equal((await f.call({action:'around',at:correction.items[0].at})).items[0].text,'选一或二');
  f.registry.rename('A','投资');
  assert.deepEqual((await f.call({...find,workspace:'投资'})).stop,['workspace_required']);
  f.registry.remove('B');
  assert.deepEqual((await f.call({action:'read',at,workspace:'投资'})).stop,['denied']);
  assert.deepEqual((await f.call({action:'read',at})).stop,['denied']);
});

test('history client runs without state files, uses stdin and honors protocol and expiry errors',async t => {
  const f = endpoint(t);
  f.create('codex').say('甲股份 A_ONLY');
  const b = f.create('dsh','B'); b.say('甲股份 B_ONLY'); b.say('改第二个');
  await f.tools.listen();
  const path = join(f.root,'token');
  writeFileSync(path,f.token,{mode:0o600});
  const run = (args:string[],stdin='',file=path) => new Promise<{text:string;code:number}>((resolve,reject) => {
    const child = execFile(process.execPath,['--input-type=module','-e',
      `import {main} from '${new URL('../src/history/cli.ts',import.meta.url).href}';process.exitCode=await main(process.argv.slice(1))`,
      'history',...args],{cwd:f.root+'/A',timeout:10000,encoding:'utf8',env:{
        ZHONGSHU_HISTORY_URL:'http://127.0.0.1:'+f.tools.port(), ZHONGSHU_HISTORY_TOKEN_FILE:file,
      }},(err,text,stderr) => {
        if (stderr || text.includes(f.token) || err && typeof err.code !== 'number') return reject(Error('unsafe or failed client'));
        resolve({text,code:Number(err?.code ?? 0)});
      });
    child.stdin!.end(stdin);
  });
  assert.match((await run(['--help'])).text,/--stdin/);
  assert.match((await run(['doctor'])).text,/编程/);
  assert.equal((await run(['list','--json'],'',path+'-absent')).code,3);
  assert.equal((await run(['find','secret'])).code,2);
  const words = JSON.stringify(find.terms);
  const r = await run(['find','--workspace','投资','--stdin','--json'],words);
  assert.equal(r.code,0);
  const at = JSON.parse(r.text).items[0].at;
  assert.match(r.text,/B_ONLY/);
  assert.match((await run(['after',at])).text,/改第二个/);
  assert.match((await run(['find','--stdin'],words)).text,/A_ONLY/);
  assert.equal((await run(['read',at,'--workspace','编程'])).code,3);
  assert.equal((await run(['more','0123456789abcdef'])).code,4);
  assert.equal((await run(['more','-123456789abcdef'])).code,4);
  assert.deepEqual((await f.call({action:'list',v:2})).stop,['incompatible']);
});

test('history budgets charge delivered text and retire positions on expiry or capacity pressure', async t => {
  const f = endpoint(t);
  const c = f.create('dsh','B'); c.say('甲股份'); c.say('建议还是计划','assistant'); c.say('执行要另核');
  const start = await f.call({...find,workspace:'投资'});
  const at = start.items[0].at;
  let remaining = 6000 - [...JSON.stringify(start)].length;
  for (let n = 0; n < 10; n++) {
    const response = (await f.rpc('tools/call',{action:'after',at,role:'all'})).json().result;
    const text = response.content[0].text;
    assert.equal(response._meta.exit,0);
    assert.ok(text.includes('本页前余 '+remaining+' 字'));
    assert.match(text,/中书对话=.*建议还是计划/);
    remaining -= [...text].length;
  }
  assert.ok(remaining>0);
  for (let n = 0; n < 32; n++) await f.call({action:'list',workspace:'投资'});
  assert.deepEqual((await f.call({action:'read',at})).stop,['expired']);
  for (let n = 0; n < 77; n++) await f.call({action:'list',workspace:'投资'});
  assert.deepEqual((await f.call({action:'list',workspace:'投资'})).stop,['rate_limit']);
});

test('history never guesses at current workspaces or accepts an invalid protocol, even with a good token', async t => {
  const f = endpoint(t);
  const headers = {authorization:'Bearer '+f.token};
  const args = {...find,workspace:'编程'};
  const payload = {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'history',arguments:args}};
  const post = (body:unknown,origin?:string) => f.tools.inject({method:'POST',url:'/mcp',headers:{
    ...headers,'content-type':'application/json',...(origin?{origin}:{})},payload:JSON.stringify(body)});
  assert.equal((await post(payload,'https://example.com')).statusCode,403);
  const batch = await post([payload,{...payload,id:2}]);
  assert.equal(batch.headers['cache-control'],'no-store');
  assert.equal(batch.json().length,2);
  assert.deepEqual((await f.call({...args,archive:'all'})).stop,['invalid']);
  assert.deepEqual((await f.call({action:'doctor',cwd:f.root+'/AB'})).stop,['workspace_required']);
  assert.deepEqual((await f.call({action:'doctor',workspace:'编程',v:0})).stop,['incompatible']);
  f.deps.adapters.delete('dsh');
  assert.match((await f.call({action:'doctor',workspace:'投资'})).next,/dsh 未启用/);
  const c = f.create('codex'); c.say('甲股份');
  f.failures.set(c.binding,'incompatible');
  const failed = await f.call(args);
  assert.equal(failed.status,'partial');
  assert.deepEqual(failed.terms.untried,find.terms);
  assert.match(failed.next,/doctor/);
});
