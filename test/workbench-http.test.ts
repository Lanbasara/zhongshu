import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get as httpGet } from 'node:http';
import type { HarnessAdapter, NativeChange, NativeItem, NativeState, Receipt } from '../src/harness/types.ts';
import { HarnessError } from '../src/harness/types.ts';
import { openDatabase } from '../src/server/database.ts';
import { createAuth } from '../src/server/auth.ts';
import { buildApp } from '../src/server/app.ts';
import { productMigrations } from '../src/server/migrations.ts';
import { createWorkbenchStore } from '../src/server/workbench-store.ts';
import { Workbench } from '../src/server/workbench.ts';
import { createWorkbenchHttp } from '../src/server/workbench-http.ts';
import { WorkspaceRegistry } from '../src/server/workspace-registry.ts';
import { attentionSchema, changeEventSchema, conversationListSchema, conversationStateSchema, forksSchema, heartbeatEventSchema, historyPageSchema, liveEventSchema, readyEventSchema, snapshotSchema, workbenchConfigurationSchema } from '../src/shared/workbench.ts';

const origin = 'https://workbench.example';
const configuration = { modelId: 'synthetic-model', permissionId: 'workspace-write' };
const nativeState: NativeState = { status: 'idle', pendingInputs: 0, configurationVerified: true };
test('completed deletion is distinguishable from a missing draft or an unfinished deletion', async t => {
  const f = await fixture(t);
  const id = f.seed();
  const body = { id, workspaceId: 'fixture', harnessId: 'dsh', configuration };
  const get = (id: string) => f.request('/conversations/' + id);
  const create = () => f.request('/conversations', { method: 'POST', body });
  const absent = await get(randomUUID());
  assert.deepEqual([absent.status, absent.body.error], [404, 'conversation_not_found']);
  f.store.deletions.begin(id);
  const inProgress = await create();
  assert.deepEqual([inProgress.status, inProgress.body.error], [409, 'conversation_deleting']);
  f.store.deletions.nativeDone(id);
  f.store.deletions.complete(id);
  const deleted = await get(id);
  assert.deepEqual([deleted.status, deleted.body.error], [404, 'conversation_deleted']);
  const retry = await create();
  assert.deepEqual([retry.status, retry.body.error], [409, 'conversation_deleted']);
  assert.equal(f.store.getConversation(id), null);
  assert.equal((await f.request('/conversations/' + id, { authenticated: false })).status, 401);
});
async function eventually(check: () => Promise<boolean> | boolean, timeout = 4000): Promise<void> {
  const until = Date.now() + timeout;
  while (Date.now() < until) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.fail('bounded condition was not observed');
}

/** The next live frame (ADR 0019); live frames are never durable, so they carry no event id. */
async function liveFrame(stream: { named(name: string): Promise<{ name: string; id?: string; data: any } | null> }) {
  const event = await stream.named('live'); if (event) { liveEventSchema.parse(event.data); assert.equal(event.id, undefined); }
  return event;
}

async function fixture(t: TestContext, limits: Parameters<typeof createWorkbenchHttp>[1] = {}, withRegistry = false, harnessId: 'codex' | 'dsh' = 'dsh') {
  const directory = await mkdtemp(join(tmpdir(), 'zhongshu-workbench-http-'));
  const db = openDatabase(directory, productMigrations);
  const auth = createAuth(db, { audit: () => {} });
  const password = randomBytes(32).toString('base64url'); await auth.initialize(password);
  let transport: ReturnType<typeof createWorkbenchHttp>;
  const store = createWorkbenchStore(db, { onChange: change => transport?.changed(change) });
  const submissions: string[] = []; let receipt: Receipt = { outcome: 'unknown', reason: 'synthetic_receipt_lost' };
  let state = nativeState;
  let historyItems: NativeItem[] = [];
  let nextStateRead: (() => Promise<void>) | undefined;
  let listener: ((change: NativeChange) => void) | undefined;
  const adapter: HarnessAdapter = {
    id: harnessId,
    async skills() { return [{ id: 'a'.repeat(64), name: 'proof', label: 'Proof', description: 'Synthetic skill' }]; },
    async catalog() { return { id: harnessId, available: true, models: [{ id: configuration.modelId, label: 'Synthetic model' }], permissions: [{ id: configuration.permissionId, label: 'Workspace', description: 'Synthetic test only' }] }; },
    async create(input, onBound) { const binding = { id: 'private-native-binding', cwd: input.cwd, configuration: input.configuration, details: { privateNativeField: 'never-public' } }; onBound(binding); return binding; },
    async state() {
      const pause = nextStateRead;
      nextStateRead = undefined;
      if (pause) await pause();
      return state;
    },
    async history(_binding, cursor, limit = 50) {
      const end = cursor === undefined ? historyItems.length : Number(cursor); const start = Math.max(0, end - limit);
      return { items: historyItems.slice(start, end), olderCursor: start ? String(start) : null };
    },
    async submit(_binding, operation) { submissions.push(operation.id); return receipt; },
    async reconcile() { return { outcome: 'accepted', runId: 'synthetic-turn' }; },
    async stop() { return { outcome: 'accepted', runId: 'synthetic-turn' }; },
    async watch(_binding, value) { listener = value; return () => { listener = undefined; }; }, async close() {},
    async requests() { return []; }, async answer() { return { outcome: 'rejected', reason: 'request_not_open' }; },
  };
  const root = join(await realpath(directory), 'folders');
  if (withRegistry) await mkdir(root);
  const roots = [{ id: 'shared', label: 'Test folders', directory: root }];
  const registry = withRegistry ? new WorkspaceRegistry(db, [], roots) : undefined;
  const workbench = new Workbench(store, [{ id: 'fixture', label: 'Synthetic workspace', directory: '/operator-only/synthetic-workspace' }], new Map([[harnessId, adapter]]), registry);
  transport = createWorkbenchHttp(workbench, { heartbeatMs: 50, ...limits });
  const app = await buildApp({ db, origin, privateRoutes: transport.routes, onLogout: transport.logout });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const controllers = new Set<AbortController>();
  t.after(async () => {
    for (const controller of controllers) controller.abort(); transport.close(); await workbench.close(); await app.close(); db.close(); await rm(directory, { recursive: true });
  });
  async function login() {
    const response = await fetch(`${base}/api/login`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ password }), signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const body = await response.json() as { csrfToken: string };
    return { cookie: response.headers.getSetCookie()[0]!.split(';')[0]!, csrf: body.csrfToken };
  }
  const credentials = await login();
  async function request(path: string, input: { method?: string; body?: unknown; headers?: Record<string, string>; authenticated?: boolean } = {}) {
    const response = await fetch(base + (path.startsWith('/api/') ? path : '/api/private/workbench' + path), {
      method: input.method ?? 'GET', signal: AbortSignal.timeout(8000),
      headers: { ...(input.authenticated === false ? {} : { cookie: credentials.cookie, 'x-csrf-token': credentials.csrf }), origin,
        ...(input.body === undefined ? {} : { 'content-type': 'application/json' }), ...input.headers },
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
    });
    return { status: response.status, headers: response.headers, body: await response.json() as any };
  }
  function seed() {
    const id = randomUUID();
    store.createConversation({ id, harnessId, workspaceId: 'fixture', cwd: '/operator-only/synthetic-workspace', title: '<synthetic title>', configuration });
    store.saveBinding(id, { id: 'private-native-binding', cwd: '/operator-only/synthetic-workspace', configuration, details: { privateNativeField: 'never-public' } });
    store.setConversationState(id, { readiness: 'ready', state: nativeState });
    return id;
  }
  async function stream(query = '', headers: Record<string, string> = {}) {
    const controller = new AbortController(); controllers.add(controller);
    const response = await fetch(`${base}/api/private/workbench/events${query}`, { headers: { cookie: credentials.cookie, ...headers }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
    const reader = response.body!.getReader(); const decoder = new TextDecoder(); let buffered = '';
    async function next() {
      while (true) {
        const end = buffered.indexOf('\n\n');
        if (end >= 0) {
          const frame = buffered.slice(0, end); buffered = buffered.slice(end + 2);
          const name = frame.match(/^event: (.+)$/m)?.[1]; if (!name) continue;
          return { name, id: frame.match(/^id: (.+)$/m)?.[1], data: JSON.parse(frame.match(/^data: (.+)$/m)?.[1] ?? '{}') as any };
        }
        const result = await reader.read(); if (result.done) return null;
        buffered += decoder.decode(result.value, { stream: true }); assert.ok(buffered.length < 512 * 1024);
      }
    }
    async function named(name: string) { while (true) { const event = await next(); if (!event || event.name === name) return event; } }
    return { response, next, named, reader, close: () => { controller.abort(); controllers.delete(controller); } };
  }
  return { db, auth, store, workbench, transport, app, base, credentials, login, request, seed, stream, submissions, root, roots, adapter,
    setReceipt(value: Receipt) { receipt = value; }, setState(value: NativeState) { state = value; },
    setHistory(value: NativeItem[]) { historyItems = value; },
    /** Live output reaches the workbench only through native observation (ADR 0014). */
    async live(id: string, item: NativeItem) { await workbench.reading(id, 'http-test-reader'); assert.ok(listener, 'conversation is observed'); listener({ type: 'item', item }); },
    pauseNextState() {
      let entered = false;
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      nextStateRead = () => { entered = true; return released; };
      return { entered: () => entered, release };
    },
  };
}

test('manual compaction is a private, idempotent action on an idle conversation, never a prompt', async t => {
  const f = await fixture(t);
  const id = f.seed();
  const path = '/conversations/' + id + '/compact';
  const input = { method: 'POST', body: { id: randomUUID() } };
  const calls: string[] = [];
  f.adapter.compact = async binding => { calls.push(binding.id); return 'completed'; };
  const receipt = path + '/' + input.body.id;
  assert.equal((await f.request(receipt)).status, 404);
  assert.equal((await f.request(path, { ...input, authenticated: false })).status, 401);
  assert.equal((await f.request(path, { ...input, headers: { 'x-csrf-token': 'invalid' } })).status, 403);
  assert.equal((await f.request(path, { ...input, body: { ...input.body, line: '/other' } })).status, 400);
  assert.deepEqual(calls, []);
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await f.request(path, input);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { result: 'completed' });
  }
  assert.equal((await f.request('/conversations/' + f.seed() + '/compact', input)).status, 409);
  assert.equal((await f.request(receipt, { authenticated: false })).status, 401);
  assert.equal((await f.request('/conversations/' + f.seed() + '/compact/' + input.body.id)).status, 409);
  assert.deepEqual((await f.request(receipt)).body, { result: 'completed' });
  assert.deepEqual(calls, ['private-native-binding']);
  assert.deepEqual(f.submissions, []);
  assert.deepEqual((await f.request('/conversations/' + id)).body.operations, []);
});

test('manual compaction cannot leak through prompt or queue writes', async t => {
  const f = await fixture(t);
  const id = f.seed();
  const entryId = randomUUID();
  const content = { text: '  /compact private focus' };
  const post = (path: string, body: unknown) => f.request('/conversations/' + id + path, { method: 'POST', body });
  assert.equal((await post('/operations', { id: randomUUID(), type: 'message', payload: content })).status, 400);
  assert.equal((await post('/queue', { action: 'add', entryId, content })).status, 400);
  f.store.changeQueue(id, { action: 'add', entryId, content: { text: 'original' } });
  const version = f.store.readQueue(id).entries[0]!.version;
  assert.equal((await post('/queue', { action: 'edit', entryId, version, content })).status, 400);
  assert.equal(f.store.readQueue(id).entries[0]?.content.text, 'original');
  assert.deepEqual(f.submissions, []);
});

