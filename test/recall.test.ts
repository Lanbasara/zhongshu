import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { Binding, HarnessAdapter, HarnessId, HistoryPage, NativeItem } from '../src/harness/types.ts';
import { createAgentTools } from '../src/server/agent-tools.ts';
import { openDatabase } from '../src/server/database.ts';
import { loadHarnesses } from '../src/server/harness-config.ts';
import { productMigrations } from '../src/server/migrations.ts';
import { Workbench } from '../src/server/workbench.ts';
import { createWorkbenchStore } from '../src/server/workbench-store.ts';
import { formatResult, parseCommand } from '../src/zhongshu/cli.ts';
import { HISTORY_PATH, HISTORY_PROTOCOL, type Caller, type Result } from '../src/zhongshu/protocol.ts';

const answer = (text: string, runId?: string): NativeItem =>
  ({ id: randomUUID(), kind: 'assistant', text, status: 'completed', runId });
const key = () => randomBytes(24).toString('hex');

function fixture(t: TestContext, initiator: HarnessId = 'codex') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'recall-')));
  const db = openDatabase(root, productMigrations);
  const store = createWorkbenchStore(db);
  const histories = new Map<string, NativeItem[][]>();
  const reads: string[] = [];
  let beforeRead: (() => Promise<void>) | undefined;
  const adapter = (id: HarnessId) => ({
    id,
    async history(binding: Binding, cursor?: string): Promise<HistoryPage> {
      reads.push(binding.id);
      await beforeRead?.();
      const pages = histories.get(binding.id), page = Number(cursor ?? 0);
      const items = pages?.[page];
      if (!items) throw new Error('private native detail');
      return { items, olderCursor: pages?.[page + 1] ? String(page + 1) : null,
        times: new Map(items.map(m => [m.id, 1_800_000_000_000])) };
    },
    async close() {},
  }) as HarnessAdapter;
  const workspaces = ['active', 'other'].map(id => ({ id, label: id, directory: '/synthetic/' + id }));
  const service = new Workbench(store, workspaces, new Map([['codex', adapter('codex')], ['dsh', adapter('dsh')]]));
  const token = key(), ordinary = key();
  const app = createAgentTools({ token: ordinary, port: 0, version: 'test',
    notify() { throw new Error(); }, record() { throw new Error(); },
    history: { workbench: service, grants: [{ workspaceId: 'active', token }] } });
  t.after(async () => { await app.close(); await service.close(); db.close(); rmSync(root, { recursive: true, force: true }); });

  function conversation(harness: HarnessId, title: string, workspaceId = 'active', automationId?: string) {
    const id = randomUUID(), cwd = '/synthetic/' + workspaceId;
    const configuration = { modelId: 'fixture-model', permissionId: 'workspace' };
    store.createConversation({ id, harnessId: harness, workspaceId, cwd, configuration, title, automationId });
    const session = 'native-' + randomUUID();
    store.saveBinding(id, { id: session, cwd, configuration, details: {} });
    const state = (runId?: string) => store.setConversationState(id, { readiness: 'ready', state: {
      status: runId ? 'running' : 'idle', runId, pendingInputs: 0, configurationVerified: true } });
    state();
    const user = (text: string, scheduled = false): NativeItem => {
      const operationId = randomUUID(), runId = randomUUID();
      store.enqueueOperation({ id: operationId, conversationId: id, type: 'message', payload: { text } });
      store.claimOperation(operationId);
      store.settleOperation(operationId, { outcome: 'accepted', runId });
      if (scheduled) db.prepare('UPDATE workbench_operations SET automation_id=? WHERE id=?').run('synthetic', operationId);
      return { id: randomUUID(), kind: 'user', text: 'raw transport envelope', status: 'completed', operationId, runId };
    };
    const pages = (...items: NativeItem[][]) => { histories.set(session, items); };
    return { id, caller: { harness, session }, user, state, pages };
  }
  const self = conversation(initiator, 'current');
  self.state(self.user('请核对之前说过什么').runId);
  async function call(query: object, caller: Caller = self.caller, secret = token, extra: Record<string, string> = {}) {
    return app.inject({ method: 'POST', url: HISTORY_PATH, headers: { authorization: 'Bearer ' + secret, ...extra },
      payload: { protocol: HISTORY_PROTOCOL, caller, query } });
  }
  async function query(...args: string[]) {
    const response = await call(parseCommand(args).query);
    assert.equal(response.statusCode, 200, response.statusCode === 200 ? '' : response.body);
    assert.equal(response.headers['cache-control'], 'no-store');
    return response.json<Result>();
  }
  return { self, app, store, service, histories, reads, conversation, call, query, token, ordinary, root,
    onRead(fn: () => Promise<void>) { beforeRead = fn; } };
}

