import { z } from 'zod';
import { HarnessError } from '../types.ts';
import type { Binding, Configuration, NativeItem, NativeState } from '../types.ts';
import { editPath } from '../edit-paths.ts';
import { revisionSchema, subagentIdSchema, usageSchema } from '../../shared/workbench.ts';

export const identifier = z.string().min(1).max(240);
export const modelSchema = z.object({ provider: identifier, model: identifier, reasoningEffort: identifier.optional() });
export type Model = z.infer<typeof modelSchema>;
export const eventSchema = z.object({ type: z.string().max(120), seq: z.number().int().nonnegative(), time: z.number(), data: z.record(z.string(), z.unknown()) });
export type Event = z.infer<typeof eventSchema>;
export const recordSchema = z.object({ type: z.literal('event'), event: eventSchema });
export const outlineSchema = z.array(z.object({ turn: z.number().int().positive(), seq: z.number().int().nonnegative() })).max(50_000)
  .refine(entries => entries.every((entry, index) => index === 0 || (entry.turn > entries[index - 1]!.turn && entry.seq > entries[index - 1]!.seq)));
export type TurnOutline = z.infer<typeof outlineSchema>;
export const projectionsSchema = z.object({ asOfSeq: z.number().int().nonnegative(), values: z.object({
  permissions: z.object({ currentValue: identifier }).optional(),
  modelSelection: z.object({ next: modelSchema.nullable(), lastUsed: modelSchema.nullable() }).optional(),
  turnOutline: outlineSchema.optional(),
  inbox: z.object({ 'next-turn': z.array(z.unknown()).max(1000), 'next-step': z.array(z.unknown()).max(1000) }).optional(),
  userQuestions: z.object({ active: z.array(z.unknown()).max(1000) }).optional(),
  // Plan mode (dsh-plan-mode): `pending` while a requested change has not taken effect.
  plan: z.object({ active: z.boolean(), pending: z.boolean() }).passthrough().optional(),
  // The Agent preset the session runs with (ADR 0017); locked once the first turn starts.
  agentPreset: z.string().max(200).nullable().optional(),
  tokenUsage: z.unknown().optional(), contextPressure: z.unknown().optional(),
  // Sub-agent projections: the parent's direct-child catalog and team; timing lives on each child.
  subagentCatalog: z.array(z.unknown()).max(2000).optional(), agentTeam: z.unknown().optional(), subagentTiming: z.unknown().optional(),
}) });
export const snapshotSchema = z.object({ type: z.literal('snapshot'), header: z.object({
  id: identifier, cwd: z.string().max(4096).optional(), isSeeded: z.boolean().optional(),
  parentSession: identifier.optional(), origin: z.literal('subagent').optional(),
}), cursor: z.number().int().nonnegative(), records: z.array(recordSchema).max(20000), hasMore: z.boolean(), projections: projectionsSchema, assistantStream: z.object({ revision: z.number().int(), activeAttempt: z.object({ attemptId: identifier, turn: z.number().int(), step: z.number().int(), nextIndex: z.number().int().nonnegative(), stream: z.array(z.unknown()).max(20000) }).optional() }).optional() });
export type Snapshot = z.infer<typeof snapshotSchema>;
const usageTotals = z.object({ uncachedInputTokens: revisionSchema, outputTokens: revisionSchema, cacheReadTokens: revisionSchema, cacheWriteTokens: revisionSchema });
const contextPressure = z.object({ projectedTokens: revisionSchema.optional(), pressureTokens: revisionSchema.optional(), contextWindow: revisionSchema.min(1).optional() });
export function usageFrom(snapshot: Snapshot) {
  if (snapshot.projections.asOfSeq !== snapshot.cursor) return;
  const values = snapshot.projections.values;
  const totals = usageTotals.safeParse(values.tokenUsage).data;
  const pressure = contextPressure.safeParse(values.contextPressure).data;
  const total = totals && totals.uncachedInputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
  const used = pressure?.projectedTokens ?? pressure?.pressureTokens;
  return usageSchema.safeParse({
    ...(total ? { total } : {}),
    ...(pressure?.contextWindow && used !== undefined ? { context: { used, capacity: pressure.contextWindow, estimated: true } } : {}),
  }).data;
}
export const pageSchema = z.object({ records: z.array(recordSchema).max(20000), hasMore: z.boolean() });
// rc.4 approval-policy changes inject this non-waking context into next-step.
// It is consumed with the next user prompt, so it must not block that prompt.
// Other shapes and every next-turn entry remain blocking; never delete inbox data.
const passiveApprovalContext = z.object({
  id: identifier, role: z.literal('user'),
  source: z.object({ kind: z.literal('user-approval') }).strict(),
  content: z.array(z.object({ type: z.literal('text'), text: z.string().max(1024 * 1024) }).strict()).min(1).max(32),
}).strict();
// A Plan mode switch in a session that has run leaves the same kind of non-waking notice in next-step
// ("The user switched this session to plan mode."); it is consumed with the next prompt as well.
const passivePlanNotice = z.object({
  id: identifier, role: z.literal('user'),
  source: z.object({ kind: z.literal('plan-mode'), form: z.literal('notice'), summary: z.string().max(4096).optional() }).strict(),
  content: z.array(z.object({ type: z.literal('text'), text: z.string().max(1024 * 1024) }).strict()).min(1).max(32),
}).strict();
// A child's relayed message or settle notice spliced into next-step while the parent was busy. DSH hands it to
// the parent's next step; after a user stop nothing wakes the parent, so it waits for the next prompt too.
// It is the children's output, not queued user work, so it must not lock the conversation.
const passiveChildNotice = z.object({
  id: identifier, role: z.literal('user'),
  source: z.object({ kind: z.enum(['agent-message', 'subagent-settled']), form: z.enum(['relay', 'notice']), summary: z.string().max(4096).optional(), senderSessionId: subagentIdSchema }).strict(),
  content: z.array(z.object({ type: z.literal('text'), text: z.string().max(1024 * 1024) }).strict()).min(1).max(32),
}).strict();
// DSH 0.2.2 injects a change to a task involving this session into its next step, with the same producer kind as
// a delivery but its own framing; it starts no turn and "needs no action" (dsh-schedule README, change notices).
const passiveScheduleChange = z.object({
  id: identifier, role: z.literal('user'), source: z.object({ kind: z.literal('schedule') }).strict(),
  content: z.array(z.object({ type: z.literal('text'), text: z.string().max(1024 * 1024) }).strict()).min(1).max(32),
}).strict().refine(entry => scheduleChange(entry.content) !== undefined);
const passiveContext = (input: unknown) => passiveApprovalContext.safeParse(input).success || passivePlanNotice.safeParse(input).success
  || passiveChildNotice.safeParse(input).success || passiveScheduleChange.safeParse(input).success;