test('a standalone compaction is not an unread automation result even when history is unavailable', async t => {
  const f = await fixture(t, {}, false, 'codex');
  const id = f.seed();
  const runId = 'manual';
  f.adapter.state = async (_binding, target, purpose) => ({ ...nativeState, runId,
    ...(target && purpose !== 'delivery' ? { terminalRunId: target, terminalStatus: 'completed' as const } : {}) });
  f.adapter.history = async () => { throw new Error('history unavailable'); };
  await f.workbench.reading(id, 'http-test-reader');
  await eventually(() => f.store.getConversation(id)?.state.runId === runId);
  assert.equal(f.store.getConversation(id)?.state.latest, undefined);
});

test('manual compaction excludes competing sends, enqueue and repeated actions even with a lost response', async t => {
  const f = await fixture(t);
  const path = '/conversations/' + f.seed();
  const post = (action: string, body: unknown) => f.request(path + '/' + action, { method: 'POST', body });
  const command = { id: randomUUID() };
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  Object.assign(f.adapter, { earlyInput: 'soon', submitQueued: f.adapter.submit });
  f.adapter.compact = async () => { calls++; await released; throw Error('lost receipt'); };
  const running = post('compact', command);
  try {
    await eventually(() => calls === 1);
    assert.equal((await post('compact', { id: randomUUID() })).status, 409);
    assert.equal((await post('operations', { id: randomUUID(), type: 'message', payload: { text: 'later' } })).status, 409);
    assert.equal((await post('queue', { action: 'add', entryId: randomUUID(), content: { text: 'later' } })).status, 409);
  } finally { release(); }
  assert.equal((await running).body.result, 'unknown');
  assert.equal((await post('compact', command)).body.result, 'unknown');
  assert.equal(calls, 1);
  assert.deepEqual(f.submissions, []);
  assert.equal((await post('operations', { id: randomUUID(), type: 'message', payload: { text: 'resume' } })).status, 202);
});

test('manual compaction requires a fresh idle state, no waiting requests and an empty queue', async t => {
  const f = await fixture(t);
  const id = f.seed();
  let calls = 0;
  f.adapter.compact = async () => { calls++; return 'started'; };
  const compact = () => f.request('/conversations/' + id + '/compact', { method: 'POST', body: { id: randomUUID() } });
  for (const status of ['running', 'waiting', 'failed', 'interrupted', 'unknown'] as const) {
    f.setState({ ...nativeState, status, runId: 'ineligible' });
    assert.equal((await compact()).status, 409, status);
  }
  f.setState({ ...nativeState, pendingInputs: 1 });
  assert.equal((await compact()).status, 409);
  f.setState({ ...nativeState, plan: { active: true, pending: true } });
  assert.equal((await compact()).status, 409);
  f.setState(nativeState);
  f.adapter.requests = async () => [{ id: 'unanswered', kind: 'question', createdAt: 1,
    questions: [{ id: 'format', text: 'Which format?', multiple: false, custom: true, options: [{ label: 'HTML' }] }] }];
  assert.equal((await compact()).status, 409);
  f.adapter.requests = async () => [];
  f.store.changeQueue(id, { action: 'add', entryId: randomUUID(), content: { text: 'on hold' } });
  assert.equal((await compact()).status, 409);
  assert.equal(calls, 0);
});

test('a fork is a private, idempotent conversation with history but no new delivery or unread result', async t => {
  const f = await fixture(t, {}, false, 'codex');
  const source = f.seed(), id = randomUUID(), runId = 'turn3';
  const route = '/conversations/' + source + '/fork';
  const request = { method: 'POST', body: { id, runId } };
  let forks = 0;
  f.adapter.state = async (binding, target) => ({
    ...nativeState, runId: binding.id === 'private-native-binding' ? 'turn4' : runId,
    ...(target === runId ? { terminalRunId: runId, terminalStatus: 'completed' as const } : {}),
  });
  const items: NativeItem[] = [1,2,3,4].map(i => ({ id: 'item'+i, runId: 'turn'+i, text: 'mark'+i, kind: 'assistant', status: 'completed' }));
  f.adapter.history = async binding => ({ items: items.slice(0, binding.id === 'private-native-binding' ? 4 : 3), olderCursor: null });
  f.adapter.fork = async (parent, turn, title, bind) => {
    forks++;
    assert.equal(turn, runId);
    assert.equal(title, '<synthetic title> · 分叉 1');
    const binding = { ...parent, id: 'private-child' };
    bind(binding);
    return binding;
  };
  f.adapter.delete = async () => assert.fail('source deletion reached the adapter');
  assert.equal((await f.request(route, { ...request, authenticated: false })).status, 401);
  assert.equal((await f.request(route, { ...request, headers: { 'x-csrf-token': '' } })).status, 403);
  assert.equal((await f.request(route, { ...request, body: { id, runId, configuration } })).status, 400);
  assert.equal((await f.request(route, { ...request, body: { id, runId: 'another-turn' } })).status, 409);
  assert.equal(forks, 0);
  const result = await f.request(route, request);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.conversation.id, id);
  assert.equal(result.body.conversation.unread, false);
  assert.deepEqual(result.body.conversation.fork, { sourceId: source, runId });
  assert.deepEqual(result.body.conversation.configuration, configuration);
  assert.ok(!JSON.stringify(result.body).includes('private-child'));
  assert.equal((await f.request(route, request)).status, 200);
  assert.equal((await f.request(route, { ...request, body: { id, runId: 'turn4' } })).status, 409);
  assert.equal(forks, 1);
  const snapshot = snapshotSchema.parse((await f.request('/conversations/'+id)).body);
  assert.deepEqual(snapshot.history.items.map(item => item.text), ['mark1','mark2','mark3']);
  assert.deepEqual(snapshot.operations, []);
  assert.equal(snapshot.conversation.unread, false);
  assert.equal(f.workbench.conversationDefaults(), null);
  assert.equal((await f.request('/conversations/'+source+'/delete', { method:'POST', body:{ confirm:true } })).body.error, 'conversation_has_forks');
  assert.deepEqual(f.submissions, []);
});

test('fork checks the live catalog for inherited and custom settings and isolates the Plan choice at selection time', async t => {
  const f = await fixture(t, {}, false, 'codex');
  Object.assign(f.adapter, { planMode: 'per-turn' });
  const source = f.seed(), id = randomUUID(), runId = 'turn1';
  const path = '/conversations/' + source;
  const child = '/conversations/' + id;
  const selection = { modelId: 'alternate', reasoningEffort: 'high', permissionId: 'read-only' };
  const post = (route: string, body: unknown) => f.request(route, { method: 'POST', body });
  const fork = (options: object) => post(path + '/fork', { id, runId, plan: true, ...options });
  const catalog = await f.adapter.catalog();
  catalog.models.push({ id: 'alternate', label: 'Alternate', reasoningEfforts: [{ id: 'high', label: 'High' }] });
  catalog.permissions.push({ id: 'read-only', label: 'Read', description: 'Synthetic' });
  f.adapter.catalog = async () => catalog;
  f.setState({ ...nativeState, runId, terminalRunId: runId, terminalStatus: 'completed' });
  f.setHistory([{ id: 'plan', runId, text: 'Inherited proposal', kind: 'assistant', status: 'completed', plan: true }]);
  let calls = 0;
  f.adapter.fork = async (parent, turn, _title, bind, options) => {
    calls++;
    assert.equal(turn, runId);
    assert.deepEqual(options, { configuration: selection, status: 'completed', plan: true });
    const binding = { ...parent, configuration: options!.configuration, id: 'native-child' };
    bind(binding);
    return binding;
  };
  for (const field of [{ harnessId: 'dsh' }, { workspaceId: 'elsewhere' }, { agentPreset: 'ptc' }, { approvalPolicy: 'never' }]) {
    assert.equal((await fork(field)).status, 400);
    assert.equal((await fork({ selection: { ...selection, ...field } })).status, 400);
  }
  for (const override of [{ modelId: 'missing' }, { permissionId: ':danger-full-access' }, { reasoningEffort: 'low' }, { reasoningEffort: undefined }])
    assert.equal((await fork({ selection: { ...selection, ...override } })).body.error, 'configuration_unavailable');
  catalog.available = false;
  assert.equal((await fork({})).body.error, 'configuration_unavailable');
  assert.equal((await fork({ selection })).body.error, 'configuration_unavailable');
  assert.equal(calls, 0);
  assert.equal(f.store.getConversation(id), null);
  catalog.available = true;
  // The source switched Plan off while the fork dialog was open.
  assert.equal((await post(path + '/plan', { active: true })).status, 200);
  assert.equal((await post(path + '/plan', { active: false })).status, 200);
  assert.equal((await fork({ selection })).status, 200);
  const snapshot = snapshotSchema.parse((await f.request(child)).body);
  assert.deepEqual(snapshot.conversation.configuration, selection);
  assert.equal(snapshot.conversation.plan?.active, true);
  assert.equal(snapshot.history.items[0]?.plan, true);
  assert.equal(snapshot.planReady, undefined);
  assert.equal((await fork({ selection, plan: false })).body.error, 'conversation_id_conflict');
  assert.equal((await fork({ selection: { ...selection, permissionId: configuration.permissionId } })).body.error, 'conversation_id_conflict');
  assert.equal(calls, 1);
  assert.deepEqual(f.submissions, []);
  const sent: unknown[] = [];
  f.adapter.submit = async (binding, operation) => {
    sent.push([binding.configuration, !!operation.plan]);
    return { outcome: 'accepted', runId: 'next' };
  };
  for (const route of [child, path]) {
    assert.equal((await post(route + '/operations', { id: randomUUID(), type: 'message', payload: { text: 'Continue' } })).status, 202);
    await eventually(() => sent.length === (route === child ? 1 : 2));
  }
  assert.deepEqual(sent, [[selection, true], [configuration, false]]);
});