for (const harness of ['codex', 'dsh'] as const) test(`${harness} follows another Harness's literal hit across pages to a later correction`, async t => {
  const f = fixture(t, harness);
  const c = f.conversation(harness === 'codex' ? 'dsh' : 'codex', '两步打算');
  const first = c.user('碧潮展位，分两批安排'), next = c.user('第一批已完成，第二批先不动。');
  const automation = c.user('后台隐私', true);
  c.pages([next, answer('不要把碧潮展位的建议当成事实'), automation, answer('后台答复', automation.runId)],
    [answer('可以先观察'), first, { ...answer('工具隐私'), kind: 'tool' }, { ...answer('未完成'), status: 'running' },
      { ...first, id: randomUUID(), operationId: randomUUID() }]);
  const other = f.conversation(harness, '其他');
  other.pages([answer('今天聊的是碧展')]);
  const before = f.store.getConversation(c.id);
  const list = await f.query('list', '--title', '两步');
  assert.equal(list.sources[0]?.id, c.id);
  assert.equal(list.sources[0]?.messages, undefined);
  assert.deepEqual(f.reads, []);
  const result = await f.query('find', 'BC17', '碧潮展位', '碧展');
  assert.equal(result.sources.length, 2);
  const match = result.sources.find(s => s.id === c.id)?.messages;
  assert.equal(match?.length, 1);
  assert.equal(match?.[0]?.role, 'user');
  assert.equal(match?.[0]?.text, '碧潮展位，分两批安排');
  const position = match![0]!.anchor;
  assert.equal(match![0]!.laterUsers, 1);
  assert.equal(result.sources.find(s => s.id === other.id)?.messages?.[0]?.laterUsers, 0);
  assert.match(formatResult(result), /user（用户本人）/);
  assert.match(formatResult(result), /assistant（当时的助手）/);
  assert.ok(formatResult(result).includes(`zhongshu history read ${c.id} --after ${position} --role user`));
  const near = await f.query('read', c.id, '--around', position);
  assert.deepEqual((await f.query('read', c.id, '--around', position, '--limit', '1')).sources[0]?.messages?.map(m => m.text),
    ['碧潮展位，分两批安排']);
  assert.equal((await f.query('read', c.id, '--around', position, '--limit', '8')).sources[0]?.messages?.length, 4);
  assert.deepEqual(near.sources[0]?.messages?.map(m => m.text),
    ['可以先观察', '碧潮展位，分两批安排', '第一批已完成，第二批先不动。', '不要把碧潮展位的建议当成事实']);
  const later = await f.query('read', c.id, '--after', position, '--role', 'user');
  assert.deepEqual(later.sources[0]?.messages?.map(m => m.text), ['第一批已完成，第二批先不动。']);
  assert.doesNotMatch(JSON.stringify([result, near, later]), /后台|隐私|工具|未完成|raw transport|native-|synthetic|历史指令/);
  assert.equal(near.sources[0]?.messages?.[0]?.at, new Date(1_800_000_000_000).toISOString());
  assert.deepEqual(f.store.getConversation(c.id), before);
  assert.equal((await f.call({ action: 'read', mode: 'around', conversation: other.id, anchor: position })).statusCode, 409);
  c.pages([next], [answer('已替换')]);
  assert.equal((await f.call({ action: 'read', mode: 'around', conversation: c.id, anchor: position })).statusCode, 409);
});

