import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupDatabase, openDatabase, restoreDatabase } from '../src/server/database.ts';
import { afterProductRestore, productMigrations } from '../src/server/migrations.ts';
import { WorkspaceRegistry } from '../src/server/workspace-registry.ts';
import { createWorkbenchStore } from '../src/server/workbench-store.ts';
import { loadHarnesses } from '../src/server/harness-config.ts';
import { notebook } from '../src/server/notebook.ts';
import { snapshot, type NotebookCommand } from '../src/shared/notebook.ts';
import { indexSnapshot, reminders, targetKey } from '../src/web/notebook/model.ts';

function fixture(t:TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'notebook-')));
  const directory = join(root,'space');
  mkdirSync(directory);
  const db = openDatabase(join(root,'private'),productMigrations);
  t.after(() => { db.close(); rmSync(root,{recursive:true,force:true}); });
  const registry = new WorkspaceRegistry(db,[{id:'a',label:'Test',directory}],[]);
  return {root,directory,db,registry,store:createWorkbenchStore(db)};
}
const day = '2027-01-01';
const input = {action:'create',id:randomUUID(),target:{kind:'none'},content:{text:'an independent note'},due:day,checkDay:'2027-01-10'} as const;

test('manual review dates do not change the test day, text or source. Backup and budget apply', async t => {
  const {root,store,db} = fixture(t);
  const {change,list,summary} = store.notebook;
  const blocked = createWorkbenchStore(db,{storageBudget:1});
  assert.throws(() => blocked.notebook.change('a',input),{code:'storage_budget_reached'});
  assert.deepEqual(list('a').entries,[]);
  change('a',input);
  const id = input.id;
  const other = randomUUID();
  change('a',{...input,id:other,due:null});
  assert.throws(() => change('a',{action:'reviewed',id:other,version:1}),{code:'notebook_changed'});
  change('a',{action:'reschedule',id,version:1,due:'2027-01-05'});
  assert.deepEqual(summary(day),[]);
  assert.equal(summary('2027-01-06')[0]?.late,1);
  assert.equal(list('a').entries[1]?.checkDay,input.checkDay);
  change('a',{action:'reviewed',id,version:2});
  change('a',{action:'edit',id,version:3,target:{kind:'watch',name:'对象'},due:'2027-01-05',checkDay:input.checkDay,text:'updated'});
  assert.deepEqual(reminders(list('a').entries),[]);
  change('a',{action:'reschedule',id,version:4,due:day});
  assert.equal(reminders(list('a').entries)[0]?.id,id);
  change('a',{action:'stopped',id,version:5});
  assert.deepEqual(summary(day),[]);
  const backup = join(root,'snapshot.sqlite');
  await backupDatabase(db,backup);
  change('a',{action:'remove',id,version:6});
  assert.equal(list('a').entries.length,1);
  const target = join(root,'restore');
  await restoreDatabase(backup,target,afterProductRestore);
  const copy = openDatabase(target,productMigrations);
  try {
    const note = createWorkbenchStore(copy).notebook.list('a').entries[1]!;
    assert.equal(note.state,'stopped'); assert.equal(note.text,'updated'); assert.equal(note.checkDay,input.checkDay);
  } finally { copy.close(); }
});

test('a linked question has one owner, no copied body and no independent lifetime', t => {
  const {store,db} = fixture(t);
  const bookmark = {id:randomUUID(),version:1};
  const question = {action:'create',id:bookmark.id,title:'a title',note:'a label',text:'private question'} as const;
  store.bookmarks.add('a',question);
  const link = {...input,content:{bookmark}};
  const {change,list} = store.notebook;
  assert.throws(() => change('other',link),{code:'notebook_changed'});
  change('a',link);
  assert.throws(() => change('a',{...link,id:randomUUID()}),{code:'notebook_changed'});
  assert.equal(db.prepare('SELECT text FROM workbench_notebook').get()!.text,null);
  assert.equal(JSON.stringify(list('a')).includes(question.text),false);
  store.bookmarks.edit('a',{...question,action:'edit',version:1,title:'new title'});
  assert.equal(list('a').entries[0]?.bookmark?.title,'new title');
  assert.throws(() => change('a',{action:'reviewed',id:input.id,version:1,bookmarkVersion:1}),{code:'notebook_changed'});
  change('a',{action:'reviewed',id:input.id,version:1,bookmarkVersion:2});
  change('a',{...input,id:randomUUID()});
  store.bookmarks.remove('a',{id:bookmark.id,version:2});
  assert.equal(list('a').entries.length,1);
  assert.equal(list('a').entries[0]?.text,input.content.text);
  for (let n=0;n<60;n++) change('a',{...input,id:randomUUID()});
  const page = list('a');
  assert.equal(page.entries.length,60);
  assert.equal(list('a',page.next).entries.length,1);
});