test('header and turn forks keep the selected cutoff when the waiting fourth turn ends during creation', async t => {
  const f = await fixture(t, {}, false, 'codex');
  const source = f.seed(), path = '/conversations/' + source;
  const root = f.store.getConversation(source)!.binding!.id;
  const items: NativeItem[] = [1, 2, 3, 4].map(i => ({ id: 'item'+i, runId: 'turn'+i, text: 'mark'+i,
    kind: 'assistant', status: 'completed', ...(i === 3 ? { plan: true } : {}) }));
  let ended = false;
  const history = new Map([[root, items]]);
  const targets: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  Object.assign(f.adapter, { planMode: 'per-turn', earlyInput: 'current' });
  f.adapter.state = async (binding, target) => {
    if (binding.id !== root) return { ...nativeState, runId: history.get(binding.id)!.at(-1)!.runId };
    return { ...nativeState, runId: 'turn4', status: ended ? 'idle' : 'waiting',
      ...(target && (ended || target !== 'turn4') ? { terminalRunId: target, terminalStatus: 'completed' } : {}) };
  };
  f.adapter.history = async binding => ({ items: history.get(binding.id)!, olderCursor: null });
  f.adapter.requests = async binding => binding.id === root && !ended ? [
    { id: 'cx_approval', kind: 'approval', createdAt: 1, approval: { action: 'command', decisions: ['accept', 'cancel'] } },
    { id: 'cx_question', kind: 'question', createdAt: 2, questions: [{ id: 'q', text: 'Which?', multiple: false, custom: true, options: [{ label: 'A' }] }] },
  ] : [];
  f.adapter.subagents = async binding => ({ agents: binding.id === root ?
    [{ id: 'child-a', parentId: root, name: 'agent', status: 'running' }] : [] });
  f.adapter.forkPoints = async () => ({ latestRunId: ended ? 'turn4' : 'turn3',
    points: items.slice(0, ended ? 4 : 3).map(item => ({ runId: item.runId!, status: 'completed' })) });
  f.adapter.fork = async (parent, turn, _title, bind) => {
    targets.push(turn);
    await gate;
    const child = { ...parent, id: 'fork-' + turn };
    history.set(child.id, items.slice(0, items.findIndex(item => item.runId === turn) + 1));
    bind(child);
    return child;
  };
  f.store.setPlanMode(source, true);
  await f.workbench.reading(source, 'source-reader');
  await eventually(() => f.workbench.snapshot(source).requests?.length === 2);
  const entryId = randomUUID();
  f.store.changeQueue(source, { action: 'add', entryId, content: { text: 'source only' } });
  assert.equal((await f.workbench.subagents(source)).agents.length, 1);
  const points = () => f.request(path + '/fork-points', { method: 'POST', body: { runIds: ['turn2', 'turn4'] } });
  const { body } = await points();
  assert.equal(body.latestRunId, 'turn3');
  assert.ok(!body.points.some((p: {runId: string}) => p.runId === 'turn4'));
  const fork = (runId: string) => f.request(path + '/fork', { method: 'POST', body: { id: randomUUID(), runId, plan: true } });
  assert.equal((await fork('turn4')).body.error, 'fork_turn_unavailable');
  const pending = [fork(body.latestRunId), fork(body.points.find((p: {runId: string}) => p.runId === 'turn2').runId)];
  try {
    await eventually(() => targets.length === 2);
    ended = true;
    assert.equal((await points()).body.latestRunId, 'turn4');
  } finally { release(); }
  const results = await Promise.all(pending);
  for (const [index, result] of results.entries()) {
    assert.equal(result.status, 200);
    const id = result.body.conversation.id;
    const child = snapshotSchema.parse((await f.request('/conversations/' + id)).body);
    assert.equal(child.conversation.fork?.runId, 'turn' + (3 - index));
    assert.deepEqual(child.history.items.map(item => item.text), ['mark1', 'mark2', 'mark3'].slice(0, 3 - index));
    assert.equal(child.conversation.state.status, 'idle');
    assert.deepEqual(child.operations, []);
    assert.deepEqual(child.queue?.entries, []);
    assert.equal(child.planReady, undefined);
    assert.equal(child.requests, undefined);
    assert.deepEqual((await f.workbench.subagents(id)).agents, []);
    assert.throws(() => f.workbench.answerRequest(id, 'cx_approval', randomUUID(), { kind: 'approval', decision: 'accept' }), { code: 'request_not_found' });
  }
  assert.deepEqual(f.store.readQueue(source).entries.map(item => item.entryId), [entryId]);
  assert.deepEqual(f.submissions, []);
});

test('a bound fork survives a restart, rejects changed inputs and cannot dispatch until verified', async t => {
  const f = await fixture(t);
  const source = f.seed(), id = randomUUID(), runId = 'turn-1';
  const route = '/conversations/' + source + '/fork';
  const child = '/conversations/' + id;
  const input = { id, runId, selection: configuration, plan: true };
  const post = { method: 'POST', body: input };
  const verify = { method: 'POST', body: {} };
  let forks = 0, finishes = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.adapter.state = async () => ({ ...nativeState, runId, terminalRunId: runId, terminalStatus: 'completed' });
  f.adapter.fork = async (parent, _run, _title, bind) => {
    forks++;
    bind({ ...parent, id: 'bound-child' });
    await gate;
    throw new Error('lost setup response');
  };
  f.adapter.finishFork = async binding => {
    assert.equal(binding.id, 'bound-child');
    if (++finishes === 1) throw new HarnessError('fork_configuration_mismatch');
  };
  const first = f.request(route, post);
  try {
    await eventually(() => !!f.store.getConversation(id)?.binding);
    assert.equal((await f.request(route, post)).body.error, 'fork_unconfirmed');
    assert.equal(forks, 1);
  } finally { release(); }
  assert.equal((await first).body.error, 'fork_unconfirmed');
  assert.equal((await f.request(child+'/verify-fork', { ...verify, authenticated: false })).status, 401);
  assert.equal((await f.request(child+'/verify-fork', { ...verify, headers: { 'x-csrf-token': '' } })).status, 403);
  for (const change of [{ plan: false }, { selection: { ...configuration, permissionId: 'other' } }, { selection: undefined }]) {
    assert.equal((await f.request(route, { ...post, body: { ...input, ...change } })).body.error, 'conversation_id_conflict');
  }
  assert.equal((await f.request('/conversations/'+randomUUID()+'/fork', post)).body.error, 'conversation_id_conflict');
  assert.equal(finishes, 0);
  assert.equal((await f.request(child+'/verify-fork', verify)).body.error, 'fork_configuration_mismatch');
  // Even a passive read of valid settings does not finish the native setup.
  await f.workbench.reading(id, 'fork-reader');
  assert.equal(f.store.getConversation(id)?.readiness, 'blocked');
  assert.equal((await f.request(child+'/operations', { method: 'POST',
    body: { type: 'message', id: randomUUID(), payload: { text: 'must not send' } } })).status, 409);
  assert.throws(() => f.store.changeQueue(id, { action: 'add', entryId: randomUUID(), content: { text: 'must not queue' } }),
    { code: 'conversation_not_ready' });
  assert.deepEqual(f.submissions, []);
  await f.workbench.close();
  const store = createWorkbenchStore(f.db);
  const restarted = new Workbench(store, [{ id: 'fixture', label: 'Synthetic workspace', directory: '/operator-only/synthetic-workspace' }],
    new Map([['dsh', f.adapter]]));
  try {
    await restarted.start();
    assert.equal(store.getConversation(id)?.forkPending, true);
    const recovered = await restarted.fork(source, runId, id, input);
    assert.equal(recovered.readiness, 'ready');
    assert.equal(recovered.binding?.id, 'bound-child');
    assert.equal((await restarted.verifyFork(id)).id, id);
    assert.equal(finishes, 2);
    assert.equal(forks, 1);
    assert.deepEqual(store.directForks(source).conversations.map(row => row.id), [id]);
    assert.deepEqual(f.submissions, []);
  } finally { await restarted.close(); }
});

test('fork waits for proof of a completed turn and protects the source during native creation', async t => {
  const f = await fixture(t, {}, false, 'codex');
  const source = f.seed(), runId = 'turn1';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  f.adapter.delete = async () => assert.fail('source deletion reached the adapter');
  f.adapter.fork = async () => { calls++; await gate; throw new HarnessError('fork_rejected'); };
  const fork = () => f.workbench.fork(source, runId, randomUUID());
  for (const state of [
    { ...nativeState, status: 'waiting' as const, runId, terminalRunId: runId, terminalStatus: 'interrupted' as const },
    { ...nativeState, terminalRunId: 'wrong', terminalStatus: 'completed' as const },
    { ...nativeState, status: 'running' as const }, { ...nativeState, configurationVerified: false },
  ]) {
    f.setState(state);
    await assert.rejects(fork(), { statusCode: 409 });
  }
  assert.equal(calls, 0);
  f.setState({ ...nativeState, terminalRunId: runId, terminalStatus: 'completed' });
  const post = (action: string, body: unknown) => f.request('/conversations/' + source + '/' + action, { method: 'POST', body });
  const pending = post('fork', { id: randomUUID(), runId });
  try {
    await eventually(() => calls === 1);
    assert.equal((await post('delete', { confirm: true })).body.error, 'conversation_has_forks');
    assert.equal((await post('manage', { action: 'archive', archived: true })).status, 200);
  } finally { release(); }
  assert.equal((await pending).body.error, 'fork_rejected');
  assert.equal(f.store.hasForks(source), false);
  assert.equal(f.store.getConversation(source)?.archived, true);
  await assert.rejects(fork(), { code: 'conversation_archived' });
  assert.equal(calls, 1);
});

test('a mismatched native identity leaves no child or deletion lock, while an unknown result is never retried', async t => {
  const f = await fixture(t, {}, false, 'codex');
  const source = f.seed(), runId = 'turn1';
  f.setState({ ...nativeState, runId, terminalRunId: runId, terminalStatus: 'completed' });
  f.adapter.fork = async (parent, _run, _title, bind) => { bind(parent); return parent; };
  const id = randomUUID();
  await assert.rejects(f.workbench.fork(source, runId, id), { code: 'fork_identity_mismatch' });
  assert.equal(f.store.getConversation(id), null);
  assert.equal(f.store.hasForks(source), false);
  let calls = 0;
  f.adapter.fork = async () => { calls++; throw new Error('lost receipt'); };
  const uncertain = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++)
    await assert.rejects(f.workbench.fork(source, runId, uncertain), { code: 'fork_unconfirmed' });
  assert.equal(calls, 1);
  assert.equal(f.store.getConversation(uncertain)?.readiness, 'blocked');
  assert.equal(f.store.hasForks(source), true);
});

test('a stale deletion confirmation cannot bypass a new or archived direct fork', async t => {
  const f = await fixture(t, {}, false, 'codex');
  const source = f.seed(), runId = 'turn1';
  f.setState({ ...nativeState, runId, terminalRunId: runId, terminalStatus: 'completed' });
  f.adapter.fork = async (parent, _run, _title, bind) => {
    const binding = { ...parent, id: randomUUID() };
    bind(binding);
    return binding;
  };
  const deleted: string[] = [];
  f.adapter.delete = async binding => { deleted.push(binding.id); };
  const path = (id: string) => '/conversations/' + id;
  const list = async (id: string) => forksSchema.parse((await f.request(path(id) + '/forks')).body).conversations;
  const remove = (id: string, confirm = true) => f.request(path(id) + '/delete', { method: 'POST', body: { confirm } });
  assert.deepEqual(await list(source), []);
  const child = await f.workbench.fork(source, runId, randomUUID());
  assert.deepEqual(await list(child.id), []);
  const nested = await f.workbench.fork(child.id, runId, randomUUID());
  const sibling = await f.workbench.fork(source, runId, randomUUID());
  assert.deepEqual([child, nested, sibling].map(c => c.title), [1, 2, 3].map(n => '<synthetic title> · 分叉 ' + n));
  assert.equal(nested.fork?.sourceId, child.id);
  assert.equal((await f.request(path(nested.id) + '/manage', { method: 'POST', body: { action: 'archive', archived: true } })).status, 200);
  assert.deepEqual((await list(source)).map(row => row.id), [sibling.id, child.id]);
  assert.deepEqual((await list(child.id)).map(row => [row.id, row.archived]), [[nested.id, true]]);
  for (const id of [source, child.id]) {
    const refusal = await remove(id);
    assert.deepEqual([refusal.status, refusal.body.error], [409, 'conversation_has_forks']);
    assert.equal(f.store.deletions.get(id), null);
  }
  assert.equal((await remove(nested.id, false)).status, 400);
  assert.deepEqual(deleted, []);
  assert.equal((await remove(nested.id)).body.status, 'completed');
  assert.deepEqual(deleted, [nested.binding!.id]);
  assert.deepEqual(await list(child.id), []);
  assert.deepEqual((await list(source)).map(row => row.id), [sibling.id, child.id]);
  await f.workbench.deleteConversation(child.id);
  await f.workbench.deleteConversation(sibling.id);
  assert.equal(f.store.hasForks(source), false);
});

