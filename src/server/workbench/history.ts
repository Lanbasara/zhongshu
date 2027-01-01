// Layer 2 (ADR 0024): how native items are presented, and a bounded memory of items recently served.
import type { NativeItem } from '../../harness/types.ts';
import { z } from 'zod';
import { decodeImage } from '../resources.ts';
import { NATIVE_IMAGE_OWNER } from '../storage.ts';
import type { Conversation, Operation, WorkbenchStore } from '../workbench-store.ts';
import type { Bindings } from './bindings.ts';

/** Recently served native items, kept in memory to verify quotes and workspace images. */
const SERVED_ITEMS_BYTES = 32 * 1024 * 1024;

export class History {
  private readonly store: WorkbenchStore;
  private readonly bindings: Bindings;
  private readonly servedItems = new Map<string, { item: NativeItem; bytes: number }>();
  private servedBytes = 0;

  constructor(store: WorkbenchStore, bindings: Bindings) { this.store = store; this.bindings = bindings; }

  // A native user item must identify a sent operation in the direct lineage. Never
  // resolve a browser-provided image ID against an ancestor's resource collection.
  private inheritedOwner(child: Conversation, item: NativeItem, operation: Operation) {
    if (!child.binding || operation.status !== 'accepted' || !operation.runId || !item.runId) return;
    const dsh = child.harnessId === 'dsh';
    const prefix = 'dsh:' + child.binding.id + ':';
    const seq = Number(item.id.slice((prefix + 'event:').length));
    if (dsh && (!Number.isSafeInteger(seq) || seq < 0 || item.id !== prefix + 'event:' + seq)) return;
    const visited = new Set<string>();
    let current = child;
    while (current.fork && current.binding && !visited.has(current.id)) {
      visited.add(current.id);
      const parent = this.store.getConversation(current.fork.sourceId);
      if (!parent?.binding || parent.workspaceId !== child.workspaceId || parent.cwd !== child.cwd ||
        parent.harnessId !== child.harnessId || operation.createdAt > current.createdAt) return;
      if (dsh) {
        // The event number is stable through a fork; the session namespace is not.
        const { atSeq, inheritedTurn } = current.binding.details;
        if (typeof atSeq !== 'number' || !Number.isSafeInteger(atSeq) || seq > atSeq) return;
        if (typeof inheritedTurn === 'number') {
          const turn: number = Number(item.runId.slice((prefix + 'turn:').length));
          if (!Number.isSafeInteger(turn) || turn < 1 || turn > inheritedTurn || item.runId !== prefix + 'turn:' + turn) return;
        }
      }
      if (parent.id === operation.conversationId) {
        // Codex preserves native turn IDs. DSH rewrites them into the child's session.
        const run = dsh && item.runId.startsWith(prefix)
          ? 'dsh:' + parent.binding.id + ':' + item.runId.slice(prefix.length) : item.runId;
        return operation.runId === run ? parent : undefined;
      }
      current = parent;
    }
  }

  /** Plain message text for explicit recall. Never materialize images, quoted data, skill instructions or tools. */
  words(conversation: Conversation, item: NativeItem): { text: string; sentAt?: number; confirmedAt?: number } | undefined {
    if (item.status !== 'completed' || item.automation) return;
    if (item.kind === 'assistant') {
      if (item.runId && this.store.isScheduledRun(conversation.id, item.runId)) return;
      return { text: item.text };
    }
    if (item.kind !== 'user' || !item.operationId || !z.uuid().safeParse(item.operationId).success) return;
    const operation = this.store.getOperation(item.operationId);
    if (operation?.type !== 'message' || operation.status !== 'accepted' || this.store.isScheduledOperation(operation.id)) return;
    if (operation.conversationId === conversation.id) {
      if (operation.runId && item.runId && operation.runId !== item.runId) return;
    } else if (!this.inheritedOwner(conversation, item, operation)) return;
    const stamp = this.store.timed.stamp(operation.id);
    return { text: operation.payload.text, sentAt: operation.createdAt, ...(stamp && { confirmedAt: stamp.confirmedAt }) };
  }