const original = 'synthetic\n'.repeat(8);
const base = createHash('sha256').update(original).digest('hex');
const holding = {account:'甲',item:'样例',field:'数量',value:'1234567890123456.0000000001',unit:'份',
  source:'交割单',as_of:'2026-12-31 14:20',carried:true,line:1,position:'held'};
const data = {schema:'jianwei.holdings.v1',date:day,through:null,file:'holdings/'+day+'/portfolio.md',base,
  coverage:{scope:'listed_only',unlisted:'unknown',identity:'text_only'},rows:[holding,{...holding,account:'乙',line:2},
  {...holding,item:'另一项',field:'市值',line:3,position:null},{...holding,item:'原项目',value:'0.00',line:4,position:'zero'},
  {...holding,item:'账户',field:'可用',position:null,line:5}]};

test('separate exact account and item pairs, no coalescing or rounding, reject inconsistent projections', () => {
  const index = indexSnapshot(snapshot.parse(data));
  assert.deepEqual(index.held.map(p => p.target.account),['甲','乙']);
  assert.equal(index.held[0]?.quantity?.value,holding.value);
  assert.notEqual(targetKey(index.held[0]!.target),targetKey(index.held[1]!.target));
  assert.equal(index.pending[0]?.target.item,'另一项');
  assert.equal(index.funds.get('甲')?.length,1);
  for (const bad of [{schema:'v2'},{file:'elsewhere'},{through:day},{rows:[holding,holding]},
    ...[{value:'0'},{value:1},{as_of:'2027-01-02'},{carried:false},{extra:true},{line:-1},{field:'unknown'}]
      .map(patch => ({rows:[{...holding,...patch}]}))]) assert.equal(snapshot.safeParse({...data,...bad}).success,false);
});

test('operator configuration cannot point into a registered workspace', async t => {
  const {root,directory} = fixture(t);
  const config = join(root,'config.json');
  writeFileSync(config,JSON.stringify({workspaces:[{id:'a',directory,label:'A'}],
    holdings:{python:'/usr/bin/python3',pluginRoot:directory,workspaces:['a']}}),{mode:0o600});
  await assert.rejects(loadHarnesses(config,join(root,'private')),/unsafe_holdings_configuration/);
});

test('fixed read-only argv, verified original bytes, revoked session, closed failures and no stale fallback',
  {skip:!existsSync('/usr/bin/python3')},async t => {
    const {root,directory,registry,store,db} = fixture(t);
    const script = join(root,'scripts','holdings.py');
    mkdirSync(join(root,'scripts'));
    const config = {python:realpathSync('/usr/bin/python3'),pluginRoot:root,workspaces:['a']};
    const read = (query:NotebookCommand = {action:'holdings'},session = () => 'owner') =>
      notebook(store,registry,config,'a',query,session);
    const unavailable = {result:'problem',reason:'unavailable'};
    assert.deepEqual(await read(),unavailable);
    const source = join(directory,data.file);
    mkdirSync(join(directory,'holdings',day),{recursive:true});
    writeFileSync(source,original);
    const ref = {date:day,base};
    const setup = (code:string) => writeFileSync(script,`import sys, os
assert sys.flags.isolated and sys.flags.dont_write_bytecode and sys.argv[1]=='read'
assert 'HOME' not in os.environ and 'PATH' not in os.environ
assert os.path.isfile('${data.file}')
${code}
`,{mode:0o600});
    setup('print('+JSON.stringify(JSON.stringify(data))+')');
    assert.deepEqual(await read(),{result:'holdings',data});
    let count = 0;
    await assert.rejects(read({action:'holdings'},() => ++count === 1 ? 'owner' : 'other'),{code:'unauthenticated'});
    assert.deepEqual(await read({action:'holdings',through:day}),unavailable);
    const past = {...data,through:day,rows:[{...holding,position:'held_as_of'}]};
    setup('assert sys.argv[2:] == ["'+day+'"]\nprint('+JSON.stringify(JSON.stringify(past))+')');
    assert.deepEqual(await read({action:'original',ref}),{result:'original',text:original});
    assert.deepEqual(await read({...input,source:ref}),{result:'saved'});
    assert.deepEqual(JSON.parse(String(db.prepare('SELECT source_json FROM workbench_notebook').get()!.source_json)),ref);
    writeFileSync(source,original.toUpperCase());
    assert.deepEqual(await read({action:'original',ref}),{result:'problem',reason:'changed'});
    writeFileSync(source,original);
    linkSync(source,join(root,'alias'));
    assert.deepEqual(await read({action:'original',ref}),unavailable);
    for (const reason of ['missing_file','invalid_snapshot','not_found']) {
      setup('print('+JSON.stringify(JSON.stringify(data))+')\nsys.exit("'+reason+' private detail")');
      assert.deepEqual(await read(),{result:'problem',reason});
    }
    for (const response of ['print("{")','print("x"*9000000)','print(99)','raise ValueError("private")']) {
      setup(response); assert.deepEqual(await read(),unavailable);
    }
    rmSync(script); symlinkSync(source,script);
    assert.deepEqual(await read(),unavailable);
  });
