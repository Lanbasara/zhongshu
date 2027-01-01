import { z } from 'zod';
import { HarnessError, type Binding, type EvidencePage, type ReadMeter } from '../types.ts';
import { type Connection, NativeRejection } from './connection.ts';
import { assistantId, boundaryFrom, eventSchema, object, runId, textContent, turnAt, type Snapshot } from './native.ts';

// Manual compaction can emit a user/message with an explicit replacement range.
const replacement = z.strictObject({ op:z.literal('replace'), startSeq:z.int().nonnegative(), endSeq:z.int().nonnegative() })
  .refine(range => range.startSeq <= range.endSeq);
const record = z.object({ type: z.literal('event'), event: eventSchema.extend({
  surfaceOp: z.union([z.string().max(64), replacement]).optional(), time: z.number().nullable().optional(),
}) });
const events = z.object({ cursor: z.int().min(-1), hasMore: z.boolean(), records: z.array(record).max(20_000) });

/** Use a passive snapshot for the identity, turn outline and cut. events alone has no cwd. */
export async function* dshEvidence(connection: Pick<Connection,'generation'|'call'>, binding: Binding, meter: ReadMeter,
  snapshot: () => Promise<Snapshot>): AsyncIterable<EvidencePage> {
  const head = await snapshot();
  const generation = connection.generation;
  if (head.header.parentSession || head.header.origin || head.header.cwd !== binding.cwd || head.header.id !== binding.id)
    throw new HarnessError('denied');
  const boundary = boundaryFrom(head);
  if (!boundary || boundary.openTurnStartSeq !== null) throw new HarnessError('incomplete');
  const outline = head.projections.values.turnOutline;
  if (!outline || head.projections.asOfSeq !== head.cursor) throw new HarnessError('incompatible');
  const guarded: ReadMeter = { signal: meter.signal, received: n => meter.received(n), begin() {
    if (!generation || connection.generation !== generation) throw new HarnessError('offline');
    return meter.begin();
  } };
  let before = head.cursor + 1;
  const address = { kind: 'session', sessionId: binding.id };
  while (before > 0) {
    const request = { address, throughSeq: head.cursor, beforeSeq: before, maxMessages: 100 };
    let raw: unknown;
    try { raw = await connection.call('session/events', { request }, undefined, guarded); }
    catch (error) {
      if (error instanceof NativeRejection && error.code === 'DSH_NATIVE_session/not-found') throw new HarnessError('source_missing');
      if (error instanceof NativeRejection) throw new HarnessError('unsupported');
      throw error;
    }
    const result = events.parse(raw);
    if (result.cursor !== head.cursor || !result.records.length) throw new HarnessError('no_progress');
    const page: EvidencePage = { messages: [] };
    for (const { event } of result.records.reverse()) {
      if (event.seq !== --before) throw new HarnessError('no_progress');
      if (event.surfaceOp === 'replace' || typeof event.surfaceOp === 'object') { page.compacted = true; continue; }
      if (event.type !== 'user/message' && event.type !== 'assistant/message') continue;
      const data = event.data;
      const user = event.type === 'user/message';
      const source = object(data.source);
      if (user && source.kind !== 'user') {
        if (!['runtime-context', 'time-context', 'schedule', 'subagent-settled'].includes(String(source.kind))) page.gap = 'unknown_role';
        continue;
      }
      const turn = turnAt(outline, event.seq);
      if (!turn || event.surfaceOp !== 'append' || data.interrupted || (data.turn !== undefined && data.turn !== turn)) {
        page.gap = 'incomplete'; continue;
      }
      const text = textContent(user ? data.content : object(data.message).content);
      page.messages.push({ id: String(event.seq), seq: event.seq, runId: runId(binding.id, turn), kind: user ? 'user' : 'assistant',
        displayId: user ? 'dsh:' + binding.id + ':event:' + event.seq
          : typeof data.step === 'number' ? assistantId(binding.id, turn, data.step) : undefined,
        operationId: user && typeof source.rpcId === 'string' ? source.rpcId : undefined, text, time: event.time ?? null });
    }
    if (result.hasMore !== (before > 0)) throw new HarnessError('no_progress');
    yield page;
  }
}