  /** The same receipt and resource checks apply to an arriving item and a re-read page. */
  annotateInput(conversation: Conversation, item: NativeItem): void {
    if (item.kind !== 'user' || !item.operationId || !z.uuid().safeParse(item.operationId).success) return;
    const operation = this.store.getOperation(item.operationId);
    if (operation?.type !== 'message') return;
    if (operation.conversationId === conversation.id) {
      if (operation.runId && item.runId && item.runId !== operation.runId) return;
      item.text = operation.payload.text;
      item.images = operation.payload.images;
      item.references = operation.payload.references;
      if (this.store.isScheduledOperation(operation.id)) item.automation = { messageId: operation.id };
      const stamp = this.store.timed.stamp(operation.id);
      if (stamp) item.timed = stamp;
      return;
    }
    const source = this.inheritedOwner(conversation, item, operation);
    if (!source?.binding || !conversation.binding) return;
    item.text = operation.payload.text;
    const stamp = this.store.timed.stamp(operation.id);
    if (stamp) item.timed = stamp;
    // Key the regenerable copy by the validated operation and attachment, never by an adapter-supplied item ID.
    item.images = operation.payload.images?.flatMap(image => {
      const owner = NATIVE_IMAGE_OWNER + 'input:' + operation.id + ':' + image.id;
      try {
        const old = this.store.resources.owned(conversation.id, owner);
        if (old) return [{ id: old.id, mediaType: old.mediaType, name: old.name }];
        const original = this.store.resources.get(source.id, image.id);
        const copy = this.store.resources.put(conversation.id, original.name, original.data, 'copy');
        this.store.resources.pin(conversation.id, copy.id, owner);
        return [copy];
      } catch { item.text += '\n图片暂时无法读取，请重新查询原生结果。'; return []; }
    });
    const from = 'dsh:' + source.binding.id + ':';
    const to = 'dsh:' + conversation.binding.id + ':';
    item.references = operation.payload.references?.map(ref =>
      conversation.harnessId === 'dsh' && ref.type === 'quote' && ref.itemId.startsWith(from)
        ? { ...ref, itemId: to + ref.itemId.slice(from.length) } : ref);
  }

  /** Materialize native items for display, index their edited paths and remember them. */
  async present(conversation: Conversation, items: NativeItem[]): Promise<NativeItem[]> {
    const presented = await this.materialize(conversation, items);
    try { this.store.recordTurnFiles(conversation.id, presented); } catch { /* the edited-path index is a hint, never a reading failure */ }
    this.remember(conversation.id, presented);
    return presented;
  }
  private async materialize(conversation: Conversation, items: NativeItem[]): Promise<NativeItem[]> {
    // Native image reads do not touch the workspace, so history stays readable after a workspace is removed.
    const adapter = this.bindings.historyAdapter(conversation);
    const output: NativeItem[] = [];
    for (const raw of items) {
      const { imageSources, ...item } = raw;
      if (imageSources?.length && conversation.binding && item.status === 'completed') {
        const images = [];
        for (const [index, source] of imageSources.slice(0,4).entries()) {
          try {
            // Native image copies are regenerable and may be evicted under the storage budget.
            const owner = `${NATIVE_IMAGE_OWNER}${item.id}:${index}`;
            const old = this.store.resources.owned(conversation.id, owner);
            if (old) { images.push({ id: old.id, name: old.name, mediaType: old.mediaType }); continue; }
            const encoded = source.data ?? (source.path && adapter?.readImage ? await adapter.readImage(conversation.binding, source.path) : undefined);
            if (!encoded) throw new Error('image_unavailable');
            const image = this.store.resources.put(conversation.id, 'Agent 图片 ' + (index + 1), decodeImage(encoded.replace(/^data:image\/[a-z]+;base64,/, '')), 'copy');
            this.store.resources.pin(conversation.id, image.id, owner); images.push(image);
          } catch { item.text = (item.text || '图片') + '\n图片暂时无法读取，请重新查询原生结果。'; }
        }
        if (images.length) item.images = images;
      }
      this.annotateInput(conversation, item);
      output.push(item);
    }
    return output;
  }
  remember(id: string, items: NativeItem[]): void {
    for (const value of items) {
      const { imageSources: _sources, ...item } = value;
      const key = `${id}\u0000${item.id}`; const bytes = Buffer.byteLength(item.text) + 512;
      const old = this.servedItems.get(key); if (old) { this.servedItems.delete(key); this.servedBytes -= old.bytes; }
      if (bytes > SERVED_ITEMS_BYTES / 4) continue;
      this.servedItems.set(key, { item, bytes }); this.servedBytes += bytes;
    }
    for (const [key, entry] of this.servedItems) { if (this.servedBytes <= SERVED_ITEMS_BYTES) break; this.servedItems.delete(key); this.servedBytes -= entry.bytes; }
  }
  forget(id: string): void {
    for (const [key, entry] of this.servedItems) if (key.startsWith(`${id}\u0000`)) { this.servedItems.delete(key); this.servedBytes -= entry.bytes; }
  }
  served(id: string, itemId: string): NativeItem | undefined { return this.servedItems.get(`${id}\u0000${itemId}`)?.item; }
}