test('a fork rechecks archive and deletion after native turn lookup, before reserving its child', async t => {
  const f = await fixture(t, {}, false, 'codex');
  const source = f.seed(), runId = 'turn1', path = '/conversations/' + source;
  f.setState({ ...nativeState, runId, terminalRunId: runId, terminalStatus: 'completed' });
  let calls = 0;
  f.adapter.fork = async () => { calls++; throw new HarnessError('fork_rejected'); };
  f.adapter.delete = async () => {};
  const archive = (archived: boolean) => f.request(path + '/manage', { method: 'POST', body: { action: 'archive', archived } });
  for (const action of ['archive', 'delete']) {
    const paused = f.pauseNextState(), id = randomUUID();
    const pending = f.request(path + '/fork', { method: 'POST', body: { id, runId } });
    try {
      await eventually(paused.entered);
      const result = action === 'archive' ? await archive(true) :
        await f.request(path + '/delete', { method: 'POST', body: { confirm: true } });
      assert.equal(result.status, 200);
    } finally { paused.release(); }
    const refusal = await pending;
    assert.equal(refusal.body.error, action === 'archive' ? 'conversation_archived' : 'conversation_deleted');
    assert.equal(f.store.getConversation(id), null);
    assert.equal(f.store.hasForks(source), false);
    if (action === 'archive') assert.equal((await archive(false)).status, 200);
  }
  assert.equal(calls, 0);
});

test('draft preparation requires authentication and CSRF before native work and keeps native identity private', async t => {
  const f=await fixture(t); const ids:string[]=[];
  f.adapter.prepareDraft=async input=>{ids.push(input.id);return [];};
  const body={workspaceId:'fixture',harnessId:'dsh'};
  assert.equal((await f.request('/draft-preparation',{method:'POST',body,authenticated:false})).status,401);
  assert.equal((await f.request('/draft-preparation',{method:'POST',body,headers:{'x-csrf-token':''}})).status,403);
  assert.equal((await f.request('/draft-preparation',{method:'POST',body:{...body,cwd:'/outside'}})).status,400);
  assert.equal(ids.length,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM workbench_draft_preparations').get()!.n,0);
  const response=await f.request('/draft-preparation',{method:'POST',body});
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(Object.keys(response.body).sort(),['preparationId','skills']);
  assert.notEqual(response.body.preparationId,ids[0]);
  const again=await f.request('/draft-preparation',{method:'POST',body:{...body,preparationId:response.body.preparationId}});
  assert.deepEqual(again.body,response.body);assert.equal(new Set(ids).size,1);
  assert.equal(f.store.listConversations().length,0);
});

test('skills and usage stay behind conversation authorization and skill identity is frozen for retry', async t => {
  const f = await fixture(t);
  const id = f.seed();
  const root = `/conversations/${id}`;
  assert.equal((await f.request(root + '/skills', { authenticated: false })).status, 401);
  assert.equal((await f.request(root + '/skills?cwd=outside')).status, 400);
  const catalog = await f.request(root + '/skills');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.headers.get('cache-control'), 'no-store');
  assert.deepEqual(catalog.body, { skills: [{ id: 'a'.repeat(64), name: 'proof', label: 'Proof', description: 'Synthetic skill' }] });
  const context = { used: 600, capacity: 1000, estimated: true };
  f.store.setUsage(id, { total: 1200, context });
  f.store.setUsage(id, { total: 1199 });
  assert.deepEqual(snapshotSchema.parse((await f.request(root)).body).usage, { total: 1200, context });
  f.store.setUsage(id, { total: 1200, context: { ...context, used: 80 } });
  assert.equal(snapshotSchema.parse((await f.request(root)).body).usage?.context?.used, 80);
  f.store.setUsage(id, { total: 1200 });
  assert.deepEqual(snapshotSchema.parse((await f.request(root)).body).usage, { total: 1200 });
  const send = (payload: unknown, operationId: string) => f.request(root + '/operations', {
    method: 'POST', body: { id: operationId, type: 'message', payload },
  });
  const skill = { id: 'a'.repeat(64), label: 'Proof', start: 0, end: 7 };
  const payload = { text: '⬡ Proof', skills: [skill] };
  const entryId = randomUUID();
  f.store.changeQueue(id, { action: 'add', entryId, content: payload });
  const queued = f.store.readQueue(id).entries[0]!;
  const earlyId = randomUUID();
  assert.throws(() => f.store.claimQueue(id, entryId, queued.version, earlyId, { mode: 'current', target: 'synthetic-turn' }),
    { code: 'queue_skill_requires_next_turn' });
  assert.equal(f.store.getOperation(earlyId), null);
  assert.deepEqual(f.store.readQueue(id).entries, [queued]);
  f.store.changeQueue(id, { action: 'remove', entryId, version: queued.version });
  assert.equal((await send({ ...payload, skills: [{ ...skill, end: 8 }] }, randomUUID())).status, 400);
  const operationId = randomUUID();
  assert.equal((await send(payload, operationId)).status, 202);
  assert.equal((await send(payload, operationId)).status, 202);
  assert.equal((await send({ ...payload, skills: [{ ...skill, id: 'b'.repeat(64) }] }, operationId)).status, 409);
  await eventually(() => f.submissions.length === 1);
  assert.deepEqual(f.submissions, [operationId]);
});

test('direct forks preserve DSH session-local turns across pages, nested forks and renames', async t => {
  const f = await fixture(t);
  const a = f.seed();
  const turn = (session: string, n: number) => `dsh:${session}:turn:${n}`;
  const sessions = ['B', 'C', 'D'];
  f.adapter.state = async (binding, target) => ({
    ...nativeState, runId: turn(binding.id, 105),
    ...(target ? { terminalRunId: target, terminalStatus: 'completed' as const } : {}),
  });
  f.adapter.fork = async (parent, run, _title, bind) => {
    const id = sessions.shift()!;
    const binding = { ...parent, id, details: { inheritedRunId: turn(id, Number(run.split(':').at(-1))) } };
    bind(binding);
    return binding;
  };
  f.adapter.history = async (binding, cursor, limit = 50) => {
    const end = Number(cursor ?? 105);
    const start = Math.max(0, end - limit);
    const items = Array.from({ length: end - start }, (_, i): NativeItem => ({
      id: 'item-' + (start + i + 1), runId: turn(binding.id, start + i + 1), kind: 'assistant', text: 'synthetic', status: 'completed',
    }));
    return { items, olderCursor: start ? String(start) : null };
  };
  const url = (id: string) => '/conversations/' + id;
  const fork = async (id: string, runId: string) => {
    const created = await f.request(url(id) + '/fork', { method: 'POST', body: { id: randomUUID(), runId } });
    assert.equal(created.status, 200);
    return snapshotSchema.parse((await f.request(url(created.body.conversation.id))).body).conversation;
  };
  const parentRun = turn('private-native-binding', 12);
  const b = await fork(a, parentRun);
  const c = await fork(b.id, turn('B', 5));
  const d = await fork(a, parentRun);
  assert.deepEqual([b, c, d].map(row => row.title), [1, 2, 3].map(n => '<synthetic title> · 分叉 ' + n));
  assert.deepEqual(b.fork, { sourceId: a, runId: parentRun, childRunId: turn('B', 12) });
  assert.deepEqual(c.fork, { sourceId: b.id, runId: turn('B', 5), childRunId: turn('C', 5) });
  assert.equal((await f.request(url(b.id) + '/manage', { method: 'POST', body: { action: 'rename', title: 'renamed' } })).status, 200);
  const list = async (id: string) => forksSchema.parse((await f.request(url(id) + '/forks')).body).conversations;
  assert.deepEqual((await list(a)).map(row => row.id), [d.id, b.id]);
  assert.equal((await list(a))[1]?.title, 'renamed');
  assert.deepEqual((await list(b.id)).map(row => row.id), [c.id]);
  assert.deepEqual(await list(c.id), []);
  assert.equal((await f.request(url(a) + '/forks', { authenticated: false })).status, 401);
  assert.equal((await f.request(url(a) + '/forks?beforeId=' + c.id)).status, 400);
  assert.equal((await f.request(url(randomUUID()) + '/forks')).status, 404);
  const detail = snapshotSchema.parse((await f.request(url(b.id))).body);
  assert.deepEqual(detail.conversation.fork, b.fork);
  assert.ok(!detail.history.items.some(item => item.runId === c.fork?.runId));
  let cursor = detail.history.olderCursor;
  const runs: string[] = [];
  for (let index = 0; cursor && index < 2; index++) {
    const page = historyPageSchema.parse((await f.request(url(b.id) + '/history?cursor=' + encodeURIComponent(cursor))).body);
    runs.push(...page.items.map(item => item.runId!));
    cursor = page.olderCursor;
  }
  assert.equal(cursor, null);
  assert.equal(runs.filter(run => run === c.fork?.runId).length, 1);
  assert.equal(runs.filter(run => run === b.fork?.childRunId).length, 1);
});

test('workspace registration gates real HTTP and retains disk files, history and binding across removal', async t => {
  const f = await fixture(t, {}, true);
  const folder = join(f.root, 'existing');
  await mkdir(folder);
  await writeFile(join(folder, 'notes.md'), 'workspace evidence');
  await symlink(folder, join(f.root, 'alias'));
  const post = (path: string, body: unknown) => f.request(path, { method: 'POST', body });
  const selection = { rootId: 'shared', path: ['existing'] };
  assert.equal((await f.request('/workspace-directories', { method: 'POST', body: selection, authenticated: false })).status, 401);
  assert.equal((await f.request('/workspaces', { method: 'POST', body: selection, headers: { 'x-csrf-token': '' } })).status, 403);
  assert.deepEqual((await post('/workspace-directories', { ...selection, path: [] })).body,
    { currentDirectory: f.root, names: ['existing'], limited: false });
  assert.equal((await post('/workspace-directories', selection)).body.currentDirectory, folder);
  assert.equal((await post('/workspaces', { ...selection, path: ['..'] })).status, 400);
  assert.equal((await post('/workspaces', { ...selection, path: ['alias'] })).status, 409);
  assert.equal((await post('/workspaces', { ...selection, path: [], name: 'new-folder' })).status, 200);
  const registered = await post('/workspaces', selection);
  assert.equal(registered.status, 200);
  const workspaceId = registered.body.id as string;
  assert.equal((await post('/workspaces', selection)).body.id, workspaceId);
  const manage = (action: Record<string, unknown>) => post(`/workspaces/${workspaceId}/manage`, action);
  assert.equal((await manage({ action: 'rename', label: 'Display only' })).status, 200);
  assert.equal((await manage({ action: 'pin', pinned: true })).status, 200);
  assert.deepEqual((await f.request('/configuration')).body.workspaces[0],
    { id: workspaceId, label: 'Display only', directoryName: 'existing', pinned: true });
  const id = randomUUID();
  assert.equal((await post('/conversations', { id, harnessId: 'dsh', workspaceId, configuration })).status, 202);
  await eventually(() => f.store.getConversation(id)?.readiness === 'ready');
  const binding = f.store.getConversation(id)!.binding;
  assert.equal(binding?.cwd, folder);
  const history = [{ id: 'saved-message', kind: 'assistant', status: 'completed', text: 'Saved conversation' }] as const;
  f.setHistory([...history]);
  f.setState({ ...nativeState, status: 'waiting', runId: 'waiting-run', pendingInputs: 1 });
  assert.equal((await manage({ action: 'remove' })).body.error, 'workspace_remove_busy');
  f.setState(nativeState);
  const paused = f.pauseNextState();
  const removal = manage({ action: 'remove' });
  try {
    await eventually(paused.entered);
    const send = await post(`/conversations/${id}/operations`, { id: randomUUID(), type: 'message', payload: { text: 'Raced removal' } });
    assert.equal(send.body.error, 'workspace_remove_busy');
  } finally { paused.release(); }
  assert.equal((await removal).status, 200);
  assert.equal(new WorkspaceRegistry(f.db, [], f.roots).get(workspaceId)?.removed, 1);
  assert.equal((await f.request(`/conversations/${id}`)).body.history.items[0]?.text, 'Saved conversation');
  assert.equal((await post(`/conversations/${id}/operations`, { id: randomUUID(), type: 'message', payload: { text: 'Blocked' } })).body.error, 'workspace_removed');
  assert.equal((await f.request(`/workspaces/${workspaceId}/file?path=notes.md`)).body.error, 'workspace_removed');
  assert.equal(await readFile(join(folder, 'notes.md'), 'utf8'), 'workspace evidence');
  assert.equal((await manage({ action: 'restore' })).status, 200);
  assert.equal(f.store.getConversation(id)?.state.configurationVerified, false);
  await f.request(`/conversations/${id}`);
  assert.equal(f.store.getConversation(id)?.state.configurationVerified, false);
  assert.equal((await post(`/conversations/${id}/reading`, { readerId: randomUUID(), active: true })).status, 200);
  await eventually(() => f.store.getConversation(id)?.state.configurationVerified === true);
  assert.deepEqual(f.store.getConversation(id)?.binding, binding);
  assert.equal((await manage({ action: 'remove' })).status, 200);
  await rename(folder, join(f.root, 'moved'));
  await mkdir(folder);
  assert.equal((await manage({ action: 'restore' })).body.error, 'workspace_directory_changed');
  assert.equal((await f.request(`/conversations/${id}`)).body.history.items[0]?.text, 'Saved conversation');
  assert.deepEqual(f.submissions, []);
});

