import { z } from 'zod';
import { HarnessError, type Binding, type EvidencePage, type ReadMeter } from '../types.ts';
import { itemsPage, mapItem, nativeId } from './protocol.ts';
import { RpcError, type CodexRpc } from './rpc.ts';

const identity = z.object({ thread: z.object({ id: nativeId, cwd: z.string().max(4096),
  parentThreadId: nativeId.nullable(), forkedFromId: nativeId.nullable(), status:z.object({type:z.string().max(64)}) }) });

/** thread/search has no workspace filter. Read only the registered thread, without resuming it. */
export async function* codexEvidence(rpc: Pick<CodexRpc,'connect'|'connection'|'requestConnected'>, binding: Binding, meter: ReadMeter, parentId?: string): AsyncIterable<EvidencePage> {
  // Connection establishment is shared with the workbench. A timed-out reader must never send later.
  await new Promise<void>((resolve,reject) => {
    const timeout = () => reject(new HarnessError('timeout'));
    if (meter.signal.aborted) return timeout();
    meter.signal.addEventListener('abort', timeout, { once:true });
    void rpc.connect().then(resolve,reject).finally(() => meter.signal.removeEventListener('abort',timeout));
  });
  const generation = rpc.connection;
  const request = async (method: string, options: Record<string, unknown>) => {
    if (rpc.connection !== generation) throw new HarnessError('offline');
    try {
      return await rpc.requestConnected(method, { threadId: binding.id, ...options }, meter);
    } catch (error) {
      if (error instanceof RpcError) {
        if (error.nativeKind === 'missing_rollout' || error.nativeCode === -32600 && method === 'thread/read') throw new HarnessError('source_missing');
        if (error.nativeCode === -32601) throw new HarnessError('unsupported');
        if (error.nativeCode === -32602) throw new HarnessError('incompatible');
      }
      throw error;
    }
  };
  const { thread } = identity.parse(await request('thread/read', { includeTurns: false }));
  if (thread.id !== binding.id || thread.cwd !== binding.cwd || thread.parentThreadId ||
      (thread.forkedFromId ?? undefined) !== parentId) throw new HarnessError('denied');
  if (thread.status.type === 'active') throw new HarnessError('incomplete');
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const result: z.infer<typeof itemsPage> = itemsPage.parse(await request('thread/items/list',
      { limit: 100, sortDirection: 'desc', ...(cursor ? { cursor } : {}) }));
    const page: EvidencePage = { messages: [] };
    for (const { item, turnId, completedAtMs } of result.data) {
      if (item.type === 'contextCompaction') page.compacted = true;
      if (item.type !== 'userMessage' && item.type !== 'agentMessage') continue;
      if (item.type === 'agentMessage' && (completedAtMs == null || item.status && item.status !== 'completed')) {
        page.gap = 'incomplete'; continue;
      }
      const message = mapItem(item, turnId, binding.cwd);
      page.messages.push({ id: item.id, runId: turnId, kind: item.type === 'userMessage' ? 'user' : 'assistant',
        text: message.text, operationId: message.operationId, time: completedAtMs ?? null });
    }
    cursor = result.nextCursor;
    if (cursor && (!result.data.length || seen.has(cursor))) throw new HarnessError('no_progress');
    if (cursor) seen.add(cursor);
    yield page;
  } while (cursor);
}
