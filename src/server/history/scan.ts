import { z } from 'zod';
import { nativeText } from '../../shared/content.ts';
import type { EvidenceMessage, ReadMeter } from '../../harness/types.ts';
import { fail, type Location } from './contract.ts';
import { epoch, revision, type Bound, type Scope } from './scope.ts';

export type Point = { source: Location; inherited: boolean; identity: string; content: string };
export type Scan = { cut: string; gaps: Set<string>; compacted: boolean; boundary?: Point; newMessages: boolean };
type Visitor = (point: Point, text: string, raw: EvidenceMessage) => void;
type Prefix = { signature: string; point?: Point };

/** One request. Only the selected window keeps text. Ancestor proofs carry identities and fingerprints. */
export class ScanBudget {
  readonly start = performance.now();
  calls = 0;
  bytes = 0;
  scenes = 0;
  readonly dependencies = new Map<string,Bound>();
  readonly scope: Scope;
  readonly signal: AbortSignal;
  private readonly remaining: { calls: number; bytes: number; scenes: number; ms: number };
  constructor(scope: Scope, spent: { calls: number; bytes: number; scenes: number; ms: number }) {
    this.scope = scope;
    this.remaining = { calls: Math.min(24,120-spent.calls), bytes: Math.min(4*1024**2,24*1024**2-spent.bytes),
      scenes: Math.min(12,48-spent.scenes), ms: Math.min(3000,30_000-spent.ms) };
    this.signal = AbortSignal.timeout(Math.max(1,Math.ceil(this.remaining.ms)));
  }
  check() {
    if (this.signal.aborted || performance.now()-this.start >= this.remaining.ms) fail('timeout');
    if (this.bytes > this.remaining.bytes) fail('oversize');
  }
  meter(c: Bound): ReadMeter {
    this.check();
    if (this.scenes >= this.remaining.scenes) fail('read_limit');
    this.scenes++;
    this.dependencies.set(c.id,c);
    return { signal: this.signal, begin: () => {
      this.scope.check(c);
      this.check();
      if (this.calls >= this.remaining.calls) fail('read_limit');
      this.calls++;
      return Math.max(1,Math.floor(this.remaining.ms - (performance.now()-this.start)));
    }, received: n => { this.bytes += n; this.check(); } };
  }
}

function visible(scope: Scope, c: Bound, raw: EvidenceMessage, gaps: Set<string>): string | undefined {
  if (raw.kind === 'assistant') return raw.text;
  const store = scope.deps.store;
  const op = raw.operationId && z.uuid().safeParse(raw.operationId).success ? store.getOperation(raw.operationId) : null;
  if (!op || op.type !== 'message' || op.status !== 'accepted' || op.conversationId !== c.id ||
      (op.runId && op.runId !== raw.runId)) { gaps.add('unknown_role'); return; }
  if (store.isScheduledOperation(op.id)) return;
  // Never reconstruct missing native text from a receipt. Transformed skill inputs need their own proof.
  if (nativeText(op.payload) !== raw.text) { gaps.add('source_unverifiable'); return; }
  return op.payload.text;
}

export async function scan(budget: ScanBudget, c: Bound, visit: Visitor, ancestors = new Set<string>(),
  collect?: (raw: EvidenceMessage, proof: Prefix) => void): Promise<Scan> {
  if (ancestors.has(c.id)) fail('source_unverifiable');
  ancestors.add(c.id);
  const { scope } = budget;
  const meter = budget.meter(c);
  const adapter = scope.deps.adapters.get(c.harnessId);
  if (!adapter?.evidence) fail('unsupported');
  // Prove the entire inherited prefix in native order. DSH changes the turn namespace but preserves event seq.
  if (c.state.status === 'running' || c.state.status === 'waiting') fail('incomplete');
  let parentId: string | undefined;
  const prefix: Prefix[] = [];
  const dsh = c.harnessId === 'dsh';
  const end = c.binding.details.atSeq;
  if (c.fork) {
    const parent = scope.deps.store.getConversation(c.fork.sourceId);
    if (!scope.allowed(parent)) fail('source_unverifiable');
    parentId = parent.binding.id;
    if (parent.harnessId !== c.harnessId || parent.createdAt > c.createdAt || dsh && !Number.isSafeInteger(end))
      fail('source_unverifiable');
    const stop = c.fork.runId;
    let copying = false;
    await scan(budget, parent, () => {}, ancestors, (raw,proof) => {
      if (raw.runId === stop) copying = true;
      if (copying) prefix.push(proof);
    });
    if (!copying) fail('source_unverifiable');
  }
  const result: Scan = { cut: revision(c.binding.id,c.fork), gaps: new Set(), compacted: false, newMessages: false };
  let copying = false;
  let copied = 0;
  const seen = new Set<string>();
  for await (const page of adapter.evidence(c.binding,meter,parentId)) {
    scope.check(c);
    budget.check();
    if (page.compacted) result.compacted = true;
    if (page.gap) result.gaps.add(page.gap);
    for (const raw of page.messages) {
      budget.check();
      const id = revision(raw.id,raw.runId);
      if (seen.has(id)) fail('no_progress');
      seen.add(id);
      if (seen.size > 10_000) fail('read_limit');
      const signature = revision(raw.id, dsh ? raw.runId.split(':').at(-1) : raw.runId, raw.operationId, raw.kind, raw.text);
      const inherited = c.fork && (dsh ? raw.seq !== undefined && raw.seq <= Number(end) : raw.runId === c.fork.runId || copying);
      let text: string | undefined;
      let original: Point | undefined;
      if (inherited) {
        copying = true;
        const proof = prefix[copied++];
        if (proof?.signature !== signature) fail('source_changed');
        original = proof.point;
        if (original) text = raw.kind === 'user' && raw.operationId
          ? visible(scope,scope.get(original.source.conversation),{ ...raw, runId: original.source.turn },result.gaps) : raw.text;
        else result.gaps.add('unknown_role');
      } else text = visible(scope,c,raw,result.gaps);
      result.cut = revision(result.cut,signature,raw.time,text);
      if (!text) { collect?.(raw,{signature}); continue; }
      const fields = { v: 1 as const, workspace: c.workspaceId, conversation: c.id, binding: c.binding.id, harness: c.harnessId,
        turn: raw.runId, item: raw.id, role: raw.kind, time: raw.time, epoch };
      const point: Point = { source: { ...fields, revision: revision(fields,c.createdAt,c.fork,signature,text) }, inherited: !!inherited,
        identity: original?.identity ?? revision(c.id,id), content: revision(text,raw.kind) };
      if (inherited) result.boundary ??= point;
      else result.newMessages = true;
      collect?.(raw,{signature,point:original ?? point});
      visit(point,text,raw);
    }
  }
  budget.check();
  if (copied !== prefix.length) fail('source_changed');
  result.cut = revision(result.cut,result.compacted);
  return result;
}