test('workbench real HTTP enforces authentication, input limits and the public DTO boundary', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/configuration', { authenticated: false })).status, 401);
  assert.equal((await f.request('/events', { authenticated: false })).status, 401);
  const config = await f.request('/configuration'); assert.equal(config.status, 200);
  assert.deepEqual(workbenchConfigurationSchema.parse(config.body).workspaces, [{ id: 'fixture', label: 'Synthetic workspace' }]);
  const create = { id: randomUUID(), harnessId: 'dsh', workspaceId: 'fixture', configuration };
  assert.equal((await f.request('/conversations', { method: 'POST', body: create, headers: { 'x-csrf-token': '' } })).status, 403);
  assert.equal((await f.request('/conversations', { method: 'POST', body: create, headers: { origin: 'https://attacker.example' } })).status, 403);
  assert.equal((await f.request('/conversations', { method: 'POST', body: { ...create, cwd: '/arbitrary' } })).status, 400);
  assert.equal((await f.request('/conversations/not-a-uuid')).status, 400);
  assert.equal((await f.request('/configuration?extra=1')).status, 400);
  const accepted = await f.request('/conversations', { method: 'POST', body: create }); assert.equal(accepted.status, 202);
  await eventually(() => f.store.getConversation(create.id)?.readiness === 'ready');
  const snapshot = await f.request(`/conversations/${create.id}`); assert.equal(snapshot.status, 200); snapshotSchema.parse(snapshot.body);
  for (const hidden of ['cwd', 'binding', 'details', 'nativeOlderCursor', '/operator-only', 'never-public']) assert.ok(!JSON.stringify(snapshot.body).includes(hidden), hidden);
  const oversized = await f.request(`/conversations/${create.id}/operations`, { method: 'POST', body: { id: randomUUID(), type: 'message', payload: { text: 'x'.repeat(16_001) } } });
  assert.equal(oversized.status, 400);
  assert.equal((await f.request('/conversations', { method: 'POST', body: { ...create, title: 'x'.repeat(70_000) } })).status, 413);
  const malformed = await fetch(`${f.base}/api/private/workbench/conversations`, { method: 'POST', headers: { cookie: f.credentials.cookie, origin, 'x-csrf-token': f.credentials.csrf, 'content-type': 'application/json' }, body: '{"__proto__":{"admin":true}}', signal: AbortSignal.timeout(5000) });
  assert.equal(malformed.status, 400); await malformed.arrayBuffer();
});

