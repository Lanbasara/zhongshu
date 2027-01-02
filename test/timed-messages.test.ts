import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { HarnessAdapter, HarnessId, HarnessInput, NativeItem, NativeState, Receipt } from '../src/harness/types.ts';
import { openDatabase } from '../src/server/database.ts';
import { afterProductRestore, productMigrations } from '../src/server/migrations.ts';
import { createWorkbenchStore } from '../src/server/workbench-store.ts';
import { Workbench } from '../src/server/workbench.ts';
import { lateWindow, messageInstant, timedText } from '../src/shared/timed-messages.ts';
import { scheduleItems } from '../src/web/schedule-model.ts';

const idle: NativeState = { status: 'idle', pendingInputs: 0, configurationVerified: true };
const words = '  前面的结论还成立吗？\n原话保留 🛰  ';
const tomorrow = Date.parse('2031-05-05T07:00:00Z');
const registered = { id: 'lab', label: 'Lab', directory: '/synthetic/timing' };
const session = 'existing-native-id';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

function lab(t: TestContext, harnessId: HarnessId = 'codex') {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = tomorrow - 30_000;
  const dir = mkdtempSync(join(tmpdir(), 'timed-'));
  const db = openDatabase(dir, productMigrations);
  const store = createWorkbenchStore(db, { now: () => now });
  const id = randomUUID();
  const configuration = { modelId: 'test', permissionId: 'limited' };
  const calls: { target: string; input: HarnessInput }[] = [];
  const history: NativeItem[] = [];
  const native = {
    state: idle, reads: 0, submitted: undefined as undefined | ((input: HarnessInput) => Promise<Receipt>),
    reconciled: [] as string[],
  };
  const peer: HarnessAdapter = {
    id: harnessId, planMode: harnessId === 'codex' ? 'per-turn' : 'native',
    async create() { throw Error('new_thread'); },
    async catalog() { throw Error('unexpected_catalog'); },
    async state() { ++native.reads; return native.state; },
    async history() { return { items: structuredClone(history), olderCursor: null }; },
    async submit(binding, input) {
      calls.push({ target: binding.id, input });
      if (native.submitted) return native.submitted(input);
      const runId = randomUUID();
      history.push({ kind: 'user', text: input.text, id: randomUUID(), operationId: input.id, runId, status: 'completed' });
      native.state = { ...idle, runId, status: 'running' };
      return { outcome: 'accepted', runId };
    },
    async reconcile(_binding, operation) { native.reconciled.push(operation); return { outcome: 'unknown', reason: 'lost' }; },
    async watch() { return () => {}; }, async close() {}, async stop() { throw Error('unexpected_stop'); },
  };
  store.createConversation({ id, harnessId, configuration, cwd: registered.directory, workspaceId: registered.id });
  store.saveBinding(id, { configuration, id: session, cwd: registered.directory, details: {} });
  store.setConversationState(id, { readiness: 'ready', state: idle });
  const services: Workbench[] = [];
  const fresh = () => {
    const service = new Workbench(store, [registered], new Map([[harnessId, peer]]));
    services.push(service);
    return service;
  };
  const work = fresh();
  const command = { action: 'confirm' as const, id: randomUUID(), version: 0, text: words, dueAt: tomorrow, timeZone: 'Asia/Shanghai' };
  const entries = () => store.timed.list(id);
  const tick = async (at = tomorrow) => {
    now = at; t.mock.timers.tick(1000);
    // Flush native RPC and observation promises. Only the application interval and the store's clock are virtual.
    await delay(0);
  };
  const manual = async () => {
    await work.enqueue({ id: randomUUID(), conversationId: id, type: 'message', payload: { text: words } });
    await delay(0);
  };
  t.after(async () => {
    for (const service of services) await service.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { id, db, work, fresh, store, peer, native, calls, history, command, entries, manual, tick };
}

test('typed text and valid local times survive unchanged, including arbitrary Unicode and DST boundaries', () => {
  assert.equal(timedText.parse(words), words);
  for (const text of ['/compact', '  /recall hit', '\u0000', '\udfff', '   ']) assert.equal(timedText.safeParse(text).success, false);
  assert.equal(messageInstant('2031-05-05', '15:00', 'Asia/Shanghai'), tomorrow);
  assert.equal(messageInstant('2026-03-08', '02:30', 'America/New_York'), null);
  assert.equal(messageInstant('2026-11-01', '01:30', 'America/New_York'), null);
  assert.equal(messageInstant('2026-02-29', '01:30', 'UTC'), null);
});

for (const harness of ['codex','dsh'] as const) {
  test(`${harness} accepts the same input as manual, including the Plan choice at delivery and human changes in between`, async t => {
    const f = lab(t, harness);
    await f.work.start();
    f.work.changeTimedMessage(f.id, f.command);
    assert.equal(f.calls.length, 0);
    assert.equal(f.store.listOperations({ conversationId: f.id }).length, 0);
    if (harness === 'codex') await f.work.setPlan(f.id, true);
    await f.manual();
    assert.equal(f.calls.length, 1);
    await f.tick();
    assert.equal(f.calls.length, 1);
    assert.equal(f.entries()[0]?.state, 'pending');
    f.native.state = { ...f.native.state, status: 'idle' };
    await f.tick(tomorrow + 700);
    assert.equal(f.calls.length, 2);
    const first = f.calls[0]!, second = f.calls[1]!;
    assert.equal(second.target, session);
    assert.deepEqual(second, { ...first, input: { ...first.input, id: second.input.id } });
    assert.equal(second.input.plan, harness === 'codex' ? true : undefined);
    assert.equal(second.input.text, words);
    assert.equal(f.store.isScheduledOperation(second.input.id), false);
    assert.equal(f.store.timed.guarded(), true);
    const timing = { confirmedAt: tomorrow - 30_000, sentAt: tomorrow + 700 };
    assert.deepEqual(f.store.timed.stamp(second.input.id), timing);
    assert.deepEqual((await f.work.open(f.id)).history.items.at(-1)?.timed, timing);
    await assert.rejects(f.work.proposeTimedMessage(registered.id, harness, session, { ...f.command, dueAt: tomorrow + 8000 }), { code: 'timed_proposal_unavailable' });
    await assert.rejects(f.work.recall(registered.id, { harness, session }, { action: 'find', terms: ['old'], days: 0, limit: 1, archived: false }), { code: 'recall_not_allowed' });
    f.native.state = { ...f.native.state, status: 'idle' };
    await f.work.reconcile(f.id);
    await f.tick(tomorrow + lateWindow);
    assert.equal(f.store.timed.guarded(), false);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.entries(), []);
    const messages = f.store.timed.agenda();
    assert.equal(messages[0]?.state, 'sent');
    const items = scheduleItems({ messages, timeline: [], automations: [], notifications: [], now: tomorrow, from: '2031-05-04', to: '2031-05-06' });
    assert.equal(items[0]?.kind, 'message');
    assert.equal(items[0]?.conversationId, f.id);
  });

  test(`${harness} can propose in a live manual turn but cannot confirm, displace confirmed text or schedule a series`, async t => {
    const f = lab(t, harness);
    const propose = (text: string) => f.work.proposeTimedMessage(registered.id, harness, session, { text, dueAt: tomorrow, timeZone: 'UTC' });
    await f.work.start();
    await assert.rejects(propose(words), { code: 'timed_proposal_unavailable' });
    await f.manual();
    await propose(words);
    const old = f.entries()[0]!;
    assert.equal(old.state, 'proposal');
    assert.equal(old.confirmedAt, undefined);
    await propose('proposal #2');
    assert.equal(f.entries().length, 1);
    assert.throws(() => f.work.changeTimedMessage(f.id, { ...f.command, id: old.id, version: old.version }), { code: 'timed_message_changed' });
    const edited = f.entries()[0]!;
    f.work.changeTimedMessage(f.id, { ...f.command, id: edited.id, version: edited.version });
    await propose('never confirmed');
    assert.equal(f.entries().length, 2);
    assert.equal(f.store.timed.agenda().length, 1);
    f.native.state = { ...f.native.state, status: 'idle' };
    assert.equal(f.store.getConversation(f.id)?.state.status, 'running');
    await assert.rejects(propose('after the turn ended'), { code: 'timed_proposal_unavailable' });
    assert.equal(f.entries().find(entry => entry.state === 'proposal')?.text, 'never confirmed');
    await f.tick();
    assert.equal(f.calls[1]?.input.text, words);
    f.native.state = { ...f.native.state, status: 'idle' };
    await f.tick(tomorrow + lateWindow);
    assert.equal(f.calls.length, 2);
    assert.equal(f.entries()[0]?.state, 'proposal');
  });
}

for (const harness of ['codex','dsh'] as const) {
  test(`${harness} fork shows the dates of a delivered input without inheriting pending appointments`, async t => {
    const f = lab(t, harness);
    f.work.changeTimedMessage(f.id, f.command);
    const at = tomorrow - 30_000;
    await f.tick();
    const op = randomUUID(), childId = randomUUID();
    const run = harness === 'dsh' ? `dsh:${session}:turn:1` : 'original-turn';
    const childRun = harness === 'dsh' ? 'dsh:branch:turn:1' : run;
    f.store.enqueueOperation({ id: op, conversationId: f.id, type: 'message', payload: { text: words } }, f.store.timed.due()[0]!);
    f.store.settleOperation(op, { outcome: 'accepted', runId: run });
    f.store.setConversationState(f.id, { state: { ...idle, runId: run } });
    f.work.changeTimedMessage(f.id, { ...f.command, id: randomUUID(), dueAt: tomorrow + 60000 });
    const configuration = f.store.getConversation(f.id)!.configuration;
    f.store.createConversation({ id: childId, harnessId: harness, configuration, workspaceId: registered.id, cwd: registered.directory },
      { sourceId: f.id, runId: run });
    f.store.saveBinding(childId, { configuration, id: 'branch', cwd: registered.directory,
      details: { atSeq: 10, inheritedTurn: 1, inheritedRunId: childRun } });
    f.store.confirmFork(childId);
    f.native.state = { ...idle, runId: childRun };
    f.store.setConversationState(childId, { readiness: 'ready', state: f.native.state });
    f.history.push({ kind: 'user', status: 'completed', runId: childRun, id: 'dsh:branch:event:2', operationId: op, text: words });
    const snapshot = await f.work.open(childId);
    assert.equal(snapshot.history.items.length, 1);
    assert.deepEqual(snapshot.history.items[0]?.timed, { confirmedAt: at, sentAt: tomorrow });
    assert.deepEqual(snapshot.timedMessages, []);
    assert.equal(f.entries()[0]?.state, 'pending');
    assert.equal(f.calls.length, 0);
  });
}

test('a proposal read cannot authorize a later manual turn or survive the end of its caller', async t => {
  const f = lab(t);
  await f.work.start();
  await f.manual();
  const initial = f.native.state;
  const gate = deferred<NativeState>();
  f.peer.state = () => gate.promise;
  const pending = f.work.proposeTimedMessage(registered.id, 'codex', session, { text: words, dueAt: tomorrow, timeZone: 'UTC' });
  f.store.setConversationState(f.id, { state: { ...initial, status: 'idle' } });
  gate.resolve(initial);
  await assert.rejects(pending, { code: 'timed_proposal_unavailable' });
  assert.deepEqual(f.entries(), []);
});

test('only four live checks at a time, with fair retries for simultaneous appointments', async t => {
  const f = lab(t);
  await f.work.start();
  const states = deferred<NativeState>();
  const checked = new Set<string>();
  f.peer.state = async binding => { checked.add(binding.id); return states.promise; };
  const configuration = { modelId: 'test', permissionId: 'limited' };
  for (let i = 0; i < 9; ++i) {
    const id = randomUUID();
    f.store.createConversation({ id, harnessId: 'codex', configuration, cwd: registered.directory, workspaceId: registered.id });
    f.store.saveBinding(id, { configuration, id: randomUUID(), cwd: registered.directory, details: {} });
    f.store.setConversationState(id, { readiness: 'ready', state: idle });
    f.work.changeTimedMessage(id, { ...f.command, id: randomUUID() });
  }
  try {
    await f.tick();
    await f.tick(tomorrow + 1000);
    assert.equal(checked.size, 4);
  } finally { states.resolve({ ...idle, status: 'running', runId: 'busy' }); }
  await delay(0);
  await f.tick(tomorrow + 2000);
  await f.tick(tomorrow + 3000);
  assert.equal(checked.size, 9);
  assert.equal(f.calls.length, 0);
  await f.tick(tomorrow + lateWindow);
  assert.equal(f.store.timed.agenda().filter(item => item.state === 'missed').length, 9);
});

test('busy retries ease off, but an observed completion prompts a fresh check on the next tick', async t => {
  const f = lab(t);
  await f.work.start();
  f.work.changeTimedMessage(f.id, f.command);
  await f.manual();
  const before = f.native.reads;
  for (let sec = 0; sec < 20; sec++) await f.tick(tomorrow + sec * 1000);
  assert.ok(f.native.reads - before < 10);
  assert.equal(f.calls.length, 1);
  f.native.state = { ...f.native.state, status: 'idle' };
  await f.work.reconcile(f.id);
  await f.tick(tomorrow + 20_000);
  assert.equal(f.calls.length, 2);
});

test('reschedule, cancel and time expiry win while a fresh native state check is in flight', async t => {
  const f = lab(t);
  await f.work.start();
  const original = f.peer.state;
  for (const [n, effect] of ['edit','cancel','expire'].entries()) {
    const due = tomorrow + n * lateWindow;
    const update = { ...f.command, dueAt: due, id: randomUUID() };
    f.work.changeTimedMessage(f.id, update);
    const gate = deferred<NativeState>();
    let entered = false;
    f.peer.state = async () => { entered = true; return gate.promise; };
    await f.tick(due);
    assert.ok(entered);
    if (effect === 'cancel') f.work.changeTimedMessage(f.id, { id: update.id, version: 1, action: 'cancel' });
    else if (effect === 'edit') f.work.changeTimedMessage(f.id, { ...update, version: 1, dueAt: due + 10_000, text: 'revised' });
    else await f.tick(due + lateWindow);
    gate.resolve(idle);
    await delay(0);
    assert.equal(f.calls.length, 0);
    assert.equal(f.store.listOperations({ conversationId: f.id }).length, 0);
    if (effect === 'edit') {
      assert.equal(f.entries()[0]?.text, 'revised');
      f.work.changeTimedMessage(f.id, { id: update.id, version: 2, action: 'cancel' });
    }
    f.peer.state = original;
  }
  assert.equal(f.entries()[0]?.reason, 'expired');
  assert.equal(f.entries()[0]?.text, words);
});

test('dispatch owns the single operation irrevocably. A lost answer stays guarded across restart until proved', async t => {
  const f = lab(t);
  const gate = deferred<Receipt>();
  f.native.submitted = async () => gate.promise;
  await f.work.start();
  f.work.changeTimedMessage(f.id, f.command);
  await f.tick();
  assert.equal(f.entries()[0]?.state, 'sending');
  const operation = f.calls[0]!.input.id;
  for (const version of [1, 2]) assert.throws(() => f.work.changeTimedMessage(f.id, { action: 'cancel', id: f.command.id, version }), { code: 'timed_message_changed' });
  gate.resolve({ outcome: 'unknown', reason: 'lost' });
  await delay(0);
  assert.equal(f.entries()[0]?.state, 'unknown');
  await f.work.close();
  const next = f.fresh();
  await next.start();
  await f.tick(tomorrow + lateWindow);
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.timed.guarded(), true);
  f.peer.reconcile = async (_binding, id) => {
    assert.equal(id, operation);
    return { outcome: 'accepted', runId: 'proved' };
  };
  f.native.state = { ...idle, runId: 'proved' };
  await next.reconcile(f.id);
  assert.equal(f.store.getOperation(operation)?.status, 'accepted');
  assert.equal(f.store.timed.guarded(), false);
  assert.equal(f.calls.length, 1);
});

