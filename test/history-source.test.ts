import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HarnessError, type Binding, type EvidenceMessage, type HarnessAdapter, type HarnessId, type ReadMeter } from '../src/harness/types.ts';
import { codexEvidence } from '../src/harness/codex/evidence.ts';
import { dshEvidence } from '../src/harness/dsh/evidence.ts';
import { bookmarks } from '../src/server/bookmarks.ts';
import { backupDatabase, restoreDatabase, openDatabase } from '../src/server/database.ts';
import { afterProductRestore, productMigrations } from '../src/server/migrations.ts';
import { createWorkbenchStore } from '../src/server/workbench-store.ts';
import { WorkspaceRegistry } from '../src/server/workspace-registry.ts';
import { HistoryInvestigation, renderHistory } from '../src/server/history/index.ts';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'history-')));
  const db = openDatabase(join(root,'db'), productMigrations);
  t.after(() => { db.close(); rmSync(root,{recursive:true,force:true}); });
  const spaces = ['A','B'].map(id => ({id,label:id,directory:join(root,id)}));
  for (const space of spaces) mkdirSync(space.directory);
  const registry = new WorkspaceRegistry(db,spaces,[]);
  let now = Date.UTC(2026,9,10,16);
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

const sha256 = async (value:string) => Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))).toString('hex');

for (const host of ['codex','dsh'] as const) test(host+' bookmarks survive restore and archive, compare full text and detach on deletion',async t=>{
  const f=fixture(t);
  const c=f.create(host);
  c.say('首问');const answer='原先的标题\n\n'+ '甲'.repeat(5000)+'预告不算';
  c.say(answer,'assistant');
  const row=c.rows[1]!;
  if(host==='dsh') row.displayId='display:assistant:1';
  const id=randomUUID();
  const message={conversation:c.id,turn:row.runId,item:row.displayId??row.id,role:'assistant' as const};
  const input={action:'bookmark' as const,id,message,title:'下周继续',note:'单独说明',expected:await sha256(answer)};
  const read={action:'read' as const,id,version:1};
  await assert.rejects(bookmarks(f.deps,{...input,expected:await sha256(answer.slice(0,600))}),{code:'bookmark_source_changed'});
  await assert.rejects(bookmarks(f.deps,{...input,message:{...message,role:'user'}}),{code:'bookmark_source_changed'});
  const other={...f.deps,authorize:()=>({workspace:'B',principal:'server'})};
  await assert.rejects(bookmarks(other,input),{code:'bookmark_source_unavailable'});
  await bookmarks(f.deps,input);
  await assert.rejects(bookmarks(f.deps,input),{code:'bookmark_changed'});
  const personal={id:randomUUID(),title:'自己的',note:'',text:'这是独立问题'};
  await bookmarks(f.deps,{...personal,action:'create'});
  await bookmarks(f.deps,{...input,id:randomUUID(),expected:await sha256('首问'),
    message:{conversation:c.id,turn:c.rows[0]!.runId,item:c.rows[0]!.id,role:'user'}});
  const stored=f.db.prepare('SELECT * FROM workbench_bookmarks WHERE id=?').get(id)!;
  assert.equal(stored.question,null);
  assert.doesNotMatch(String(stored.source_json),/预告|甲|epoch|revision/);
  assert.match(JSON.parse(String(stored.source_json)).digest,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(await bookmarks(f.deps,{action:'list'})),/预告|独立问题|binding|digest/);
  await assert.rejects(bookmarks(other,read),{code:'bookmark_changed'});
  f.store.renameConversation(c.id,'改名');
  f.store.setArchived(c.id,true,()=>true);
  const original=await bookmarks(f.deps,read);
  assert(original.result==='read' && original.source?.archived);
  assert.equal(original.text,answer);
  assert.equal(original.source.item,message.item);
  const path=join(f.root,'before.sqlite');
  await backupDatabase(f.db,path);
  f.store.setArchived(c.id,false,()=>true);
  f.failures.set(c.binding,'offline');
  await assert.rejects(bookmarks(f.deps,read),{code:'bookmark_source_unavailable'});
  f.failures.clear();
  row.text=answer.replace('预告不算','预告也算');
  await assert.rejects(bookmarks(f.deps,read),{code:'bookmark_source_changed'});
  row.text=answer;row.time=123;
  await assert.rejects(bookmarks(f.deps,read),{code:'bookmark_source_changed'});
  row.time=null;f.compacted.add(c.binding);
  assert.equal((await bookmarks(f.deps,read)).result,'read');
  c.rows.pop(); f.create(host).say(answer,'assistant');
  await assert.rejects(bookmarks(f.deps,read),{code:'bookmark_source_missing'});
  c.rows.push(row);
  f.store.deletions.begin(c.id);f.store.deletions.nativeDone(c.id);f.store.deletions.complete(c.id);
  const detached=f.db.prepare('SELECT * FROM workbench_bookmarks WHERE id=?').get(id)!;
  assert.equal(detached.source_json,null);assert.equal(detached.conversation_id,null);
  assert.equal(detached.note,input.note);assert.equal(detached.title,input.title);
  await assert.rejects(bookmarks(f.deps,{...read,version:2}),{code:'bookmark_source_deleted'});
  await bookmarks(f.deps,{action:'remove',id,version:2});
  assert.deepEqual(await bookmarks(f.deps,{...read,id:personal.id}),{result:'read',text:personal.text});
  const restored=join(f.root,'restored');
  await restoreDatabase(path,restored,afterProductRestore);
  const db=openDatabase(restored,productMigrations);
  try {
    const deps={...f.deps,store:createWorkbenchStore(db),registry:new WorkspaceRegistry(db,f.registry.active(),[])};
    assert.deepEqual(await bookmarks(deps,read),original);
  } finally {db.close();}
});