test('HTTP receipt loss retains stable operation identity and reconciliation never resends', async t => {
  const f = await fixture(t); const id = f.seed(); const operationId = randomUUID();
  const body = { id: operationId, type: 'message', payload: { text: 'Synthetic message, no real Harness.' } };
  // Deliberately discard the actual HTTP receipt; the caller retains only its original UUID.
  const response = await fetch(`${f.base}/api/private/workbench/conversations/${id}/operations`, { method: 'POST', headers: { cookie: f.credentials.cookie, origin, 'x-csrf-token': f.credentials.csrf, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  await response.body?.cancel();
  await eventually(() => f.store.getOperation(operationId)?.status === 'unknown');
  const recovered = await f.request(`/operations/${operationId}`); assert.equal(recovered.body.operation.status, 'unknown');
  assert.equal('payload' in recovered.body.operation, false); assert.equal('digest' in recovered.body.operation, false);
  const replay = await f.request(`/conversations/${id}/operations`, { method: 'POST', body }); assert.equal(replay.status, 202);
  const conflict = await f.request(`/conversations/${id}/operations`, { method: 'POST', body: { ...body, payload: { text: 'Different body' } } });
  assert.equal(conflict.status, 409); assert.equal(conflict.body.error, 'operation_id_conflict');
  const reconciled = await f.request(`/conversations/${id}/reconcile`, { method: 'POST', body: {} });
  assert.equal(reconciled.status, 200); assert.equal(reconciled.body.operations.find((item: { id: string }) => item.id === operationId).status, 'accepted');
  assert.deepEqual(f.submissions, [operationId]);
});

test('SSE preserves security headers, replays durable changes and resets expired cursors', async t => {
  const f = await fixture(t); const id = f.seed(); const cut = f.store.version();
  const first = await f.stream(`?cursor=${cut}`); assert.equal(first.response.status, 200);
  assert.match(first.response.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.equal(first.response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(first.response.headers.get('strict-transport-security'), 'max-age=31536000');
  assert.match(first.response.headers.get('cache-control')!, /no-store/);
  const ready = (await first.named('ready'))!; readyEventSchema.parse(ready.data); assert.equal(ready.data.revision, cut);
  heartbeatEventSchema.parse((await first.named('heartbeat'))!.data);
  // Live growth travels as appended text on the live stream and adds nothing to the durable change log.
  await f.live(id, { id: 'live-one', kind: 'assistant', status: 'running', text: 'first body' });
  const whole = (await liveFrame(first))!; assert.equal(whole.data.sequence, ready.data.live.sequence + 1);
  assert.deepEqual(whole.data.text, { value: 'first body' }); assert.equal(whole.data.item.id, 'live-one'); assert.equal(whole.data.item.text, undefined);
  const before = f.store.version();
  await f.live(id, { id: 'live-one', kind: 'assistant', status: 'running', text: 'first body, then more' });
  const appended = (await liveFrame(first))!; assert.equal(appended.data.sequence, whole.data.sequence + 1);
  assert.deepEqual(appended.data.text, { at: 'first body'.length, append: ', then more' });
  assert.equal(f.store.version(), before, 'live growth writes no change rows');
  // A durable change still carries a stable id and replays from the cursor.
  f.store.setConversationState(id, { error: 'synthetic-durable-change' });
  const emitted = (await first.named('change'))!; changeEventSchema.parse(emitted.data); assert.equal(emitted.id, String(emitted.data.revision)); first.close();
  await f.live(id, { id: 'live-one', kind: 'assistant', status: 'running', text: 'full current body after disconnect' });
  f.store.setConversationState(id, { error: 'synthetic-durable-change-2' });
  const replay = await f.stream('?cursor=0', { 'last-event-id': emitted.id! }); const resumedReady = (await replay.named('ready'))!;
  const resumed = (await replay.named('change'))!; assert.ok(resumed.data.revision > emitted.data.revision); replay.close();
  // Live output missed while disconnected comes back with the snapshot, which names the live position it reflects.
  const snapshot = snapshotSchema.parse((await f.request(`/conversations/${id}`)).body);
  assert.equal(snapshot.history.liveItems.find(item => item.id === 'live-one')?.text, 'full current body after disconnect');
  assert.deepEqual(snapshot.live, resumedReady.data.live);
  assert.equal((await f.request('/events?cursor=1e3')).status, 400);
  assert.equal((await f.request('/events?cursor=9007199254740992')).status, 400);
  for (let index = 0; index < 2002; index++) f.store.setConversationState(id, { error: `synthetic-history-${index}` });
  const expired = await f.stream('?cursor=0'); await expired.named('ready');
  const reset = (await expired.named('reset'))!; assert.equal(reset.data.revision, f.store.version()); assert.equal(reset.id, String(f.store.version())); expired.close();
});

test('logout closes only its session stream, and reset blocks the next event before heartbeat', async t => {
  const f = await fixture(t, { heartbeatMs: 5000 }); const id = f.seed();
  const first = await f.stream(); await first.named('ready');
  const secondCredentials = await f.login(); const second = await f.stream('', { cookie: secondCredentials.cookie }); await second.named('ready');
  const end = first.next().then(value => value === null, () => true);
  assert.equal((await f.request('/api/private/logout', { method: 'POST', body: {} })).status, 200);
  assert.equal(await end, true);
  await f.live(id, { id: 'after-logout', kind: 'notice', status: 'completed', text: 'Second session still authorized' });
  assert.deepEqual((await liveFrame(second))!.data.text, { value: 'Second session still authorized' });
  await f.auth.reset(randomBytes(32).toString('base64url'));
  const revoked = second.next().then(value => value === null, () => true);
  await f.live(id, { id: 'after-reset', kind: 'notice', status: 'completed', text: 'Must not reach revoked reader' });
  assert.equal(await revoked, true);
});

test('SSE capacity is released after client disconnect and app shutdown closes active streams', async t => {
  const f = await fixture(t, { maxConnections: 1, maxConnectionsPerSession: 1 });
  const first = await f.stream(); await first.named('ready');
  const excess = await f.request('/events'); assert.equal(excess.status, 429); assert.equal(excess.body.error, 'event_connection_limit'); first.close();
  await new Promise(resolve => setTimeout(resolve, 50));
  const replacement = await f.stream(); assert.equal(replacement.response.status, 200); await replacement.named('ready');
  const ended = (async () => {
    try { while (await replacement.next()) { /* Drain heartbeat frames already in flight. */ } }
    catch { /* Closing the socket may reject the pending read. */ }
  })();
  let deadline: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(new Error('active SSE stream did not close during shutdown')), 3000).unref();
  });
  try { await Promise.all([f.app.close(), Promise.race([ended, timedOut])]); }
  finally { clearTimeout(deadline); }
});

test('idle streams recheck revoked credentials, while oversized events fall back to complete HTTP bodies', async t => {
  const f = await fixture(t); const id = f.seed();
  const stream = await f.stream(); await stream.named('ready');
  const text = 'Synthetic long body '.repeat(8000);
  await f.live(id, { id: 'long-live', kind: 'assistant', status: 'running', text });
  const omitted = (await liveFrame(stream))!; assert.equal(omitted.data.omitted, true); assert.equal(omitted.data.itemId, 'long-live'); assert.equal(omitted.data.text, undefined);
  assert.equal((await f.request(`/conversations/${id}`)).body.history.liveItems.find((item: NativeItem) => item.id === 'long-live').text, text);
  // Once the page holds the body, later growth is small again.
  await f.live(id, { id: 'long-live', kind: 'assistant', status: 'running', text: text + 'tail' });
  assert.deepEqual((await liveFrame(stream))!.data.text, { at: text.length, append: 'tail' });
  await f.auth.reset(randomBytes(32).toString('base64url'));
  const revokedAt = Date.now();
  const ended = async () => { try { while (await stream.next()) { /* already-buffered heartbeat frames contain no private data */ } } catch { /* socket closed by credential check */ } };
  await ended();
  assert.ok(Date.now() - revokedAt < 1000, 'server heartbeat must close before the client safety timeout');
});

test('native pages shrink to fit the response budget, read through to the first message, and report bounded live output', async t => {
  const f = await fixture(t); const id = f.seed();
  const items: NativeItem[] = Array.from({ length: 16 }, (_, index) => ({ id: `large-${index}`, kind: 'assistant', status: 'completed', text: String(index).padStart(2, '0') + 'x'.repeat(1024 * 1024 - 2) }));
  f.setHistory(items);
  const first = await f.request(`/conversations/${id}`); assert.equal(first.status, 200); snapshotSchema.parse(first.body);
  assert.ok(first.body.history.items.length > 0 && first.body.history.items.length < items.length); assert.ok(first.body.history.olderCursor);
  assert.equal(first.body.history.items.at(-1).id, 'large-15');
  const seen: NativeItem[] = [...first.body.history.items]; let cursor: string | null = first.body.history.olderCursor;
  while (cursor) {
    const older = await f.request(`/conversations/${id}/history?cursor=${encodeURIComponent(cursor)}`);
    assert.equal(older.status, 200); historyPageSchema.parse(older.body);
    seen.unshift(...older.body.items); cursor = older.body.olderCursor;
  }
  assert.deepEqual(seen.map(item => item.id), items.map(item => item.id));
  for (const item of seen) assert.equal(item.text, items.find(candidate => candidate.id === item.id)!.text);
  assert.equal((await f.request(`/conversations/${id}/history?cursor=${Buffer.from(JSON.stringify({ c: randomUUID(), n: '4' })).toString('base64url')}`)).body.error, 'history_cursor_invalid');
  assert.equal((await f.request(`/conversations/${id}/history?cursor=bad%2Fcursor`)).status, 400);
  assert.equal((await f.request(`/conversations/${id}/history?cursor=${encodeURIComponent(first.body.history.olderCursor)}`, { authenticated: false })).status, 401);
  await f.live(id, { id: 'huge-live', kind: 'assistant', status: 'running', text: '\u0001'.repeat(1024 * 1024) });
  // Live output is bounded by the response budget: it is either returned whole or flagged as limited.
  await eventually(async () => { const body = (await f.request(`/conversations/${id}`)).body; return body.history.liveItemsLimited || body.history.liveItems.some((item: NativeItem) => item.id === 'huge-live'); });
  const limited = await f.request(`/conversations/${id}`); assert.equal(limited.status, 200); snapshotSchema.parse(limited.body);
  assert.ok(Buffer.byteLength(JSON.stringify(limited.body)) < 12 * 1024 * 1024);
  assert.ok((['workbench_items', 'workbench_live_items'].every(name => !f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(name))), 'no history body table exists');
});
test('a real non-reading TCP client is evicted under backpressure without an unbounded event queue', async t => {
  const f = await fixture(t, { maxConnections: 1, maxConnectionsPerSession: 1, slowClientMs: 100 }); const id = f.seed();
  const paused = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const request = httpGet(`${f.base}/api/private/workbench/events`, { headers: { cookie: f.credentials.cookie } }, response => { response.pause(); resolve(response); });
    request.setTimeout(8000, () => request.destroy()); request.on('error', reject); t.after(() => request.destroy());
  });
  assert.equal(paused.statusCode, 200); paused.on('error', () => {});
  const text = '\u0001'.repeat(7900);
  // Live frames are dropped, never queued, while a stream is blocked; output that keeps arriving fills the socket
  // until the stream stops draining, and the reader that never reads is evicted (ADR 0019).
  for (let batch = 0; batch < 60; batch++) {
    for (let index = 0; index < 20; index++) await f.live(id, { id: `backpressure-${batch}-${index}`, kind: 'assistant', status: 'running', text });
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await new Promise(resolve => setTimeout(resolve, 400));
  const replacement = await f.stream(); assert.equal(replacement.response.status, 200, 'slow client connection slot must be released');
  await replacement.named('ready'); replacement.close(); paused.destroy();
});

test('management filters before paging, preserves binding and guards archived submissions', async t => {
  const f = await fixture(t);
  const id = f.seed();
  const post = (path: string, body: unknown) => f.request(path, { method: 'POST', body });
  const manage = (body: unknown) => post(`/conversations/${id}/manage`, body);
  const search = (body: unknown) => post('/conversation-search', body);
  const title = '旧对话 100%_内容';
  const binding = f.store.getConversation(id)?.binding;
  assert.equal((await f.request('/conversation-search', { method: 'POST', authenticated: false, body: {} })).status, 401);
  assert.equal((await f.request(`/conversations/${id}/manage`, { method: 'POST', body: { action: 'archive', archived: true }, headers: { 'x-csrf-token': '' } })).status, 403);
  assert.equal((await manage({ action: 'rename', title: '   ' })).status, 400);
  assert.equal((await manage({ action: 'rename', title })).body.conversation.title, title);
  for (let index = 0; index < 8; index++) f.seed();
  const first = await search({ workspaceId: 'fixture' });
  assert.equal(first.body.conversations.length, 6);
  assert.ok(first.body.olderBeforeId);
  const second = await search({ workspaceId: 'fixture', beforeId: first.body.olderBeforeId });
  assert.equal(second.body.conversations.length, 3);
  assert.equal(new Set([...first.body.conversations, ...second.body.conversations].map(entry => entry.id)).size, 9);
  assert.deepEqual((await search({ title: '%_' })).body.conversations.map((entry: { id: string }) => entry.id), [id]);
  assert.deepEqual((await search({ workspaceId: 'other', title })).body.conversations, []);

  const operation = { id: randomUUID(), type: 'message', payload: { text: 'Concurrent synthetic submission' } };
  const [archive, send] = await Promise.all([manage({ action: 'archive', archived: true }), post(`/conversations/${id}/operations`, operation)]);
  assert.ok((archive.status === 200 && send.status === 409) || (archive.status === 409 && send.status === 202));
  const archivable = archive.status === 200 ? id : f.seed();
  const setArchive = (archived: boolean) => post(`/conversations/${archivable}/manage`, { action: 'archive', archived });
  assert.equal((await setArchive(true)).body.conversation.archived, true);
  assert.equal((await post(`/conversations/${archivable}/operations`, { ...operation, id: randomUUID() })).body.error, 'conversation_archived');
  assert.equal((await search({ archived: true })).body.conversations[0].id, archivable);
  assert.equal((await f.request(`/conversations/${archivable}`)).body.conversation.archived, true);
  assert.equal((await setArchive(false)).body.conversation.archived, false);
  assert.deepEqual(f.store.getConversation(id)?.binding, binding);
  assert.deepEqual((await search({ archived: true })).body.conversations, []);
});

test('draft defaults are authenticated, exclude unsent conversations, and expose only public fields', async t => {
  const f = await fixture(t); const id = f.seed();
  assert.equal((await f.request('/conversation-defaults', { authenticated: false })).status, 401);
  assert.deepEqual((await f.request('/conversation-defaults')).body, { conversation: null });
  const operation = { id: randomUUID(), conversationId: id, type: 'message' as const, payload: { text: 'sent' } };
  f.store.enqueueOperation(operation); f.store.claimOperation(operation.id); f.store.settleOperation(operation.id, { outcome: 'accepted' });
  const result = await f.request('/conversation-defaults?workspaceId=fixture');
  assert.equal(result.status, 200); assert.equal(result.body.conversation.id, id);
  assert.equal(result.body.conversation.cwd, undefined); assert.equal(result.body.conversation.binding, undefined);
  assert.equal((await f.request('/conversation-defaults?workspaceId=missing')).status, 404);
  assert.equal((await f.request('/conversation-defaults?extra=1')).status, 400);
  assert.equal((await f.request('/draft-files?workspaceId=fixture&harnessId=dsh', { authenticated: false })).status, 401);
  assert.equal((await f.request('/draft-files?workspaceId=fixture&harnessId=other')).status, 400);
  assert.equal((await f.request('/draft-files?workspaceId=fixture&harnessId=codex')).status, 409);
});

test('workspace bookmarks are private, scoped, paged, versioned and detached from draft creation', async t => {
  const f = await fixture(t, {}, true);
  async function register(name:string) {
    await mkdir(join(f.root,name));
    const created=await f.request('/workspaces',{method:'POST',body:{rootId:'shared',path:[name]}});
    return '/workspaces/'+created.body.id;
  }
  const a=await register('first'), b=await register('other');
  const post=(body:unknown,base=a)=>f.request(base+'/bookmarks',{method:'POST',body});
  const list={action:'list'};
  assert.equal((await f.request(a+'/bookmarks',{method:'POST',authenticated:false,body:list})).status,401);
  assert.equal((await f.request(a+'/bookmarks',{method:'POST',headers:{'x-csrf-token':''},body:list})).status,403);
  const input={action:'create',id:randomUUID(),title:'自己写',note:'自定义',text:'跨页问题\n\n不截断'};
  for(const bad of [{text:' '},{title:'  '},{text:'a'.repeat(16001)},{note:'b'.repeat(1001)},{source:{}},{action:'bookmark'}])
    assert.equal((await post({...input,...bad})).status,400);
  assert.equal((await post(input)).status,200);
  for(let i=0;i<30;i++)assert.equal((await post({...input,id:randomUUID()})).status,200);
  const first=await post(list);
  assert.match(first.headers.get('Cache-Control')!,/no-store/);
  assert.equal(first.body.entries.length,30);
  assert.equal((await post(list,b)).body.entries.length,0);
  const second=await post({...list,before:first.body.next});
  assert.equal(second.body.entries.length,1);
  assert.equal(second.body.entries[0].id,input.id);
  const info={id:input.id,version:1};
  for(const command of [{...info,action:'read'},{...info,action:'remove'},{...input,action:'edit',version:1}])
    assert.equal((await post(command,b)).status,409);
  const changed={...input,action:'edit',version:1,text:'新问题'};
  assert.equal((await post(changed)).status,200);
  assert.equal((await post(changed)).status,409);
  assert.equal((await post({...info,action:'read',version:2})).body.text,changed.text);
  assert.equal((await post({...info,action:'remove',version:2})).status,200);
  await f.request(a+'/manage',{method:'POST',body:{action:'remove'}});
  assert.equal((await post(list)).status,403);
  assert.equal((await post({...input,id:randomUUID()})).status,403);
  assert.deepEqual(f.store.listConversations(),[]);
});

test('draft files stay within a registered workspace and do not create conversations', async t => {
  const f = await fixture(t, {}, true); const folder = join(f.root, 'draft');
  await mkdir(folder); await writeFile(join(folder, 'notes.md'), 'draft');
  const registered = await f.request('/workspaces', { method: 'POST', body: { rootId: 'shared', path: ['draft'] } });
  const id = registered.body.id;
  const path = `/draft-files?workspaceId=${id}&harnessId=dsh`;
  const result = await f.request(path);
  assert.equal(result.status, 200); assert.ok(JSON.stringify(result.body.files).includes('notes.md'));
  assert.deepEqual(f.store.listConversations(), []);
  assert.notEqual((await f.request(path + '&directory=..')).status, 200);
  await f.request(`/workspaces/${id}/manage`, { method: 'POST', body: { action: 'remove' } });
  assert.notEqual((await f.request(path)).status, 200);
});


test('draft skills report capability without creating a conversation and preserve authentication', async t => {
  const f = await fixture(t);
  const path = '/draft-skills?workspaceId=fixture&harnessId=dsh';
  assert.equal((await f.request(path, { authenticated: false })).status, 401);
  assert.deepEqual((await f.request(path)).body, { supported: false, skills: [], reason: 'draft_skills_unavailable' });
  assert.equal((await f.request('/draft-skills?workspaceId=fixture&harnessId=codex')).status, 409);
  assert.equal((await f.request('/draft-skills?workspaceId=missing&harnessId=dsh')).status, 404);
  assert.equal((await f.request(path + '&unexpected=1')).status, 400);
  const skills = [{ id: 'b'.repeat(64), name: 'draft', label: 'Draft', description: 'Native skill' }];
  f.adapter.draftSkills = async cwd => { assert.equal(cwd, '/operator-only/synthetic-workspace'); return skills; };
  assert.deepEqual((await f.request(path)).body, { supported: true, skills });
  assert.deepEqual(f.store.listConversations(), []);
  f.adapter.draftSkills = async () => { throw new Error('native failure'); };
  const failed = await f.request(path);
  assert.equal(failed.status, 503); assert.equal(failed.body.error, 'skill_catalog_unavailable');
});


test('history defaults split legacy DSH model effort without changing persisted identity', async t => {
  const f = await fixture(t);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const model = { provider: 'deepseek', model: 'chat', reasoningEffort: 'high' };
  f.adapter.normalizeConfiguration = configuration => {
    const selected = JSON.parse(Buffer.from(configuration.modelId, 'base64url').toString('utf8'));
    return { ...configuration, modelId: encode({ provider: selected.provider, model: selected.model }), reasoningEffort: selected.reasoningEffort };
  };
  const configuration = { modelId: encode(model), permissionId: 'workspace-write' };
  const input = { id: randomUUID(), harnessId: 'dsh' as const, workspaceId: 'fixture',
    cwd: '/operator-only/synthetic-workspace', configuration };
  f.store.createConversation(input);
  const binding = { id: 'legacy-binding', cwd: input.cwd, configuration, details: {} };
  f.store.saveBinding(input.id, binding);
  const op = { id: randomUUID(), conversationId: input.id, type: 'message' as const, payload: { text: 'legacy accepted' } };
  f.store.enqueueOperation(op); f.store.claimOperation(op.id); f.store.settleOperation(op.id, { outcome: 'accepted' });
  for (const path of ['/conversation-defaults', '/conversation-defaults?workspaceId=fixture']) {
    const response = await f.request(path);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.conversation.configuration, {
      modelId: encode({ provider: model.provider, model: model.model }), permissionId: 'workspace-write', reasoningEffort: 'high',
    });
  }
  assert.deepEqual(f.store.getConversation(input.id)?.configuration, configuration);
  assert.deepEqual(f.store.getConversation(input.id)?.binding, binding);
  assert.equal(f.store.createConversation(input).created, false);
});