test('restart after atomic claim never requeues a dispatch. Unclaimed confirmations survive ordinary restart only', async t => {
  const f = lab(t);
  f.work.changeTimedMessage(f.id, f.command);
  await f.work.close();
  await f.tick();
  const due = f.store.timed.due()[0]!;
  const id = randomUUID();
  f.store.enqueueOperation({ id, conversationId: f.id, type: 'message', payload: { text: words } }, due);
  assert.equal(f.store.getOperation(id)?.status, 'dispatching');
  const next = f.fresh();
  await next.start();
  await f.tick();
  assert.equal(f.store.getOperation(id)?.status, 'unknown');
  assert.equal(f.calls.length, 0);
  assert.ok(f.store.timed.guarded());
});

for (const scenario of ['restart', 'expired', 'restore', 'archive', 'target', 'permission'] as const) {
  test(`${scenario} before the clock resumes, no new native conversation or silent catch-up`, async t => {
    const f = lab(t);
    f.work.changeTimedMessage(f.id, f.command);
    await f.work.close();
    if (scenario === 'restore') afterProductRestore(f.db);
    if (scenario === 'archive') {
      f.store.setArchived(f.id, true, () => true);
      f.store.setArchived(f.id, false, () => true);
    }
    if (scenario === 'target') f.db.prepare("UPDATE workbench_conversations SET binding_json=json_set(binding_json,'$.id',?) WHERE id=?").run('other', f.id);
    if (scenario === 'permission') f.db.prepare(`UPDATE workbench_conversations SET
      binding_json=json_set(binding_json,'$.configuration.permissionId',?),configuration_json=json_set(configuration_json,'$.permissionId',?) WHERE id=?`)
      .run('expanded','expanded',f.id);
    await f.tick(tomorrow + (scenario === 'expired' ? lateWindow : 15_000));
    const next = f.fresh();
    await next.start();
    await delay(0);
    if (scenario === 'restart') {
      assert.equal(f.calls[0]?.target, session);
      assert.equal(f.calls.length, 1);
    } else {
      assert.equal(f.calls.length, 0);
      assert.equal(f.entries()[0]?.state, 'missed');
      assert.equal(f.entries()[0]?.reason, ({ expired: 'expired', restore: 'restored', archive: 'archived', permission: 'target', target: 'target' })[scenario]);
    }
  });
}

