import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { timedCommand } from '../shared/timed-messages.ts';
import { bookmarkReceiptSchema, bookmarksSchema, bookmarkTextSchema, saveBookmarkSchema } from '../shared/bookmarks.ts';
import { compactResponseSchema, forkPointsSchema, forksSchema } from '../shared/workbench.ts';
import { attentionSchema, conversationManagementSchema, conversationSearchSchema, createConversationSchema, enqueueOperationSchema, forkConversationSchema, historyCursorSchema, historyPageSchema, identifierSchema, queueCommandSchema, storageSchema, workbenchConfigurationSchema,
  subagentHistorySchema, subagentIdSchema, subagentListSchema, subagentStopResponseSchema, answerRequestSchema, requestAnswerResponseSchema, requestIdSchema, conversationResponseSchema,
  workspaceAddSchema, workspaceBrowseSchema, workspaceDirectoryListSchema, workspaceIdSchema, workspaceManagementSchema } from '../shared/workbench.ts';
import type { Conversation as ConversationView, ConversationState, LiveEvent, WorkbenchOperation, WorkbenchSnapshot } from '../shared/workbench.ts';
import type { PrivateContext } from './app.ts';
import type { Workbench } from './workbench.ts';
import { conversationCursor, StoreError, type Conversation, type Operation, type WorkbenchChange } from './workbench-store.ts';
import { decodeImage, ResourceError } from './resources.ts';
import { SubagentStoreError, type SubagentStop } from './subagent-store.ts';
import { StorageBudgetError } from './storage.ts';
import { textLimit } from './workspace-documents.ts';
import { imageSchema, skillCatalogSchema } from '../shared/content.ts';
import { base64Length, imageUploadLimit } from '../shared/image-limits.ts';

const uuidParams = z.object({ id: z.uuid() }).strict();
const workspaceParams = z.object({ id: workspaceIdSchema }).strict();
const documentPath = z.string().min(1).max(1024);
const noQuery = z.object({}).strict();
const listQuery = z.object({ beforeId: z.string().min(1).max(512).optional() }).strict();
const historyQuery = z.object({ cursor: historyCursorSchema }).strict();
const cursorSchema = z.string().regex(/^(0|[1-9][0-9]{0,15})$/).transform(Number).refine(Number.isSafeInteger);
const eventsQuery = z.object({ cursor: cursorSchema.optional() }).strict();
const optionsSchema = z.object({
  heartbeatMs: z.number().int().min(20).max(30_000).default(15_000),
  slowClientMs: z.number().int().min(100).max(30_000).default(5000),
  maxConnections: z.number().int().min(1).max(32).default(16),
  maxConnectionsPerSession: z.number().int().min(1).max(8).default(8),
}).strict();
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_BUFFER_BYTES = 128 * 1024;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new StoreError('invalid_request', 400);
  return parsed.data;
}
function conversationView(value: Conversation, unread: boolean, plan: ConversationView['plan']): ConversationView {
  return { id: value.id, title: value.title, harnessId: value.harnessId, workspaceId: value.workspaceId, archived: value.archived,
    ...(value.fork ? { fork: value.fork } : {}),
    configuration: value.configuration, readiness: value.readiness, state: value.state, error: value.error, createdAt: value.createdAt,
    ...(value.abandonedFirstOperationId ? { abandonedFirstOperationId: value.abandonedFirstOperationId } : {}),
    ...(value.subagents ? { subagents: value.subagents } : {}), ...(plan ? { plan } : {}), ...(value.automationId ? { automationId: value.automationId } : {}), unread };
}
function stopView(value: SubagentStop) {
  return subagentStopResponseSchema.parse({ stop: { id: value.id, status: value.status, reason: value.reason, updatedAt: value.updatedAt } });
}
const subagentParams = z.object({ id: z.uuid(), agent: subagentIdSchema }).strict();
function operationView(value: Operation): WorkbenchOperation {
  const common = { id: value.id, conversationId: value.conversationId, status: value.status, runId: value.runId,
    reason: value.reason, createdAt: value.createdAt, updatedAt: value.updatedAt };
  return { ...common, type: value.type, ...(value.type === 'message' && value.queuedInput ? { delivery: value.queuedInput.delivery } : {}) };
}
function size(value: unknown): number { return Buffer.byteLength(JSON.stringify(value)); }
function newestWithin<T>(values: T[], budget: number, newestFirst = false): T[] {
  const kept: T[] = [];
  for (const value of newestFirst ? values : values.toReversed()) {
    budget -= size(value) + 1; if (budget < 0) break; kept.push(value);
  }
  return newestFirst ? kept : kept.reverse();
}
function snapshotView(value: ReturnType<Workbench['snapshot']>, unread: boolean, plan: ConversationView['plan']): WorkbenchSnapshot {
  const { history } = value;
  const conversation = conversationView(value.conversation, unread, plan);
  const operations = newestWithin(value.operations.map(operationView), 1024 * 1024, true);
  const { queue, turnFiles } = value;
  // Oldest open requests first: the agent waits on them. The list is bounded so it cannot crowd out the transcript.
  const requests = value.requests.length ? newestWithin(value.requests, 2 * 1024 * 1024, true) : undefined;
  // A native latest page is whole: if it cannot fit, the older cursor still addresses everything before it.
  const items = newestWithin(history.items, 7 * 1024 * 1024);
  const liveItems = newestWithin(history.liveItems, MAX_RESPONSE_BYTES - size({ conversation, operations, items, queue, turnFiles, requests, timedMessages: value.timedMessages }) - 4096);
  const trimmed = items.length < history.items.length;
  return { conversation, history: {
    items: trimmed ? [] : items, liveItems, liveItemsLimited: history.liveItemsLimited || liveItems.length < history.liveItems.length,
    olderCursor: history.olderCursor, loaded: history.loaded && !trimmed,
    ...(trimmed ? { error: 'native_history_page_limit' } : history.error ? { error: history.error } : {}),
  }, operations, queue, timedMessages: value.timedMessages, ...(turnFiles.length ? { turnFiles } : {}), ...(value.conversation.usage ? { usage: value.conversation.usage } : {}), ...(requests ? { requests } : {}), ...(value.planReady ? { planReady: value.planReady } : {}), revision: value.revision, live: value.live };
}
/** The conversation's state without its history (ADR 0020): what a `state` change can have altered. */
function stateView(value: ReturnType<Workbench['snapshot']>, unread: boolean, plan: ConversationView['plan']): ConversationState {
  const conversation = conversationView(value.conversation, unread, plan);
  const operations = newestWithin(value.operations.map(operationView), 1024 * 1024, true);
  const requests = value.requests.length ? newestWithin(value.requests, 2 * 1024 * 1024, true) : undefined;
  return { conversation, operations, timedMessages: value.timedMessages, queue: value.queue, ...(value.conversation.usage ? { usage: value.conversation.usage } : {}), ...(requests ? { requests } : {}),
    ...(value.planReady ? { planReady: value.planReady } : {}), revision: value.revision };
}
function json(reply: FastifyReply, value: unknown): FastifyReply {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) throw new StoreError('response_too_large', 413);
  return reply.type('application/json; charset=utf-8').send(body);
}