const changeWords: Record<string, string> = { created: '新建', updated: '修改', deleted: '删除' };
/** The change and title a schedule change notice names; undefined for anything else, including a delivery. */
export function scheduleChange(content: unknown): { change: string; title: string } | undefined {
  const text = textContent(content);
  if (!text.startsWith('[SCHEDULE CHANGE]\n')) return;
  const lines = text.split('\n');
  const change = lines.find(line => line.startsWith('change: '))?.slice('change: '.length).trim() ?? '';
  let title = '';
  try { const value: unknown = JSON.parse(lines.find(line => line.startsWith('schedule_title_json: '))?.slice('schedule_title_json: '.length) ?? '""'); if (typeof value === 'string') title = value.slice(0, 200); } catch { title = ''; }
  return changeWords[change] ? { change: changeWords[change]!, title } : undefined;
}
export function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
export function modelId(model: Model): string { return Buffer.from(JSON.stringify(modelSchema.parse(model))).toString('base64url'); }
export function decodeModel(id: string): Model {
  try { if (!/^[A-Za-z0-9_-]{1,2048}$/.test(id)) throw new Error(); return modelSchema.parse(JSON.parse(Buffer.from(id, 'base64url').toString('utf8'))); }
  catch { throw new HarnessError('DSH_MODEL_INVALID'); }
}
/** Legacy IDs retain their embedded effort; conflicting new fields are never accepted. */
export function selectedModel(configuration: Configuration): Model {
  const selected = decodeModel(configuration.modelId);
  if (configuration.reasoningEffort !== undefined) {
    const effort = identifier.parse(configuration.reasoningEffort);
    if (selected.reasoningEffort !== undefined && selected.reasoningEffort !== effort) throw new HarnessError('DSH_MODEL_CONFLICT');
    selected.reasoningEffort = effort;
  }
  return selected;
}
export function sameModel(left: Model | null | undefined, right: Model): boolean { return left?.provider === right.provider && left?.model === right.model && left?.reasoningEffort === right.reasoningEffort; }
export const runId = (session: string, turn: number) => `dsh:${session}:turn:${turn}`;
export const assistantId = (session: string, turn: number, step: number) => `dsh:${session}:assistant:${turn}:${step}`;
const terminalReasons = new Set(['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked']);
/** Locate only an exact run in this session's authoritative outline at this cut. */
export function targetTurnRange(session: string, snapshot: Snapshot, targetRunId?: string): { turn: number; start: number; before: number } | undefined {
  if (!targetRunId || targetRunId.length > 300 || snapshot.header.id !== session || snapshot.projections.asOfSeq !== snapshot.cursor) return;
  const prefix = `dsh:${session}:turn:`;
  if (!targetRunId.startsWith(prefix)) return;
  const turn = Number(targetRunId.slice(prefix.length));
  if (!Number.isSafeInteger(turn) || turn <= 0 || runId(session, turn) !== targetRunId) return;
  const outline = snapshot.projections.values.turnOutline;
  const index = outline?.findIndex(entry => entry.turn === turn) ?? -1;
  if (!outline || index < 0) return;
  const start = outline[index]!.seq; const before = outline[index + 1]?.seq ?? snapshot.cursor + 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(before) || start > snapshot.cursor || before > snapshot.cursor + 1) return;
  return { turn, start, before };
}
/** A later turn alone is insufficient: require the target's own durable closer. */
export function terminalRunFrom(session: string, snapshot: Snapshot, targetRunId?: string, records = snapshot.records): string | undefined {
  return terminalStatusFrom(session, snapshot, targetRunId, records) ? targetRunId : undefined;
}
export function terminalPoint(session: string, snapshot: Snapshot, targetRunId?: string, records = snapshot.records):
  { end: Event; turn: number; status: NonNullable<NativeState['terminalStatus']> } | undefined {
  const range = targetTurnRange(session, snapshot, targetRunId);
  if (!range) return;
  const ends = records.filter(({ event }) => event.type === 'turn/end' && event.data.turn === range.turn
    && event.seq > range.start && event.seq < range.before && event.seq <= snapshot.cursor);
  if (ends.length !== 1) return;
  const end = ends[0]!.event;
  const kind = object(end.data.reason).kind;
  if (typeof kind !== 'string' || !terminalReasons.has(kind)) return;
  return { end, turn: range.turn, status: kind === 'completed' ? 'completed'
    : kind === 'aborted' || kind === 'interrupted' ? 'interrupted' : 'failed' };
}
export function terminalStatusFrom(session: string, snapshot: Snapshot, targetRunId?: string, records = snapshot.records): NativeState['terminalStatus'] {
  return terminalPoint(session, snapshot, targetRunId, records)?.status;
}
export function turnAt(outline: TurnOutline, seq: number): number | undefined {
  let low = 0; let high = outline.length - 1; let turn: number | undefined;
  while (low <= high) { const middle = Math.floor((low + high) / 2); const entry = outline[middle]!;
    if (entry.seq <= seq) { turn = entry.turn; low = middle + 1; } else high = middle - 1;
  }
  return turn;
}
/** turnBoundary is a host-internal projection, absent from the Web Host wire contract. */
export function boundaryFrom(snapshot: Snapshot): { openTurnStartSeq: number | null; lastTurn: number } | undefined {
  if (snapshot.projections.asOfSeq !== snapshot.cursor) return;
  const values = snapshot.projections.values; const outline = values.turnOutline;
  if (!outline) return;
  const latest = outline.at(-1);
  if (!latest) {
    const execution = values.modelSelection?.lastUsed != null || snapshot.assistantStream?.activeAttempt !== undefined
      || snapshot.records.some(({ event }) => /^(turn|step|assistant|tool)\//.test(event.type));
    return execution ? undefined : { openTurnStartSeq: null, lastTurn: 0 };
  }
  if (latest.seq > snapshot.cursor) return;
  if (snapshot.records.some(({ event }) => event.type === 'turn/end' && event.data.turn === latest.turn && event.seq > latest.seq))
    return { openTurnStartSeq: null, lastTurn: latest.turn };
  const events = snapshot.records.map(record => record.event).filter(event => event.seq >= latest.seq).sort((a, b) => a.seq - b.seq);
  // Absence of turn/end is evidence only when the entire latest turn through the cut is present.
  if (events[0]?.seq === latest.seq && events[0].type === 'turn/start' && events[0].data.turn === latest.turn
    && events.at(-1)?.seq === snapshot.cursor && events.every((event, index) => index === 0 || event.seq === events[index - 1]!.seq + 1))
    return { openTurnStartSeq: latest.seq, lastTurn: latest.turn };
}
/**
 * Senders of child messages and settle notices spliced into a parent's inbox. A busy parent receives these
 * immediately but records them as transcript messages only when its current step ends.
 */
export function inboxSenders(data: Record<string, unknown>): string[] {
  const inserted = Array.isArray(data.inserted) ? data.inserted.slice(0, 32) : [];
  return [...new Set(inserted.flatMap(entry => {
    const source = object(object(entry).source); const sender = source.senderSessionId;
    return (source.kind === 'subagent-settled' || source.kind === 'agent-message') && typeof sender === 'string' && subagentIdSchema.safeParse(sender).success ? [sender] : [];
  }))];
}
/** Text parts kept separate, bounded like {@link textContent}. */
export function textBlocks(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const blocks: string[] = []; let size = 0;
  for (const value of content) {
    const block = object(value);
    if (block.type !== 'text' || typeof block.text !== 'string' || !block.text) continue;
    size += block.text.length; if (size > 1024 * 1024) throw new HarnessError('DSH_ITEM_TOO_LARGE');
    blocks.push(block.text);
  }
  return blocks;
}
export function textContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const value of content) { const block = object(value); if (block.type === 'text' && typeof block.text === 'string') text += block.text; if (text.length > 1024 * 1024) throw new HarnessError('DSH_ITEM_TOO_LARGE'); }
  return text;
}
export function stateFrom(binding: Binding, snapshot: Snapshot): NativeState {
  const state = executionState(binding, snapshot);
  const plan = snapshot.projections.values.plan;
  return plan ? { ...state, plan: { active: plan.active, pending: plan.pending } } : state;
}
function executionState(binding: Binding, snapshot: Snapshot): NativeState {
  if (snapshot.header.id !== binding.id || snapshot.header.cwd !== binding.cwd) throw new HarnessError('DSH_BINDING_MISMATCH');
  const values = snapshot.projections.values; const selected = selectedModel(binding.configuration);
  // Until the first new turn, lastUsed describes the inherited turn, not the active model.
  const inherited = snapshot.header.isSeeded && binding.details.inheritedTurn !== undefined
    && values.turnOutline?.at(-1)?.turn === binding.details.inheritedTurn;
  const preset = binding.configuration.agentPreset ?? binding.details.inheritedPreset;
  const configurationVerified = sameModel(values.modelSelection?.next, selected) && (inherited || !values.modelSelection?.lastUsed || sameModel(values.modelSelection.lastUsed, selected)) && values.permissions?.currentValue === binding.configuration.permissionId
    && (preset === undefined || values.agentPreset === preset)
    && (binding.details.inheritedTurn === undefined || !!snapshot.header.isSeeded && !snapshot.header.origin && !snapshot.header.parentSession);
  const pendingInputs = (values.inbox?.['next-turn'].length ?? 0)
    + (values.inbox?.['next-step'].filter(input => !passiveContext(input)).length ?? 0);
  const boundary = boundaryFrom(snapshot);
  const latestRun = boundary && boundary.lastTurn > 0 ? runId(binding.id, boundary.lastTurn) : undefined;
  if (!configurationVerified) return { status: boundary?.openTurnStartSeq != null ? 'running' : 'unknown', runId: latestRun, pendingInputs, configurationVerified: false, reason: '原生模型、权限或 Agent 预设与对话配置不一致，已停止派发；正在执行的工作仍可停止。' };
  if (!boundary || !values.inbox) return { status: 'unknown', pendingInputs, configurationVerified, reason: '原生状态不完整，需要重新核对。' };
  const running = boundary.openTurnStartSeq !== null;
  const approvals = new Set<string>(); const questions = new Set<string>();
  let lastEnd: string | undefined;
  for (const { event } of snapshot.records) {
    const data = event.data;
    if (event.type === 'approval/asked' && typeof data.id === 'string') approvals.add(data.id);
    if (event.type === 'approval/decided' && typeof data.id === 'string') approvals.delete(data.id);
    if (event.type === 'tool/call' && data.name === 'ask_user_question' && typeof data.callId === 'string') questions.add(data.callId);
    if (event.type === 'tool/result') { const id = object(data.message).toolCallId; if (typeof id === 'string') questions.delete(id); }
    if (event.type === 'turn/end' && data.turn === boundary.lastTurn) lastEnd = String(object(data.reason).kind);
  }
  if (values.userQuestions?.active.length || (running && (approvals.size || questions.size))) return { status: 'waiting', runId: latestRun, pendingInputs, configurationVerified, reason: 'DSH 正在等你回答或批准。' };
  if (running) return { status: 'running', runId: latestRun, pendingInputs, configurationVerified };
  if (latestRun && !terminalPoint(binding.id, snapshot, latestRun))
    return { status: 'unknown', runId: latestRun, pendingInputs, configurationVerified, reason: '无法核实 DSH 最近一轮的结束状态。' };
  if (inherited) return { status: 'idle', runId: latestRun, pendingInputs, configurationVerified };
  if (lastEnd === 'interrupted' || lastEnd === 'aborted') return { status: 'interrupted', runId: latestRun, pendingInputs, configurationVerified, reason: lastEnd === 'aborted' ? '本轮已停止；原生排队输入可能仍保留。' : 'DSH 进程中断了本轮；工具副作用需要单独核对。' };
  if (lastEnd && lastEnd !== 'completed') return { status: 'failed', runId: latestRun, pendingInputs, configurationVerified, reason: '原生本轮未正常完成。' };
  return { status: 'idle', runId: latestRun, pendingInputs, configurationVerified };
}