for (const scenario of ['waiting','failed','interrupted','offline','queue','compact','reject'] as const) {
  test(`${scenario} at due time cannot start or retry the timed turn`, async t => {
    const f = lab(t);
    await f.work.start();
    f.work.changeTimedMessage(f.id, f.command);
    const compact = deferred<'completed'>();
    let compaction: Promise<unknown> | undefined;
    if (scenario === 'compact') {
      f.peer.compact = () => compact.promise;
      compaction = f.work.compact(f.id, randomUUID());
      await delay(0);
    }
    if (scenario === 'waiting' || scenario === 'failed' || scenario === 'interrupted') f.native.state = { ...idle, status: scenario };
    if (scenario === 'offline') f.peer.state = async () => { throw Error('offline'); };
    if (scenario === 'queue') {
      f.store.changeQueue(f.id, { action: 'add', entryId: randomUUID(), content: { text: 'manual first' } });
      f.store.pauseQueue(f.id, 'stopped');
    }
    if (scenario === 'reject') f.native.submitted = async () => ({ outcome: 'rejected', reason: 'not_ready' });
    await f.tick();
    if (scenario === 'compact' || scenario === 'offline' || scenario === 'queue') assert.equal(f.entries()[0]?.state, 'pending');
    await f.tick(tomorrow + lateWindow);
    compact.resolve('completed');
    await compaction;
    assert.equal(f.entries()[0]?.state, 'missed');
    assert.equal(f.entries()[0]?.reason, scenario === 'reject' ? 'rejected' : scenario === 'waiting' ? 'waiting'
      : scenario === 'failed' || scenario === 'interrupted' ? 'stopped' : 'expired');
    assert.equal(f.entries()[0]?.text, words);
    assert.equal(f.calls.length, scenario === 'reject' ? 1 : 0);
    assert.equal(f.store.timed.guarded(), false);
  });
}