type Connection = {
  response: ServerResponse; sessionId: string; token: string; context: PrivateContext; cursor: number;
  closed: boolean; blocked: boolean; timeout?: NodeJS.Timeout; scheduled?: NodeJS.Immediate; drain: () => void;
  /** Last list-visible summary sent per conversation; bounded, and a forgotten entry only costs one extra list refresh. */
  summaries?: Map<string, string>;
};

/** One authenticated event stream per page. Durable cursors replace an in-memory replay queue. */
export function createWorkbenchHttp(workbench: Workbench, input: Partial<z.input<typeof optionsSchema>> = {}) {
  const options = optionsSchema.parse(input);
  const connections = new Set<Connection>();
  let closed = false;

  function disconnect(connection: Connection, destroy = true): void {
    if (connection.closed) return;
    connection.closed = true; connections.delete(connection);
    if (connection.timeout) clearTimeout(connection.timeout);
    if (connection.scheduled) clearImmediate(connection.scheduled);
    connection.response.off('drain', connection.drain);
    connection.token = '';
    if (destroy) connection.response.destroy();
  }
  function authorized(connection: Connection): boolean {
    if (connection.closed) return false;
    try {
      if (connection.context.auth.authenticate(connection.token)?.id === connection.sessionId) return true;
    } catch { /* fail closed, including database shutdown */ }
    disconnect(connection); return false;
  }
  function write(connection: Connection, frame: string): boolean {
    if (connection.closed || connection.blocked) return false;
    if (Buffer.byteLength(frame) > MAX_FRAME_BYTES || connection.response.writableLength > MAX_BUFFER_BYTES) { disconnect(connection); return false; }
    try {
      if (!connection.response.write(frame)) {
        connection.blocked = true;
        connection.timeout = setTimeout(() => disconnect(connection), options.slowClientMs).unref();
      }
      if (connection.response.writableLength > MAX_BUFFER_BYTES) disconnect(connection);
      return !connection.closed;
    } catch { disconnect(connection); return false; }
  }
  function event(connection: Connection, name: string, value: unknown, cursor?: number): boolean {
    return write(connection, `${cursor === undefined ? '' : `id: ${cursor}\n`}event: ${name}\ndata: ${JSON.stringify(value)}\n\n`);
  }
  function schedule(connection: Connection): void {
    if (closed || connection.closed || connection.blocked || connection.scheduled) return;
    connection.scheduled = setImmediate(() => { connection.scheduled = undefined; pump(connection); });
  }
  /** What conversation lists show; usage, run identities and live content are deliberately left out. */
  function listSummary(id: string): string | undefined {
    const value = workbench.store.getConversation(id);
    if (!value) return undefined;
    const subagents = value.subagents && { running: value.subagents.running, unverified: value.subagents.unverified, total: value.subagents.total, resultsPending: value.subagents.resultsPending };
    return JSON.stringify([value.title, value.workspaceId, value.archived, value.readiness, value.state.status, value.error, workbench.unread([value]).has(id), subagents, value.automationId]);
  }
  function summaryChanged(connection: Connection, id: string): boolean {
    const summary = listSummary(id);
    const summaries = connection.summaries ??= new Map();
    if (summary !== undefined && summaries.get(id) === summary) return false;
    summaries.delete(id);
    if (summary !== undefined) summaries.set(id, summary);
    if (summaries.size > 2048) summaries.delete(summaries.keys().next().value!);
    return true;
  }
  function pump(connection: Connection): void {
    if (closed || connection.blocked || !authorized(connection)) return;
    try {
      const batch = workbench.store.changes(connection.cursor, 64);
      if (batch.reset) {
        if (event(connection, 'reset', { type: 'reset', revision: batch.latest }, batch.latest)) connection.cursor = batch.latest;
        return;
      }
      for (const change of batch.events) {
        const value: { type: 'change'; revision: number; conversationId: string; deleted?: boolean; summary?: true; scope?: 'state' } = {
          type: 'change', revision: change.sequence, conversationId: change.conversationId,
        };
        if (workbench.store.deletions.get(change.conversationId)?.status === 'completed') value.deleted = true;
        // Live item deltas never alter list summaries; other changes are compared with what this page last saw.
        if (value.deleted || (!change.itemId && summaryChanged(connection, change.conversationId))) value.summary = true;
        // Live bodies never ride durable changes; they travel on the live stream (ADR 0019).
        if (change.scope === 'state' && !value.deleted) value.scope = 'state';
        if (!event(connection, 'change', value, change.sequence)) return;
        connection.cursor = change.sequence;
        if (connection.blocked) return;
      }
      if (connection.cursor < batch.latest) schedule(connection);
    } catch { disconnect(connection); }
  }
  const heartbeat = setInterval(() => {
    for (const connection of connections) {
      if (authorized(connection) && !connection.blocked) { event(connection, 'heartbeat', { live: workbench.liveCursor().sequence }); schedule(connection); }
    }
  }, options.heartbeatMs).unref();
  /**
   * Live frames are written once to every open stream and never queued (ADR 0019). A blocked stream simply misses them;
   * the next frame or heartbeat shows the gap and the page re-reads its snapshot.
   */
  function broadcast(frames: LiveEvent[]): void {
    if (closed || !frames.length || !connections.size) return;
    const encoded = frames.map(frame => {
      const data = JSON.stringify(frame);
      if (Buffer.byteLength(data) <= MAX_FRAME_BYTES - 256 || !('item' in frame)) return `event: live\ndata: ${data}\n\n`;
      const omitted: LiveEvent = { type: 'live', sequence: frame.sequence, conversationId: frame.conversationId, itemId: frame.item.id, omitted: true };
      return `event: live\ndata: ${JSON.stringify(omitted)}\n\n`;
    });
    for (const connection of [...connections]) {
      if (connection.blocked || !authorized(connection)) continue;
      for (const frame of encoded) if (!write(connection, frame)) break;
    }
  }
  const unsubscribe = workbench.onLive(broadcast);
  function close(): void { if (closed) return; closed = true; clearInterval(heartbeat); unsubscribe(); for (const connection of [...connections]) disconnect(connection); }
  function logout(sessionId: string): void { for (const connection of [...connections]) if (connection.sessionId === sessionId) disconnect(connection); }
  function changed(_change: WorkbenchChange): void { for (const connection of connections) schedule(connection); }

  /** Unread is shared server state, so every conversation view carries it. */
  function views(values: Conversation[]): ConversationView[] {
    const unread = workbench.unread(values);
    return values.map(value => conversationView(value, unread.has(value.id), workbench.planOf(value)));
  }
  const view = (value: Conversation) => views([value])[0]!;
  const snapshot = (value: ReturnType<Workbench['snapshot']>) => snapshotView(value, workbench.unread([value.conversation]).has(value.conversation.id), workbench.planOf(value.conversation));

  async function routes(app: FastifyInstance, context: PrivateContext): Promise<void> {
    // This plugin is installed inside buildApp's authenticated/CSRF-protected scope.
    await app.register(async privateApp => {
      privateApp.addHook('preClose', async () => close());
      privateApp.setErrorHandler((error, _request, reply) => {
        if ((error instanceof StoreError || error instanceof SubagentStoreError) && /^[a-z][a-z0-9_]{0,99}$/.test(error.code)) return reply.code(error.statusCode).send({ error: error.code });
        if (error instanceof ResourceError) return reply.code(error.statusCode).send({ error: error.message });
        if (error instanceof StorageBudgetError) return reply.code(error.statusCode).send({ error: error.code });
        const code = typeof error === 'object' && error !== null && 'statusCode' in error ? error.statusCode : undefined;
        const status = typeof code === 'number' && code >= 400 && code < 500 ? code : 500;
        if (status === 500) privateApp.log.error({ event: 'workbench_request_failed' });
        return reply.code(status).send({ error: status === 500 ? 'workbench_unavailable' : 'invalid_request' });
      });
      privateApp.get('/configuration', async (request, reply) => {
        parse(noQuery, request.query);
        const result = workbenchConfigurationSchema.parse({ harnesses: await workbench.catalogs(), ...workbench.workspaceView() });
        return json(reply, result);
      });
      privateApp.post('/workspace-directories', { bodyLimit: 8192 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { rootId, path } = parse(workspaceBrowseSchema, request.body);
        return json(reply, workspaceDirectoryListSchema.parse(workbench.browseWorkspaceRoot(rootId, path)));
      });
      privateApp.post('/workspaces', { bodyLimit: 8192 }, async (request, reply) => {
        parse(noQuery, request.query);
        const id = workbench.addWorkspace(parse(workspaceAddSchema, request.body));
        privateApp.log.info({ event: 'workspace_registration_changed', action: 'add' });
        return json(reply, { id });
      });
      privateApp.post('/workspaces/:id/manage', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(workspaceParams, request.params);
        const input = parse(workspaceManagementSchema, request.body);
        await workbench.manageWorkspace(id, input);
        privateApp.log.info({ event: 'workspace_registration_changed', action: input.action });
        return json(reply, { id });
      });
      privateApp.get('/conversations', async (request, reply) => {
        const query = parse(listQuery, request.query);
        const values = workbench.store.listConversations({ ...query, limit: 101 });
        const conversations = views(values.slice(0, 100));
        return json(reply, { conversations, olderBeforeId: values.length > 100 ? conversationCursor(values[99]!, query) : null, revision: workbench.store.version() });
      });
      // Titles stay in the body, outside request URL logs.
      privateApp.get('/conversation-defaults', async (request, reply) => {
        const { workspaceId } = parse(z.object({ workspaceId: workspaceIdSchema.optional() }).strict(), request.query);
        const conversation = workbench.conversationDefaults(workspaceId);
        return json(reply, { conversation: conversation ? view(conversation) : null });
      });
      privateApp.get('/draft-skills', async (request, reply) => {
        const query = parse(z.object({ workspaceId: workspaceIdSchema, harnessId: z.enum(['codex', 'dsh']) }).strict(), request.query);
        const result = await workbench.draftSkills(query.workspaceId, query.harnessId);
        return json(reply, { ...result, ...skillCatalogSchema.parse({ skills: result.skills }) });
      });
      privateApp.post('/draft-preparation', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const input = parse(z.object({ workspaceId: workspaceIdSchema, harnessId: z.literal('dsh'), preparationId: z.uuid().optional() }).strict(), request.body);
        const result = await workbench.prepareDraft(input.workspaceId, input.harnessId, input.preparationId);
        return json(reply, { preparationId: result.preparationId, ...skillCatalogSchema.parse({ skills: result.skills }) });
      });
      privateApp.get('/draft-files', async (request, reply) => {
        const query = parse(z.object({ workspaceId: workspaceIdSchema, harnessId: z.enum(['codex', 'dsh']),
          directory: z.string().max(1024).default('') }).strict(), request.query);
        return json(reply, { files: await workbench.draftFiles(query.workspaceId, query.harnessId, query.directory) });
      });
      privateApp.post('/conversation-search', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { unregistered, ...query } = parse(conversationSearchSchema, request.body);
        const limit = query.workspaceId || unregistered ? 6 : 30;
        const workspaces = unregistered ? workbench.workspaceView() : undefined;
        const scope = { ...query,
          ...(workspaces ? { excludeWorkspaces: [...workspaces.workspaces, ...(workspaces.removedWorkspaces ?? [])].map(workspace => workspace.id) } : {}),
        };
        const values = workbench.store.listConversations({ ...scope, limit: limit + 1 });
        const conversations = views(values.slice(0, limit));
        return json(reply, { conversations, olderBeforeId: values.length > limit ? conversationCursor(values[limit - 1]!, scope) : null, revision: workbench.store.version() });
      });
      // Running, waiting, failed, unknown, then unread conversations; the count spans all unread ones.
      privateApp.get('/attention', async (request, reply) => {
        parse(noQuery, request.query);
        const result = workbench.attention();
        return json(reply, attentionSchema.parse({ unread: result.unread,
          conversations: result.conversations.map(({ conversation, unread }) => conversationView(conversation, unread, workbench.planOf(conversation))) }));
      });
      privateApp.post('/conversations/:id/reading', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        const input = parse(z.object({ readerId: z.uuid(), active: z.boolean() }).strict(), request.body);
        if (input.active) await workbench.reading(id, input.readerId);
        else workbench.releaseReading(id, input.readerId);
        return json(reply, { ok: true });
      });
      // Native sub-agents: read-only views and per-agent stop. Never spawns or messages a sub-agent (ADR 0013).
      privateApp.get('/conversations/:id/subagents', async (request, reply) => {
        parse(noQuery, request.query); const { id } = parse(uuidParams, request.params);
        return json(reply, subagentListSchema.parse(await workbench.subagents(id)));
      });
      privateApp.get('/conversations/:id/subagents/:agent/history', async (request, reply) => {
        const { id, agent } = parse(subagentParams, request.params);
        const { cursor } = parse(z.object({ cursor: z.string().min(1).max(4096).optional() }).strict(), request.query);
        return json(reply, subagentHistorySchema.parse(await workbench.subagentHistory(id, agent, cursor)));
      });
      privateApp.post('/conversations/:id/subagents/:agent/reading', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query); const { id, agent } = parse(subagentParams, request.params);
        const input = parse(z.object({ readerId: z.uuid(), active: z.boolean() }).strict(), request.body);
        await workbench.readingSubagent(id, agent, input.readerId, input.active);
        return json(reply, { ok: true });
      });
      privateApp.post('/conversations/:id/subagents/:agent/stop', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query); const { id, agent } = parse(subagentParams, request.params);
        const input = parse(z.object({ id: z.uuid() }).strict(), request.body);
        const stop = workbench.stopSubagent(id, agent, input.id);
        privateApp.log.info({ event: 'subagent_stop_requested' });
        return json(reply.code(202), stopView(stop));
      });
      privateApp.post('/conversations/:id/subagent-stops/:stop/reconcile', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id, stop } = parse(z.object({ id: z.uuid(), stop: z.uuid() }).strict(), request.params);
        parse(noQuery, request.body ?? {});
        return json(reply, stopView(await workbench.reconcileSubagentStop(id, stop)));
      });
      // ADR 0016: one answer per native request; content is never logged.
      privateApp.post('/conversations/:id/requests/:request/answer', { bodyLimit: 256 * 1024 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id, request: requestId } = parse(z.object({ id: z.uuid(), request: requestIdSchema }).strict(), request.params);
        const input = parse(answerRequestSchema, request.body);
        const answer = workbench.answerRequest(id, requestId, input.id, input.answer);
        privateApp.log.info({ event: 'request_answer_submitted', kind: input.answer.kind });
        return json(reply.code(202), requestAnswerResponseSchema.parse({ answer }));
      });
      privateApp.post('/conversations/:id/request-answers/:answer/reconcile', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id, answer } = parse(z.object({ id: z.uuid(), answer: z.uuid() }).strict(), request.params);
        parse(noQuery, request.body ?? {});
        return json(reply, requestAnswerResponseSchema.parse({ answer: await workbench.reconcileAnswer(id, answer) }));
      });
      privateApp.get('/bookmarks', async (request, reply) => {
        const { beforeId } = parse(z.object({ beforeId: z.uuid().optional() }).strict(), request.query);
        return json(reply, bookmarksSchema.parse(workbench.store.bookmarks.list(beforeId)));
      });
      privateApp.post('/conversations/:id/bookmarks', { bodyLimit: 128 * 1024 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        const saved = await workbench.saveBookmark(id, parse(saveBookmarkSchema, request.body));
        return json(reply, bookmarkReceiptSchema.parse({ id: saved }));
      });
      privateApp.get('/bookmarks/:id', async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        return json(reply, bookmarkTextSchema.parse({ text: await workbench.bookmarkText(id) }));
      });
      privateApp.post('/bookmarks/:id/remove', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query); parse(noQuery, request.body);
        const { id } = parse(uuidParams, request.params);
        workbench.store.bookmarks.remove(id);
        return json(reply, bookmarkReceiptSchema.parse({ id }));
      });
      privateApp.get('/conversations/:id/compact/:operationId', async (request, reply) => {
        parse(noQuery, request.query);
        const { id, operationId } = parse(z.object({ id: z.uuid(), operationId: z.uuid() }).strict(), request.params);
        const result = workbench.store.compactionResult(id, operationId);
        if (!result) throw new StoreError('operation_not_found', 404);
        return json(reply, compactResponseSchema.parse({ result }));
      });
      privateApp.post('/conversations/:id/compact', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        const { id: operationId } = parse(uuidParams, request.body);
        return json(reply, compactResponseSchema.parse({ result: await workbench.compact(id, operationId) }));
      });
      // ADR 0016: Plan mode is not fixed configuration; it changes only between turns.
      privateApp.post('/conversations/:id/plan', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query); const { id } = parse(uuidParams, request.params);
        const input = parse(z.object({ active: z.boolean() }).strict(), request.body);
        const conversation = await workbench.setPlan(id, input.active);
        return json(reply, conversationResponseSchema.parse({ conversation: conversationView(conversation, workbench.unread([conversation]).has(conversation.id), workbench.planOf(conversation)) }));
      });
      privateApp.get('/conversations/:id/forks', async (request, reply) => {
        const { id } = parse(uuidParams, request.params);
        const { beforeId } = parse(z.object({beforeId:z.uuid().optional()}).strict(),request.query);
        const page = workbench.directForks(id,beforeId);
        return json(reply,forksSchema.parse({...page,conversations:page.conversations.map(value => view(value))}));
      });
      privateApp.post('/conversations/:id/fork-points', {bodyLimit: 65536},async (request, reply) => {
        parse(noQuery,request.query); const {id} = parse(uuidParams,request.params);
        const { runIds } = parse(z.object({runIds:z.array(identifierSchema).max(200)}).strict(),request.body);
        return json(reply,forkPointsSchema.parse(await workbench.forkPoints(id,runIds)));
      });
      privateApp.post('/conversations/:id/verify-fork', {bodyLimit: 4096},async (request, reply) => {
        parse(noQuery,request.query); parse(noQuery,request.body);
        const {id} = parse(uuidParams,request.params);
        return json(reply,conversationResponseSchema.parse({conversation:view(await workbench.verifyFork(id))}));
      });
      privateApp.post('/conversations/:id/fork', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        const input = parse(forkConversationSchema, request.body);
        const conversation = await workbench.fork(id, input.runId, input.id, input);
        return json(reply, conversationResponseSchema.parse({ conversation: view(conversation) }));
      });
      privateApp.post('/conversations/:id/delete', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        parse(z.object({ confirm: z.literal(true) }).strict(), request.body);
        await workbench.deleteConversation(id);
        privateApp.log.info({ event: 'conversation_deleted' });
        return json(reply, { status: 'completed' });
      });
      privateApp.post('/conversations/:id/manage', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        const body = parse(conversationManagementSchema, request.body);
        const conversation = body.action === 'rename' ? workbench.renameConversation(id, body.title) :
          await workbench.setArchived(id, body.archived);
        return json(reply, { conversation: view(conversation) });
      });
      privateApp.post('/conversations', async (request, reply) => {
        parse(noQuery, request.query);
        const conversation = await workbench.create(parse(createConversationSchema, request.body));
        return json(reply.code(202), { conversation: view(conversation) });
      });
      privateApp.post('/conversations/:id/abandon-first-send', { bodyLimit: 4096 }, async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        const { operationId } = parse(z.object({ operationId: z.uuid() }).strict(), request.body);
        workbench.abandonFirstSend(id, operationId);
        return json(reply, { status: 'abandoned' });
      });
      privateApp.get('/conversations/:id', async (request, reply) => {
        parse(noQuery, request.query); const { id } = parse(uuidParams, request.params);
        return json(reply, snapshot(await workbench.open(id)));
      });
      privateApp.get('/conversations/:id/state', async (request, reply) => {
        parse(noQuery, request.query); const { id } = parse(uuidParams, request.params);
        const value = await workbench.open(id);
        return json(reply, stateView(value, workbench.unread([value.conversation]).has(value.conversation.id), workbench.planOf(value.conversation)));
      });
      privateApp.get('/conversations/:id/skills', async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        return json(reply, skillCatalogSchema.parse({ skills: await workbench.skills(id) }));
      });
      privateApp.get('/workspaces/:id/files', async (request, reply) => {
        const { id } = parse(workspaceParams, request.params);
        const { directory } = parse(z.object({ directory: z.string().max(1024).default('') }).strict(), request.query);
        return json(reply, { files: await workbench.listWorkspaceFiles(id, directory) });
      });
      privateApp.get('/workspaces/:id/file', async (request, reply) => {
        const { id } = parse(workspaceParams, request.params);
        const { path } = parse(z.object({ path: documentPath }).strict(), request.query);
        const file = await workbench.openWorkspaceFile(id, path);
        // The reader parses these bytes locally. Never navigate to an active workspace document.
        if (file.bytes) return reply.type('application/octet-stream').header('Content-Disposition', 'attachment').send(file.bytes);
        return json(reply, file);
      });
      privateApp.get('/workspaces/:id/edit-status', async (request, reply) => {
        const { id } = parse(workspaceParams, request.params);
        parse(noQuery, request.query);
        return json(reply, workbench.workspaceEditStatus(id));
      });
      privateApp.post('/workspaces/:id/maintenance', async (request, reply) => {
        const { id } = parse(workspaceParams, request.params);
        parse(noQuery, request.query);
        const { action } = parse(z.object({ action: z.enum(['pause', 'resume']) }).strict(), request.body);
        return json(reply, await workbench.changeWorkspaceMaintenance(id, action));
      });
      privateApp.post('/workspaces/:id/file', { bodyLimit: 6 * textLimit + 8192 }, async (request, reply) => {
        const { id } = parse(workspaceParams, request.params);
        parse(noQuery, request.query);
        const { path, version, text } = parse(z.object({ path: documentPath,
          version: z.string().regex(/^[a-f0-9]{64}$/), text: z.string().max(textLimit) }).strict(), request.body);
        return json(reply, await workbench.saveWorkspaceFile(id, path, version, text));
      });
      privateApp.get('/conversations/:id/files', async (request, reply) => {
        const { id } = parse(uuidParams, request.params);
        const { directory } = parse(z.object({ directory: z.string().max(1024).default('') }).strict(), request.query);
        return json(reply, { files: await workbench.files(id, directory) });
      });
      privateApp.get('/conversations/:id/workspace-image', async (request, reply) => {
        const { id } = parse(uuidParams, request.params);
        const { item, source } = parse(z.object({ item: identifierSchema, source: z.string().min(1).max(2048) }).strict(), request.query);
        const image = await workbench.workspaceImage(id, item, source);
        return reply.type(image.mediaType).header('Content-Disposition', 'inline').send(image.data);
      });
      privateApp.post('/conversations/:id/resources', { bodyLimit: base64Length(imageUploadLimit) + 4096 }, async (request, reply) => {
        const { id } = parse(uuidParams, request.params);
        if (!workbench.store.getConversation(id)) throw new StoreError('conversation_not_found', 404);
        const body = parse(z.object({ name: z.string().min(1).max(120), data: z.string().max(base64Length(imageUploadLimit)) }).strict(), request.body);
        const data = decodeImage(body.data, imageUploadLimit);
        return json(reply, imageSchema.parse({ ...workbench.store.resources.put(id, body.name, data), byteSize: data.length }));
      });
      const resourceParams = z.object({ id: z.uuid(), resource: z.uuid() }).strict();
      privateApp.get('/conversations/:id/resources/:resource', async (request, reply) => {
        const { id, resource } = parse(resourceParams, request.params); parse(noQuery, request.query);
        const image = workbench.store.resources.get(id, resource);
        return reply.type(image.mediaType).header('Content-Disposition', 'inline').send(image.data);
      });
      privateApp.delete('/conversations/:id/resources/:resource', async (request, reply) => {
        const { id, resource } = parse(resourceParams, request.params); parse(noQuery, request.query);
        workbench.store.resources.remove(id, resource); return reply.code(204).send();
      });
      privateApp.get('/conversations/:id/history', async (request, reply) => {
        const { id } = parse(uuidParams, request.params); const { cursor } = parse(historyQuery, request.query);
        return json(reply, historyPageSchema.parse(await workbench.history(id, cursor)));
      });
      privateApp.get('/storage', async (request, reply) => {
        parse(noQuery, request.query);
        return json(reply, storageSchema.parse(workbench.store.storage.usage()));
      });
      // Only regenerable native image copies are removed; uploads, snapshots and history stay intact.
      privateApp.post('/storage/clear-cache', { bodyLimit: 1024 }, async (request, reply) => {
        parse(noQuery, request.query); parse(noQuery, request.body ?? {});
        workbench.store.storage.clearCache();
        privateApp.log.info({ event: 'storage_cache_cleared' });
        return json(reply, storageSchema.parse(workbench.store.storage.usage()));
      });
      privateApp.get('/timed-messages', async (request, reply) => {
        parse(noQuery, request.query);
        return json(reply, { messages: workbench.store.timed.agenda() });
      });
      privateApp.post('/conversations/:id/timed-messages', async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        workbench.changeTimedMessage(id, parse(timedCommand, request.body));
        return json(reply, { ok: true });
      });
      privateApp.post('/conversations/:id/operations', async (request, reply) => {
        parse(noQuery, request.query); const { id } = parse(uuidParams, request.params);
        const operation = await workbench.enqueue({ ...parse(enqueueOperationSchema, request.body), conversationId: id });
        return json(reply.code(202), { operation: operationView(operation) });
      });
      privateApp.post('/conversations/:id/queue', async (request, reply) => {
        parse(noQuery, request.query);
        const { id } = parse(uuidParams, request.params);
        return json(reply, await workbench.changeQueue(id, parse(queueCommandSchema, request.body)));
      });
      privateApp.get('/operations/:id', async (request, reply) => {
        parse(noQuery, request.query); const { id } = parse(uuidParams, request.params);
        const operation = workbench.store.getOperation(id); if (!operation) throw new StoreError('operation_not_found', 404);
        return json(reply, { operation: operationView(operation) });
      });
      privateApp.post('/conversations/:id/reconcile', async (request, reply) => {
        parse(noQuery, request.query); const { id } = parse(uuidParams, request.params); parse(noQuery, request.body ?? {});
        await workbench.reconcile(id);
        return json(reply, snapshot(workbench.snapshot(id)));
      });
      privateApp.get('/events', (request: FastifyRequest, reply: FastifyReply) => {
        const query = parse(eventsQuery, request.query);
        const previous = request.headers['last-event-id'];
        const cursor = previous === undefined ? query.cursor ?? workbench.store.version() : parse(cursorSchema, previous);
        const token = context.token(request); const session = context.auth.authenticate(token);
        if (!session) return reply.code(401).send({ error: 'unauthenticated' });
        if (closed) return reply.code(503).send({ error: 'workbench_closing' });
        if (connections.size >= options.maxConnections || [...connections].filter(item => item.sessionId === session.id).length >= options.maxConnectionsPerSession)
          return reply.code(429).header('Retry-After', '5').send({ error: 'event_connection_limit' });
        reply.header('Content-Type', 'text/event-stream; charset=utf-8');
        reply.header('Cache-Control', 'no-store, no-transform'); reply.header('X-Accel-Buffering', 'no');
        reply.header('Connection', 'keep-alive');
        reply.hijack();
        // writeHead must preserve buildApp's CSP, HSTS and other security headers.
        const headers = Object.fromEntries(Object.entries(reply.getHeaders()).filter(([, value]) => value !== undefined)
          .map(([name, value]) => [name, Array.isArray(value) ? value : String(value)]));
        reply.raw.writeHead(200, headers); reply.raw.setTimeout(0);
        const connection: Connection = { response: reply.raw, sessionId: session.id, token, context, cursor, closed: false, blocked: false, drain: () => {
          if (connection.timeout) clearTimeout(connection.timeout); connection.timeout = undefined; connection.blocked = false; schedule(connection);
        } };
        connections.add(connection);
        reply.raw.on('drain', connection.drain);
        reply.raw.once('close', () => disconnect(connection, false));
        reply.raw.once('error', () => disconnect(connection));
        event(connection, 'ready', { type: 'ready', revision: cursor, live: workbench.liveCursor() }); schedule(connection);
      });
    }, { prefix: '/workbench' });
  }
  return { routes, changed, logout, close };
}
