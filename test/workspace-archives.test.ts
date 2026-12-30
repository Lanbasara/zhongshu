import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { HarnessAdapter } from '../src/harness/types.ts';
import { openDatabase } from '../src/server/database.ts';
import { productMigrations } from '../src/server/migrations.ts';
import { Workbench } from '../src/server/workbench.ts';
import { createWorkbenchStore } from '../src/server/workbench-store.ts';
import { loadWorkspaceArchives } from '../src/server/workspace-archives.ts';
import { WorkspaceRegistry } from '../src/server/workspace-registry.ts';

const rule = { workspaceId: 'a', archive: 'archive', directories: ['old'] };
async function setup(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'zh-archives-')));
  const data = join(dir, 'data');
  await mkdir(data);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, data, config: join(data, 'workspace-archives.json') };
}

test('archive rules come only from an unambiguous private manifest', async t => {
  const { data, config } = await setup(t);
  assert.equal((await loadWorkspaceArchives(data)).size, 0);
  for (const input of ['{', ' '.repeat(65537), [rule, rule], [{ ...rule, archive: 'old' }], [{ ...rule, archive: '../escape' }],
    [{ ...rule, directories: ['old', 'old'] }], [{ ...rule, directories: ['.hidden'] }], [{ ...rule, root: '/' }]]) {
    await writeFile(config, typeof input === 'string' ? input : JSON.stringify(input), { mode: 0o600 });
    await assert.rejects(loadWorkspaceArchives(data), /invalid_workspace_archives/);
  }
  await writeFile(config, JSON.stringify([rule]));
  await chmod(config, 0o644);
  await assert.rejects(loadWorkspaceArchives(data));
  await chmod(config, 0o600);
  await rename(config, config + '.real');
  await symlink(config + '.real', config);
  await assert.rejects(loadWorkspaceArchives(data));
});

test('old and current paths share document versions, references and native image reads within one registration', async t => {
  const { dir, data, config } = await setup(t);
  const db = openDatabase(data, productMigrations);
  const store = createWorkbenchStore(db);
  const workspaces = ['a', 'b'].map(id => ({ id, label: id, directory: join(dir, id), managedWrites: true }));
  const root = join(dir, 'a');
  const old = join(root, 'old');
  const moved = join(root, 'archive/old');
  const path = 'old/note.md';
  for (const { directory } of workspaces) {
    await mkdir(join(directory, 'archive'), { recursive: true });
    await mkdir(join(directory, 'old'));
    await writeFile(join(directory, path), 'before');
  }
  await writeFile(config, JSON.stringify([rule]), { mode: 0o600 });
  const registry = new WorkspaceRegistry(db, workspaces, [], await loadWorkspaceArchives(data));
  const picture = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
  const adapter: HarnessAdapter = {
    id: 'codex', catalog: async () => ({ id: 'codex', available: true, models: [], permissions: [] }),
    create: async () => { throw new Error('unused'); }, state: async () => ({ status: 'idle', pendingInputs: 0, configurationVerified: true }),
    history: async () => ({ items: [{ id: 'plot', kind: 'assistant', text: '![plot](old/p.png)', status: 'completed' }], olderCursor: null }),
    readImage: async (_, target) => { assert.equal(target, join(moved, 'p.png')); return picture.toString('base64'); },
    submit: async () => ({ outcome: 'accepted', runId: 'run' }), stop: async () => ({ outcome: 'unknown', reason: 'unused' }),
    reconcile: async () => ({ outcome: 'unknown', reason: 'unused' }), watch: async () => () => {}, close: async () => {},
  };
  const app = new Workbench(store, workspaces, new Map([['codex', adapter]]), registry);
  t.after(async () => { await app.close(); db.close(); });
  const before = await app.openWorkspaceFile('a', path);
  for (const { directory } of workspaces) {
    await rename(join(directory, 'old'), join(directory, 'archive/old'));
    await symlink('archive/old', join(directory, 'old'));
  }
  assert.deepEqual((await app.listWorkspaceFiles('a', '')).map(f => f.name), ['archive']);
  assert.deepEqual((await app.listWorkspaceFiles('a', 'old')).map(f => f.path), ['archive/' + path]);
  assert.deepEqual(await app.openWorkspaceFile('a', path), before);
  await assert.rejects(app.openWorkspaceFile('b', path));
  await assert.rejects(app.openWorkspaceFile('a', 'old/../old/note.md'));
  await app.saveWorkspaceFile('a', path, before.version, 'after');
  assert.equal(await readFile(join(root, path), 'utf8'), 'after');
  assert.equal((await app.openWorkspaceFile('a', 'archive/' + path)).text, 'after');
  await assert.rejects(app.saveWorkspaceFile('a', 'archive/' + path, before.version, 'stale'), /file_version_changed/);
  await link(join(root, path), join(moved, 'hard.md'));
  await assert.rejects(app.openWorkspaceFile('a', 'old/hard.md'));
  await unlink(join(moved, 'hard.md'));
  await symlink(dir, join(moved, 'inner'));
  await assert.rejects(app.openWorkspaceFile('a', 'old/inner/b/archive/old/note.md'));
  await unlink(old);
  await symlink('../b/archive/old', old);
  await assert.rejects(app.openWorkspaceFile('a', path), /file_reference_forbidden/);
  await unlink(old);
  await symlink('archive/old', old);
  await rename(moved, moved + '-saved');
  await symlink(join(dir, 'b/archive/old'), moved);
  await assert.rejects(app.openWorkspaceFile('a', path));
  await unlink(moved);
  await rename(moved + '-saved', moved);
  const id = randomUUID();
  const configuration = { modelId: 'model', permissionId: 'write' };
  store.createConversation({ id, harnessId: 'codex', workspaceId: 'a', cwd: root, configuration });
  store.saveBinding(id, { id: 'native', cwd: root, configuration, details: {} });
  await app.reconcile(id);
  assert.deepEqual(await app.draftFiles('a', 'codex', 'old'), await app.files(id, 'archive/old'));
  assert.deepEqual((await app.files(id, 'old')).map(f => f.path), ['archive/' + path]);
  await writeFile(join(moved, 'p.png'), picture);
  assert.deepEqual((await app.workspaceImage(id, 'plot', 'old/p.png')).data, picture);
  const op = randomUUID();
  await app.enqueue({ id: op, conversationId: id, type: 'message', payload: { text: 'read', references: [{ type: 'file', path }] } });
  assert.deepEqual(store.getOperation(op)?.payload, { text: 'read', references: [{ type: 'file', path }] });
});