test('attention requires authentication, orders live, failed and unknown work before unread results, and reading clears unread on every device', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/attention', { authenticated: false })).status, 401);
  assert.equal((await f.request('/attention?limit=5')).status, 400);
  const finished = (runId: string, status: 'idle' | 'failed' = 'idle'): NativeState =>
    ({ ...nativeState, status, runId, terminalRunId: runId, terminalStatus: status === 'idle' ? 'completed' : 'failed' });
  const seeded = new Set<string>();
  for (let index = 0; index < 52; index++) {
    const id = f.seed(); f.store.setConversationState(id, { state: finished('run-' + index) }); seeded.add(id);
  }
  // Recency is the sidebar order (latest activity, then identity).
  const unread = f.store.listConversations({ limit: 1000 }).map(entry => entry.id).filter(id => seeded.has(id));
  const failed = f.seed(); f.store.setConversationState(failed, { state: finished('failed-run', 'failed') });
  const unknown = f.seed(); f.store.setConversationState(unknown, { state: { ...nativeState, status: 'unknown', configurationVerified: false, reason: 'native_observation_unavailable' } });
  const waiting = f.seed(); f.store.setConversationState(waiting, { state: { ...nativeState, status: 'waiting', runId: 'waiting-run' } });
  const running = f.seed(); f.store.setConversationState(running, { state: { ...nativeState, status: 'running', runId: 'running-run' } });
  f.seed();
  const attention = await f.request('/attention');
  assert.equal(attention.status, 200);
  const view = attentionSchema.parse(attention.body);
  assert.equal(view.unread, 54, 'every unread conversation counts, beyond the listed 50');
  assert.equal(view.conversations.length, 50);
  assert.deepEqual(view.conversations.map(entry => entry.id), [running, waiting, failed, unknown, ...unread.slice(0, 46)]);
  assert.deepEqual(view.conversations.map(entry => entry.unread), [false, false, true, true, ...Array(46).fill(true)]);
  const target = unread[0]!;
  const listed = conversationListSchema.parse((await f.request('/conversations')).body).conversations;
  assert.equal(listed.find(entry => entry.id === target)?.unread, true);
  assert.equal(listed.find(entry => entry.id === running)?.unread, false);
  const searched = await f.request('/conversation-search', { method: 'POST', body: { title: 'synthetic' } });
  assert.equal(searched.body.conversations.find((entry: { id: string }) => entry.id === target)?.unread, true);
  // Another device opens the target: the reader's mark reaches this device through the change stream.
  f.setState(f.store.getConversation(target)!.state);
  const events = await f.stream();
  assert.equal((await events.named('ready'))?.name, 'ready');
  assert.equal((await f.request(`/conversations/${target}/reading`, { method: 'POST', body: { readerId: randomUUID(), active: true } })).status, 200);
  for (;;) { const event = await events.named('change'); assert.ok(event); if (changeEventSchema.parse(event.data).conversationId === target) break; }
  events.close();
  assert.equal(snapshotSchema.parse((await f.request(`/conversations/${target}`)).body).conversation.unread, false);
  const after = attentionSchema.parse((await f.request('/attention')).body);
  assert.equal(after.unread, 53);
  assert.equal(after.conversations.some(entry => entry.id === target), false);
});

test('change events mark only list-visible changes, so unopened conversations refresh lists on status changes, not on usage', async t => {
  const f = await fixture(t); const id = f.seed();
  const stream = await f.stream(); await stream.named('ready');
  const next = async () => changeEventSchema.parse((await stream.named('change'))!.data);
  f.store.setConversationState(id, { state: { ...nativeState, status: 'running', runId: 'summary-run' } });
  assert.equal((await next()).summary, true, 'a page learns the first summary it has not seen');
  f.store.setUsage(id, { total: 100 });
  const usage = await next();
  assert.equal(usage.conversationId, id); assert.equal(usage.summary, undefined, 'token usage alone does not touch the list');
  f.store.setUsage(id, { total: 200 });
  assert.equal((await next()).summary, undefined);
  f.store.setConversationState(id, { state: { ...nativeState, status: 'idle', runId: 'summary-run', terminalRunId: 'summary-run', terminalStatus: 'completed' } });
  assert.equal((await next()).summary, true, 'running to done reaches every list');
  f.store.renameConversation(id, '新的示例标题');
  assert.equal((await next()).summary, true);
});

test('answering a native request requires a session, CSRF and same origin, and validates identity and shape', async t => {
  const f = await fixture(t); const id = f.seed();
  const path = `/conversations/${id}/requests/cx_synthetic/answer`;
  const body = { id: randomUUID(), answer: { kind: 'approval', decision: 'accept' } };
  assert.equal((await f.request(path, { method: 'POST', body, authenticated: false })).status, 401);
  assert.equal((await f.request(path, { method: 'POST', body, headers: { 'x-csrf-token': '' } })).status, 403);
  assert.equal((await f.request(path, { method: 'POST', body, headers: { origin: 'https://attacker.example' } })).status, 403);
  assert.equal((await f.request(`/conversations/${id}/requests/..%2Fescape/answer`, { method: 'POST', body })).status, 400);
  assert.equal((await f.request(path, { method: 'POST', body: { ...body, answer: { kind: 'approval', decision: 'always' } } })).status, 400);
  assert.equal((await f.request(path, { method: 'POST', body: { ...body, extra: true } })).status, 400);
  const missing = await f.request(path, { method: 'POST', body });
  assert.deepEqual([missing.status, missing.body.error], [404, 'request_not_found']);
  assert.equal((await f.request(`/conversations/${id}/request-answers/${randomUUID()}/reconcile`, { method: 'POST', body: {} })).status, 404);
  assert.equal((await f.request(`/conversations/${id}`)).body.requests, undefined, 'no open requests, no request list');
});

test('state-only changes say so on the stream, and the state endpoint carries no history (ADR 0020)', async t => {
  const f = await fixture(t); const id = f.seed();
  f.setHistory([{ id: 'history-1', kind: 'assistant', status: 'completed', text: 'History body that a state read must not carry' }]);
  const stream = await f.stream(); await stream.named('ready');
  f.store.setConversationState(id, { error: 'synthetic-state-change' });
  const state = changeEventSchema.parse((await stream.named('change'))!.data); assert.equal(state.scope, 'state');
  f.store.markNative(id, 'page:synthetic-change');
  const content = changeEventSchema.parse((await stream.named('change'))!.data); assert.equal(content.scope, undefined);
  const response = await f.request(`/conversations/${id}/state`); assert.equal(response.status, 200);
  const body = conversationStateSchema.parse(response.body);
  assert.equal(body.conversation.id, id); assert.equal(body.conversation.error, 'synthetic-state-change');
  assert.ok(!('history' in response.body) && !('turnFiles' in response.body) && !('live' in response.body));
  assert.ok(!JSON.stringify(response.body).includes('History body'), 'no history text leaks into a state read');
  assert.equal((await f.request(`/conversations/${id}/state`, { authenticated: false })).status, 401);
  assert.equal((await f.request(`/conversations/${randomUUID()}/state`)).status, 404);
  assert.equal((await f.request(`/conversations/${id}/state?extra=1`)).status, 400);
});