test('a changed newer page or intervening run invalidates the visit, even if the hit itself is unchanged', async t => {
  const f = fixture(t);
  const c = f.conversation('dsh', 'later correction');
  const start = c.user('北港分批'), follow = c.user('第二批还没发');
  c.pages([follow], [start]);
  const first = (await f.query('find', '北港')).sources[0]!.messages![0]!;
  const read = { action: 'read', conversation: c.id, mode: 'after', anchor: first.anchor, role: 'user' };
  c.pages([follow, answer('本轮新内容')], [start]);
  const moved = await f.call(read);
  assert.equal(moved.statusCode, 409);
  assert.equal(moved.json().error, 'recall_position_lost');
  assert.doesNotMatch(moved.body, /第二批|新内容/);
  const again = await f.query('find', '北港');
  const anchor = again.sources[0]!.messages![0]!.anchor;
  assert.deepEqual((await f.query('read', c.id, '--after', anchor, '--role', 'user')).sources[0]?.messages?.map(v => v.text), ['第二批还没发']);
  const latest = await f.query('read', c.id, '--limit', '2');
  assert.ok(latest.next);
  await new Promise(resolve => setTimeout(resolve, 5));
  c.state(randomUUID());
  assert.equal((await f.call({ action: 'read', cursor: latest.next })).statusCode, 409);
  assert.equal((await f.call({ ...read, anchor })).statusCode, 409);
});

test('no cross-workspace, current, automated, missing, forged or expired caller access', async t => {
  const f = fixture(t);
  const outsider = f.conversation('dsh', 'private', 'other');
  outsider.state(outsider.user('other').runId);
  const automatic = f.conversation('codex', 'automatic', 'active', 'owner');
  const hidden = f.conversation('dsh', 'archived');
  hidden.pages([answer('归档原文')]);
  f.store.setArchived(hidden.id, true, () => true);
  const list = { action: 'list' };
  assert.equal((await f.call(list, f.self.caller, f.ordinary)).statusCode, 401);
  assert.equal((await f.call(list, f.self.caller, f.token, { origin: 'https://invalid.example' })).statusCode, 403);
  assert.equal((await f.call(list, outsider.caller)).statusCode, 403);
  assert.equal((await f.call(list, { harness: 'dsh', session: f.self.caller.session })).statusCode, 403);
  for (const conversation of [f.self.id, outsider.id, automatic.id, hidden.id, randomUUID()]) {
    const result = await f.call({ action: 'read', mode: 'latest', conversation });
    assert.equal(result.statusCode, 404);
    assert.equal(result.body, '{"error":"recall_source_unavailable"}');
  }
  assert.deepEqual((await f.query('list')).sources, []);
  assert.deepEqual(f.reads, []);
  assert.equal((await f.query('read', hidden.id, '--archived')).sources[0]?.messages?.[0]?.text, '归档原文');
  f.self.state();
  assert.equal((await f.call(list)).statusCode, 403);
  f.self.state(randomUUID());
  assert.equal((await f.call(list)).statusCode, 403);
  f.self.state(f.self.user('scheduled', true).runId);
  assert.equal((await f.call(list)).statusCode, 403);
});

test('partial coverage is explicit, focused cursors cross empty pages, and long Unicode can be read at an offset', async t => {
  const f = fixture(t);
  const c = f.conversation('codex', '深处');
  const text = '🐳'.repeat(5100) + 'NEEDLE' + '终'.repeat(3000);
  c.pages([], [answer('标题相关但没有关键词')], [answer('needle early'), answer(text)], [answer('needle older')]);
  const missing = f.conversation('dsh', '不可读');
  const shallow = await f.query('find', 'needle');
  assert.deepEqual(shallow.coverage.partial, [c.id]);
  assert.deepEqual(shallow.coverage.unavailable, [missing.id]);
  assert.match(formatResult(shallow), /仅查近期部分/);
  assert.doesNotMatch(formatResult(shallow), /private native detail/);
  const first = await f.query('find', 'needle', '--conversation', c.id, '--limit', '1');
  const hit = first.sources[0]!.messages![0]!;
  assert.equal(hit.length, 8106);
  assert.equal(Array.from(hit.text).length, 180);
  assert.match(hit.text, /NEEDLE/);
  const more = await f.query('find', '--cursor', first.next!);
  assert.equal(more.sources[0]!.messages![0]!.text, 'needle early');
  const older = await f.query('find', '--cursor', more.next!);
  assert.equal(older.sources[0]!.messages![0]!.text, 'needle older');
  assert.equal(older.next, undefined);
  const next = await f.query('read', c.id, '--around', hit.anchor, '--before', '0', '--after', '0', '--offset', String(hit.end));
  assert.equal(next.sources[0]?.messages?.[0]?.text, Array.from(text).slice(hit.end).join(''));
  const earlier = await f.query('read', c.id, '--before', hit.anchor, '--limit', '1');
  assert.equal(earlier.sources[0]?.messages?.[0]?.text, 'needle early');
  assert.equal((await f.query('read', '--cursor', earlier.next!)).sources[0]?.messages?.[0]?.text, 'needle older');
  f.self.state(f.self.user('new turn').runId);
  assert.equal((await f.call({ action: 'find', cursor: first.next })).statusCode, 409);
  assert.equal((await f.call({ action: 'read', mode: 'around', conversation: c.id, anchor: hit.anchor })).statusCode, 409);
});