export function itemFrom(session: string, event: Event, live = false, inferredTurn?: number): NativeItem | undefined {
  const data = event.data; const turn = typeof data.turn === 'number' ? data.turn : inferredTurn;
  const base = { id: `dsh:${session}:event:${event.seq}`, status: 'completed' as const, runId: turn === undefined ? undefined : runId(session, turn) };
  // A parent's catalog event announces a new child; a settled notice reports its end and may wake the parent.
  if (event.type === 'subagent/catalog' && subagentIdSchema.safeParse(data.childId).success)
    return { ...base, kind: 'notice', text: '派出子 Agent', collaboration: { action: 'started', agentIds: [String(data.childId)] } };
  const source = object(data.source);
  if (event.type === 'user/message' && source.kind === 'subagent-settled' && subagentIdSchema.safeParse(source.senderSessionId).success)
    return { ...base, kind: 'notice', text: typeof source.summary === 'string' ? source.summary.slice(0, 2000) : '子 Agent 已结束', collaboration: { action: 'completed', agentIds: [String(source.senderSessionId)] } };
  if (event.type === 'user/message' && typeof object(data.source).rpcId === 'string') return { ...base, kind: 'user', text: textContent(data.content), operationId: String(object(data.source).rpcId) };
  // A change to a task involving this session is a native notice, not a delivery: say which task changed and how.
  const changed = event.type === 'user/message' && source.kind === 'schedule' ? scheduleChange(data.content ?? object(data.message).content) : undefined;
  if (changed) return { ...base, kind: 'notice', text: `自动任务${changed.title ? `「${changed.title}」` : ''}已${changed.change}。这条原生通知不是投递。` };
  // An automation delivery (ADR 0021): a native user message the Host wrote, shown as it is and marked with its origin.
  if (event.type === 'user/message' && source.kind === 'schedule') {
    const messageId = typeof data.id === 'string' ? data.id : typeof object(data.message).id === 'string' ? String(object(data.message).id) : undefined;
    return { ...base, kind: 'user', text: textContent(data.content ?? object(data.message).content), automation: messageId && messageId.length <= 240 ? { messageId } : {} };
  }
  if (event.type === 'assistant/message' && turn !== undefined && typeof data.step === 'number') {
    const text = textContent(object(data.message).content); if (!text) return;
    return { ...base, id: assistantId(session, turn, data.step), kind: 'assistant', text, status: data.interrupted === true ? 'failed' : 'completed' };
  }
  if (event.type === 'tool/call' && typeof data.callId === 'string') return { ...base, id: `dsh:${session}:tool:${data.callId}`, kind: 'tool', text: typeof data.name === 'string' ? data.name.slice(0, 120) : '工具执行', tool: { name: typeof data.name === 'string' ? data.name.slice(0,200) : '工具执行', input: (typeof (data.input ?? data.arguments) === 'string' ? String(data.input ?? data.arguments) : JSON.stringify(data.input ?? data.arguments ?? {})).slice(0,32000) }, status: 'running' };
  // rc.4 marks a successfully invoked bash tool isError=false even when its
  // command exits nonzero. Use the producer's job outcome, never parse stdout.
  // PTC (ADR 0017): a run_code script calls tools itself; each sub-call is its own record, shown like an ordinary tool step.
  if ((event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') && typeof data.subCallId === 'string' && data.subCallId.length <= 1024) {
    const name = typeof data.name === 'string' && data.name ? data.name.slice(0, 200) : '工具执行';
    const input = (typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {})).slice(0, 32000);
    const id = `dsh:${session}:tool:${data.subCallId}`;
    if (event.type === 'tool/ptc-dispatch-start') return { ...base, id, kind: 'tool', text: name, tool: { name, input }, status: 'running' };
    const output = textContent(data.content).slice(0, 128000);
    return { ...base, id, kind: 'tool', text: name, tool: { name, input, output }, status: data.isError === true ? 'failed' : 'completed' };
  }
  if (event.type === 'job/settled' && data.kind === 'bash' && data.producerReported === true) {
    const callId = object(data.toolCall).callId;
    const match = typeof data.detail === 'string' ? /^exit code: (-?\d{1,10})$/.exec(data.detail) : null;
    const exitCode = match ? Number(match[1]) : undefined;
    if (typeof callId === 'string' && exitCode !== undefined && Number.isSafeInteger(exitCode) && exitCode >= -2147483648 && exitCode <= 2147483647) return { ...base, id: `dsh:${session}:tool:${callId}`, kind: 'tool', text: '', tool: { name: '工具执行', exitCode }, status: exitCode === 0 ? 'completed' : 'failed' };
  }
  if (event.type === 'tool/result') {
    const message = object(data.message); if (typeof message.toolCallId !== 'string') return;
    return { ...base, id: `dsh:${session}:tool:${message.toolCallId}`, kind: 'tool', text: textContent(message.content) || (message.isError ? '工具执行失败或结果未知' : '工具已完成'), tool: { name: '工具执行', output: textContent(message.content).slice(0,128000) }, status: message.isError ? 'failed' : 'completed' };
  }
  if (event.type === 'approval/asked') return { ...base, kind: 'notice', text: 'DSH 请求审批。' };
  if (event.type === 'approval/decided' && data.outcome === 'unavailable') return { ...base, kind: 'notice', text: 'DSH 没有可用的审批处理入口；本次请求未获授权。', status: 'failed' };
  if (event.type === 'turn/end' && object(data.reason).kind !== 'completed') {
    const kind = object(data.reason).kind;
    if (typeof kind !== 'string' || !terminalReasons.has(kind))
      return { ...base, kind: 'notice', text: '无法核实 DSH 本轮的结束状态。', status: 'unknown' };
    const text = kind === 'interrupted' ? 'DSH 进程在本轮完成前退出，工具结果需核对。'
      : kind === 'aborted' ? '本轮已停止。' : '原生本轮未正常完成。';
    return { ...base, kind: 'notice', text, status: 'failed' };
  }
}
export function historyItems(session: string, events: Event[], activeTurn?: number, outline: TurnOutline = [], cwd?: string, times?: Map<string, number>): NativeItem[] {
  const items = new Map<string, NativeItem>();
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const turn = turnAt(outline, event.seq);
    const item = itemFrom(session, event, activeTurn !== undefined && (event.data.turn ?? turn) === activeTurn, turn);
    if (!item) continue;
    if (item.kind === 'user' || item.kind === 'assistant') times?.set(item.id, event.time);
    const old = items.get(item.id);
    if (old?.tool && item.tool) {
      item.tool = { ...old.tool, ...item.tool, name: old.tool.name };
      if (!item.text) item.text = old.text;
      if (item.tool.exitCode !== undefined && item.tool.exitCode !== 0) item.status = 'failed';
      if (cwd && item.runId && item.runId === old.runId && event.type === 'tool/result' && item.status === 'completed'
        && object(event.data.message).isError === false && (item.tool.name === 'write' || item.tool.name === 'edit')) {
        const meta = object(event.data.meta);
        const path = editPath(cwd, meta.path);
        if (path && (meta.operation === 'create' || (Array.isArray(meta.diffs) && meta.diffs.length > 0))) item.fileEdits = [path];
      }
    }
    items.set(item.id, item);
  }
  return [...items.values()];
}