for (const harness of ['codex', 'dsh'] as const) test(harness + ' nested forks rehydrate only proven input, images and citations on older native pages', async t => {
  const f = await fixture(t, {}, false, harness);
  const source = f.seed(), foreign = f.seed(), root = 'private-native-binding';
  const path = (id: string) => '/conversations/' + id;
  const post = (url: string, body: unknown) => f.request(url, { method: 'POST', body });
  const dsh = harness === 'dsh';
  const run = (session: string, n: number) => dsh ? 'dsh:' + session + ':turn:' + n : 'turn-' + n;
  const item = (session: string, n: number) => dsh ? 'dsh:' + session + ':event:' + n : 'item-' + n;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZAAAAABJRU5ErkJggg==','base64');
  const quote = (itemId: string, text: string) => ({ type: 'quote' as const, itemId, text });
  const submitted = (id: string, text: string, turn?: number) => {
    const image = f.store.resources.put(id, text + '.png', Buffer.concat([png, Buffer.from(text)]));
    const op = randomUUID();
    f.store.enqueueOperation({ id: op, conversationId: id, type: 'message', payload: {
      text, images: [image], references: [quote(item(root, 1), 'first answer')],
    } });
    f.store.claimOperation(op);
    f.store.settleOperation(op, { outcome: 'accepted', runId: turn ? run(root, turn) : undefined });
    return { image, op };
  };
  const original = submitted(source, 'original', 2), missing = submitted(source, 'no-turn');
  const unrelated = submitted(foreign, 'unrelated', 2), later = submitted(source, 'later', 4);
  const sessions = ['child', 'nested', 'sibling'];
  f.adapter.state = async (binding, target) => ({
    ...nativeState, runId: run(binding.id, binding.id === root ? 4 : 3),
    ...(target ? { terminalRunId: target, terminalStatus: 'completed' as const } : {}),
  });
  f.adapter.fork = async (parent, _turn, _title, bind) => {
    const id = sessions.shift()!;
    const binding = { ...parent, id, details: { inheritedRunId: run(id, 3), ...(dsh ? { atSeq: 100, inheritedTurn: 3 } : {}) } };
    bind(binding);
    return binding;
  };
  f.adapter.history = async ({ id }, cursor, limit = 50) => {
    const user = (seq: number, operationId: string): NativeItem => ({
      id: item(id, seq), kind: 'user', runId: run(id, 2), status: 'completed', text: 'native input', operationId,
    });
    const items: NativeItem[] = [
      { id: item(id, 1), kind: 'assistant', runId: run(id, 1), status: 'completed', text: 'first **answer** and [file_name](note.md)' },
      user(2, original.op), user(3, later.op), user(4, unrelated.op), user(5, missing.op),
      ...(dsh ? [user(101, original.op), { ...user(6, original.op), id: item('other', 6) }] : []),
      { id: item(id, 7), kind: 'assistant', runId: run(id, 2), status: 'completed', text: '', imageSources: [{ data: png.toString('base64') }] },
      { id: item(id, 8), kind: 'tool', runId: run(id, 2), status: 'completed', text: 'edited', fileEdits: ['note.md'] },
      ...Array.from({ length: 110 }, (_, i): NativeItem => ({
        id: 'reply-' + i, kind: 'assistant', runId: run(id, 3), status: 'completed', text: 'response ' + i,
      })),
    ];
    const end = Number(cursor ?? items.length), start = Math.max(0, end - limit);
    return { items: items.slice(start, end), olderCursor: start ? String(start) : null };
  };
  const fork = async (id: string, session: string) => {
    const child = randomUUID();
    const result = await post(path(id) + '/fork', { id: child, runId: run(session, 3) });
    assert.equal(result.status, 200, result.body.error);
    return child;
  };
  const child = await fork(source, root), nested = await fork(child, 'child');
  assert.equal((await post(path(source) + '/manage', { action: 'archive', archived: true })).status, 200);
  assert.equal((await post(path(source) + '/fork', { id: randomUUID(), runId: run(root, 3) })).body.error, 'conversation_archived');
  const url = path(nested);
  const snapshot = snapshotSchema.parse((await f.request(url)).body);
  assert.deepEqual(snapshot.operations, []);
  const history = async (id: string, session: string, latest: typeof snapshot.history) => {
    const items = [...latest.items];
    let cursor = latest.olderCursor;
    while (cursor) {
      const page = historyPageSchema.parse((await f.request(path(id) + '/history?cursor=' + encodeURIComponent(cursor))).body);
      items.unshift(...page.items);
      cursor = page.olderCursor;
      if (!cursor) assert.deepEqual(page.turnFiles, [{ runId: run(session, 2), paths: ['note.md'], limited: false }]);
    }
    return items;
  };
  const items = await history(nested, 'nested', snapshot.history);
  assert.equal(new Set(items.map(value => value.id)).size, items.length);
  assert.equal(items.at(-1)?.text, 'response 109');
  const reply = item('nested', 1), input = items[1]!;
  assert.equal(input.text, 'original');
  assert.deepEqual(input.references, [quote(reply, 'first answer')]);
  for (const forged of items.slice(2, dsh ? 7 : 5)) {
    assert.equal(forged.text, 'native input');
    assert.equal(forged.images, undefined);
    assert.equal(forged.references, undefined);
  }
  const resource = (id: string, owner = nested) => f.app.inject({ url: '/api/private/workbench' + path(owner) + '/resources/' + id, headers: { cookie: f.credentials.cookie } });
  assert.deepEqual((await resource(input.images![0]!.id)).rawPayload, Buffer.concat([png, Buffer.from('original')]));
  assert.deepEqual((await resource(items.find(value => value.id === item('nested', 7))!.images![0]!.id)).rawPayload, png);
  for (const entry of [original, later, unrelated, missing]) assert.equal((await resource(entry.image.id)).statusCode, 404);
  const send = (references: unknown[], images?: unknown[]) => post(url + '/operations', {
    id: randomUUID(), type: 'message', payload: { text: 'continue', references, images },
  });
  for (const ref of [quote(reply, 'filename'), quote(input.id, 'first answer'), quote('future', 'later')])
    assert.equal((await send([ref])).body.error, 'quote_source_changed');
  assert.equal((await send([], [later.image])).status, 404);
  let actual = '';
  f.adapter.submit = async (_binding, operation) => { actual = operation.text; return { outcome: 'accepted', runId: run('nested', 4) }; };
  assert.equal((await send([quote(reply, 'first answer and file_name'), quote(input.id, 'original')])).status, 202);
  await eventually(() => !!actual);
  assert.ok(actual.includes('[引用消息 ' + reply + ']\nfirst answer and file_name'));
  assert.ok(actual.includes('[引用消息 ' + input.id + ']\noriginal'));
  assert.equal(f.store.listOperations({ conversationId: nested }).length, 1);
  assert.equal((await post(path(source) + '/manage', { action: 'archive', archived: false })).status, 200);
  const sibling = await fork(source, root);
  const list = async (id: string) => forksSchema.parse((await f.request(path(id) + '/forks')).body).conversations.map(row => row.id);
  const remove = (id: string) => post(path(id) + '/delete', { confirm: true });
  const attempts: string[] = [];
  f.adapter.delete = async binding => {
    attempts.push(binding.id);
    if (attempts.length === 1) throw new HarnessError('codex_delete_unsupported');
    if (attempts.length === 2) throw new HarnessError('codex_delete_unknown');
  };
  if (dsh) {
    for (const id of [source, nested]) assert.equal((await remove(id)).body.error, 'conversation_delete_unsupported');
    assert.deepEqual(attempts, []);
    assert.deepEqual(await list(child), [nested]);
  } else {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const failure = await remove(nested);
      assert.ok(failure.status >= 400);
      assert.equal(attempts.length, attempt);
      assert.equal(f.store.deletions.get(nested)?.status, 'failed');
      assert.deepEqual(await list(child), [nested]);
      assert.equal((await remove(child)).body.error, 'conversation_has_forks');
      assert.equal((await resource(input.images![0]!.id)).statusCode, 200);
    }
    assert.equal((await remove(nested)).body.status, 'completed');
    assert.deepEqual(attempts, ['nested', 'nested', 'nested']);
    assert.deepEqual(await list(child), []);
    assert.equal((await resource(input.images![0]!.id)).statusCode, 404);
  }
  assert.deepEqual(await list(source), [sibling, child]);
  for (const [id, session] of [[source, root], [child, 'child'], [sibling, 'sibling']] as const) {
    const detail = snapshotSchema.parse((await f.request(path(id))).body);
    assert.equal(detail.conversation.fork?.sourceId, id === source ? undefined : source);
    const remaining = await history(id, session, detail.history);
    const message = remaining[1]!;
    assert.equal(message.text, 'original');
    assert.deepEqual(message.references, [quote(item(session, 1), 'first answer')]);
    assert.deepEqual((await resource(message.images![0]!.id, id)).rawPayload, Buffer.concat([png, Buffer.from('original')]));
    const output = remaining.find(value => value.id === item(session, 7))!;
    assert.deepEqual((await resource(output.images![0]!.id, id)).rawPayload, png);
  }
});

test('notebook commands and review counts require a live private workspace and never start a conversation', async t => {
  const f = await fixture(t,{},true);
  async function register(name:string) {
    await mkdir(join(f.root,name));
    return (await f.request('/workspaces',{method:'POST',body:{rootId:'shared',path:[name]}})).body.id as string;
  }
  const a = await register('a'), b = await register('b');
  const path = (id:string) => '/workspaces/'+id+'/notebook';
  const post = (body:unknown,id=a) => f.request(path(id),{method:'POST',body});
  const today = '2027-01-01';
  const counts = () => f.request('/review-counts',{method:'POST',body:{today}});
  const list = {action:'list'};
  for (const url of [path(a),'/review-counts']) {
    const body = url === path(a) ? list : {today};
    assert.equal((await f.request(url,{method:'POST',body,authenticated:false})).status,401);
    assert.equal((await f.request(url,{method:'POST',body,headers:{'x-csrf-token':''}})).status,403);
    assert.equal((await f.request(url+'?unexpected=1',{method:'POST',body})).status,400);
  }
  assert.equal((await post({action:'holdings'})).status,403);
  assert.equal((await post({action:'holdings',through:'../../'})).status,400);
  assert.equal((await post({action:'holdings',python:'/tmp/test'})).status,400);
  assert.equal((await post({action:'original',ref:{date:today,base:'0'.repeat(64)}})).status,403);
  const input = {action:'create',id:randomUUID(),target:{kind:'watch',name:'样例'},content:{text:'仅本人可见\n\n新的思路'},
    due:'2026-12-31',checkDay:'2027-01-08'};
  assert.equal((await post({...input,target:{kind:'portfolio'}})).status,403);
  for (const bad of [{due:'2027-02-29'},{content:{text:' '}},{content:{text:'a'.repeat(16001)}},{target:{kind:'none',amount:1}},
    {source:{date:today,base:'0'.repeat(64),path:'../escape'}},{workspace:b}])
    assert.equal((await post({...input,...bad})).status,400);
  assert.equal((await post(input)).status,200);
  assert.equal((await post(input)).status,409);
  assert.equal((await post({...input,id:randomUUID(),due:today})).status,200);
  assert.match((await counts()).headers.get('Cache-Control')!,/no-store/);
  assert.deepEqual((await counts()).body,[{workspace:a,late:1,today:1}]);
  assert.equal((await post(list)).body.enabled,false);
  assert.deepEqual((await post(list,b)).body.entries,[]);
  const command = {id:input.id,version:1,action:'reschedule',due:'2027-01-04'};
  assert.equal((await post(command,b)).status,409);
  assert.equal((await post(command)).status,200);
  assert.equal((await post(command)).status,409);
  assert.deepEqual((await counts()).body,[{workspace:a,late:0,today:1}]);
  assert.equal((await post(list)).body.entries[1].checkDay,input.checkDay);
  assert.equal((await f.request('/workspaces/'+a+'/manage',{method:'POST',body:{action:'remove'}})).status,200);
  assert.deepEqual((await counts()).body,[]);
  assert.equal((await post(list)).status,403);
  assert.deepEqual(f.store.listConversations(),[]);
});