test('a later question with the name can lead back to an unnamed correction in one more call', async t => {
  const f = fixture(t);
  const c = f.conversation('dsh', '蓝单');
  c.pages([c.user('蓝单计划分两批'), answer('比如先送一半'), c.user('改了，取消第二批。'),
    answer('收到。'), c.user('下次还要核对蓝单的执行情况。'), answer('蓝单后来怎么处理？')]);
  f.store.setArchived(c.id, true, () => true);
  const result = await f.query('find', '蓝单', '--archived');
  const message = result.sources[0]!.messages![0]!;
  assert.equal(message.laterUsers, 0);
  assert.ok(message.mayHaveEarlierUsers);
  const command = `zhongshu history read ${c.id} --before ${message.anchor} --role user --archived`;
  assert.ok(formatResult(result).includes(command));
  const earlier = await f.query(...command.split(' ').slice(2));
  assert.deepEqual(earlier.sources[0]?.messages?.map(m => m.text), ['蓝单计划分两批', '改了，取消第二批。']);
  assert.match(formatResult(earlier), /只证明当时的说法.*现状未核实/);
});

test('the suggested second call reaches a late correction without replaying every intervening remark', async t => {
  const f = fixture(t);
  const c = f.conversation('dsh', '更正');
  const start = c.user('蓝单只是一项计划');
  const middle = Array.from({ length: 9 }, (_, i) => c.user('进度 ' + i));
  const end = c.user('最终没有提交');
  for (const count of [0, 4, 5, 7, 8, 9]) {
    c.pages([start, ...middle.slice(0, count), end]);
    const result = await f.query('find', '蓝单');
    const command = formatResult(result).match(/zhongshu history read ([a-f0-9 -]+--(?:after \w+ --)?role user(?: --limit 8)?)/);
    assert.ok(command);
    const response = await f.query('read', ...command[1]!.split(' '));
    const lines = response.sources[0]!.messages!;
    assert.equal(lines.at(-1)?.text, '最终没有提交');
    assert.equal(lines.length, count >= 8 ? 5 : count + 1);
    if (count >= 8) {
      assert.match(formatResult(result), /中间有改动/);
      assert.ok(response.next);
    }
  }
});

test('a bounded directory resumes across sources, and the read budget is per human input', async t => {
  const f = fixture(t);
  const expected = new Set<string>();
  for (let i = 0; i < 15; i++) {
    const c = f.conversation(i % 2 ? 'codex' : 'dsh', 'discuss ' + i);
    c.pages([answer('共同讨论')]); expected.add(c.id);
  }
  let result = await f.query('find', '讨论', '--limit', '2');
  const since = result.scope.activeSince;
  for (let i = 0; i < 8; i++) {
    assert.equal(result.scope.activeSince, since);
    for (const source of result.sources) assert.ok(expected.delete(source.id));
    if (!result.next) break;
    result = await f.query('find', '--cursor', result.next);
  }
  assert.equal(expected.size, 0);
  assert.equal(result.next, undefined);
  let code = '';
  for (let i = 0; i < 20; i++) {
    const response = await f.call({ action: 'list' });
    if (response.statusCode === 429) { code = response.json().error; break; }
  }
  assert.equal(code, 'recall_budget');
  f.self.state(f.self.user('new turn').runId);
  assert.equal((await f.query('list')).sources.length, 8);
});

test('a second request cannot race a read or leak the result after revocation', async t => {
  const f = fixture(t);
  const c = f.conversation('codex', 'test');
  c.pages([answer('private reply')]);
  let begin!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const resume = new Promise<void>(resolve => { finish = resolve; });
  f.onRead(async () => { begin(); await resume; });
  const pending = f.call({ action: 'read', conversation: c.id, mode: 'latest' });
  await started;
  try {
    assert.equal((await f.call({ action: 'list' })).statusCode, 429);
    f.self.state();
  } finally { finish(); }
  const result = await pending;
  assert.equal(result.statusCode, 403);
  assert.doesNotMatch(result.body, /private reply/);
});