test('bookmark reads recheck revocation and concurrent cancellation, and only a verified fork prefix qualifies',async t=>{
  const f=fixture(t);const parent=f.create('codex');parent.say('完整','assistant');
  const child=f.create('codex','A',parent);const row=child.rows[0]!;
  const id=randomUUID();
  const input={action:'bookmark' as const,id,title:'原话',note:'',expected:await sha256(row.text),
    message:{conversation:child.id,item:row.id,role:'assistant' as const,turn:row.runId}};
  await bookmarks(f.deps,input);
  const read={action:'read' as const,id,version:1};
  parent.rows[0]!.text='改写';
  await assert.rejects(bookmarks(f.deps,read),{code:'bookmark_source_changed'});
  parent.rows[0]!.text='完整';
  let enabled=true;
  const denied=bookmarks({...f.deps,authorize:()=>enabled?f.deps.authorize():null},read);
  enabled=false;
  await assert.rejects(denied,{code:'bookmark_source_unavailable'});
  const pending=bookmarks(f.deps,read);
  await bookmarks(f.deps,{...read,action:'remove'});
  await assert.rejects(pending,{code:'bookmark_changed'});
});

test('budget blocks new bookmarks without blocking existing reads and removal',async t=>{
  const f=fixture(t);
  const input={action:'create' as const,id:randomUUID(),title:'后续',note:'',text:'留给下次的问题'};
  await bookmarks(f.deps,input);
  const blocked={...f.deps,store:createWorkbenchStore(f.db,{storageBudget:1})};
  await assert.rejects(bookmarks(blocked,{...input,id:randomUUID()}),{code:'storage_budget_reached'});
  const identity={id:input.id,version:1};
  assert.deepEqual(await bookmarks(blocked,{...identity,action:'read'}),{result:'read',text:input.text});
  await bookmarks(blocked,{...identity,action:'remove'});
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM workbench_bookmarks').get()!.n,0);
});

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
  const event=(seq:number,type:string,data:object,surfaceOp?:unknown)=>({type:'event' as const,event:{seq,type,time:123,data:{...data},surfaceOp}});
  const end=event(4,'turn/end',{turn:1});
  const snapshot=async()=>({type:'snapshot' as const,header:{id:'native',cwd:binding.cwd},cursor:4,hasMore:true,
    projections:{asOfSeq:4,values:{turnOutline:[{seq:0,turn:1}]}},records:[end]});
  const content=[{type:'text',text:'fixed'}];
  const calls: unknown[]=[];
  let hole=false;
  let replacement:unknown='replace';
  const client={generation:{},async call(endpoint:string,args?:Record<string,unknown>){
    assert.equal(endpoint,'session/events');
    const {throughSeq,beforeSeq}=args!.request as {throughSeq:number;beforeSeq:number};
    calls.push([throughSeq,beforeSeq]);
    if (beforeSeq===5) return {cursor:4,hasMore:true,records:[
      event(2,'user/message',{source:{kind:'runtime-context'},content},'append'),
      typeof replacement==='string' ? event(3,'assistant/message',{turn:1,message:{content}},replacement)
        : event(3,'user/message',{source:{kind:'user',rpcId:randomUUID()},content},replacement),end]};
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
  replacement={op:'replace',startSeq:0,endSeq:1};
  const compacted=await read();
  assert.equal(compacted[0]!.compacted,true);
  assert.deepEqual(compacted.flatMap(p=>p.messages.map(m=>m.seq)),[1]);
  replacement={op:'replace',startSeq:2,endSeq:1};
  await assert.rejects(read(),{name:'ZodError'});
  replacement={op:'append',startSeq:0,endSeq:1};
  await assert.rejects(read(),{name:'ZodError'});
  replacement='replace';
  hole=true;
  await assert.rejects(read(),{code:'no_progress'});
});