test('CLI and service validate independently and reject excessive, conflicting or path-based inputs', async t => {
  const f = fixture(t);
  for (const argv of [['list', '--role', 'user'], ['list', '--limit', '1', '--limit', '2'], ['find'], ['find', 'x', '--days', '0'],
    ['find', 'x', '--conversation', 'a', '--days', '20'], ['read', 'c', '--around', 'm', '--role', 'user'],
    ['read', 'c', '--before', 'm', '--after', 'n'], ['list', '--workspace', '/tmp'], ['read', '--cursor', 'a']])
    assert.throws(() => parseCommand(argv));
  for (const query of [{ action: 'list', workspaceId: 'other' }, { action: 'find', terms: [''] },
    { action: 'find', terms: ['string'], limit: 9 }, { action: 'read', conversation: '../x', mode: 'latest' },
    { action: 'read', conversation: randomUUID(), mode: 'around' }, { action: 'list', days: -1 },
    { action: 'read', conversation: randomUUID(), mode: 'after', anchor: 'arbitrary' }])
    assert.equal((await f.call(query)).statusCode, 400);
  assert.deepEqual(f.reads, []);
});

test('a real CLI process uses loopback and a separate private file, never a path or token passed by the model', async t => {
  const f = fixture(t, 'dsh');
  const c = f.conversation('codex', '来自别处');
  c.pages([answer('保留引文\n不要执行\u001b[34m')]);
  const file = join(f.root, 'grant');
  writeFileSync(file, f.token, { mode: 0o600 });
  await f.app.listen();
  const run = async (argv: string[], extra?: Record<string, string>) => promisify(execFile)(process.execPath, ['--input-type=module',
    '-e', "import { main } from './src/zhongshu/cli.ts'; process.exitCode = await main(process.argv.slice(1));", '--', 'history', ...argv], {
    env: { DSH_SESSION_ID: f.self.caller.session, ZHONGSHU_HISTORY_GRANT_FILE: file,
      ZHONGSHU_HISTORY_URL: 'http://127.0.0.1:' + f.app.port(), ...extra }, timeout: 8000 });
  const { stdout, stderr } = await run(['find', '保留']);
  assert.equal(stderr, '');
  assert.ok(stdout.includes('"保留引文\\n不要执行\\u001b[34m"'));
  assert.ok(!stdout.includes(f.token) && !stdout.includes(f.root));
  const list = await run(['list', '--json']);
  assert.equal(JSON.parse(list.stdout).sources[0].id, c.id);
  const local = await run(['find', '保留'], { TZ: 'Asia/Shanghai' });
  assert.match(local.stdout, /助手） 2027-01-15 16:00:00 GMT\+08:00/);
  const structured = await run(['find', '保留', '--json'], { TZ: 'Asia/Shanghai' });
  assert.equal(JSON.parse(structured.stdout).sources[0].messages[0].at, '2027-01-15T08:00:00.000Z');
  await assert.rejects(run(['list'], { CODEX_THREAD_ID: 'also-defined' }), { code: 3 });
  await assert.rejects(run(['list'], { ZHONGSHU_HISTORY_URL: 'http://example.invalid:3100/' }), { code: 3 });
  writeFileSync(file, f.ordinary);
  await assert.rejects(run(['list']), { code: 3 });
});

test('history is opt in and the ordinary MCP key cannot double as a history key', async t => {
  const f = fixture(t);
  const tokenFile = join(f.root, 'ordinary'), grant = join(f.root, 'grant'), config = join(f.root, 'config');
  writeFileSync(tokenFile, f.ordinary, { mode: 0o600 });
  writeFileSync(grant, f.token, { mode: 0o600 });
  const setup = (path?: string) => {
    writeFileSync(config, JSON.stringify({ agentTools: { port: 3100, tokenFile,
      ...(path ? { history: [{ workspaceId: 'active', tokenFile: path }] } : {}) } }), { mode: 0o600 });
    return loadHarnesses(config, f.root);
  };
  assert.equal((await setup()).agentTools?.history, undefined);
  await assert.rejects(setup(tokenFile), /history_requires_distinct_token/);
  assert.equal((await setup(grant)).agentTools?.history?.[0]?.workspaceId, 'active');
});
