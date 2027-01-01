// Layer 4 (ADR 0024). Explicit, read-only visits to other native histories.
// Keep navigation for one human turn, never a corpus, a synthesis, or a second conversation observer.
import { createHash, randomBytes } from 'node:crypto';
import type { Caller, Continue, Passage, Query, Result, Role, Source } from '../../zhongshu/protocol.ts';
import { conversationCursor, StoreError, type Conversation, type WorkbenchStore } from '../workbench-store.ts';
import type { Bindings } from './bindings.ts';
import type { Gate } from './gate.ts';
import type { History } from './history.ts';
import type { Ledger } from './ledger.ts';
import { readPage } from './pages.ts';
import type { Participant } from './participant.ts';
import type { Tasks } from './tasks.ts';

type Deps = { store: WorkbenchStore; tasks: Tasks; bindings: Bindings; gate: Gate; ledger: Ledger; history: History };
type Page = { cursor?: string; newer?: Page; revision?: string; mark?: string };
type Location = { source: string; page: Page; match: number };
type Resume = { query: Query; since?: number; directory?: string; page?: Page; skip?: string };
type Line = { anchor: string; role: Role; text: string; at?: string; confirmedAt?: string };
type Chunk = { page: Page; older?: Page; lines: Line[] };
type Turn = {
  operation: string; pages: number; calls: number; returned: number; busy: boolean;
  anchors: Map<string, Location>; continuations: Map<string, Resume>;
};
const MAX_CALLS = 20;
const MAX_PAGES = 100;
const MAX_RETURNED = 32_000;
const MAX_PAGES_PER_CALL = 18;
const BROAD_PAGES_PER_SOURCE = 2;
const PAGE_DEADLINE_MS = 12_000;

function expired(): never { throw new StoreError('recall_position_lost', 409); }
function denied(): never { throw new StoreError('recall_not_allowed', 403); }
function unavailable(): never { throw new StoreError('recall_source_unavailable', 404); }

function describe(c: Conversation): Source {
  return { id: c.id, title: c.title, harness: c.harnessId, lastActivity: new Date(c.lastActivityAt).toISOString(),
    ...(c.fork ? { forkOf: c.fork.sourceId } : {}) };
}
function snippet(line: Line, size: number, match: number, offset?: number): Passage {
  const { text, ...record } = line;
  const start = offset ?? Math.max(0, match - Math.floor(size / 3));
  let length = 0, value = '';
  for (const cp of text) {
    if (length >= start && length < start + size) value += cp;
    length++;
  }
  if (start >= length) throw new StoreError('recall_offset_invalid', 400);
  return { ...record, text: value, start, end: Math.min(length, start + size), length };
}

/** A caller is looked up inside the grant, never chosen by workspace, path, or target supplied by the model. */
export class Recall implements Participant {
  private readonly deps: Deps;
  private readonly turns = new Map<string, Turn>();

  constructor(deps: Deps) { this.deps = deps; }
  disposed(id: string) { this.turns.delete(id); }
  lost(id: string) { this.turns.delete(id); }
  verified(id: string, state: Conversation['state']) {
    if (state.status !== 'running' && state.status !== 'waiting') this.turns.delete(id);
  }

  private issuer(workspaceId: string, caller: Caller) {
    const { bindings, gate, ledger, store, tasks } = this.deps;
    tasks.assertOpen();
    const c = store.conversationForNative(caller.harness, caller.session);
    if (!c?.binding || c.workspaceId !== workspaceId || c.binding.cwd !== c.cwd ||
      !bindings.configured(c) || gate.isDeleting(c.id) || gate.removing(workspaceId) || c.archived ||
      c.readiness !== 'ready' || c.forkPending || !c.state.configurationVerified ||
      c.state.status !== 'running' || !c.state.runId) denied();
    const input = ledger.latestAcceptedMessage(c.id);
    if (!input || input.runId !== c.state.runId || store.isScheduledOperation(input.id) || store.timed.guarded() || store.timed.stamp(input.id)) denied();
    return { conversation: c, operation: input.id };
  }

  async run(workspaceId: string, caller: Caller, input: Query | Continue): Promise<Result> {
    const { conversation, operation } = this.issuer(workspaceId, caller);
    const id = conversation.id;
    let turn = this.turns.get(id);
    if (!turn || turn.operation !== operation) {
      if ('cursor' in input) expired();
      turn = { operation, pages: 0, calls: 0, returned: 0, busy: false, anchors: new Map(), continuations: new Map() };
      this.turns.set(id, turn);
    }
    if (turn.busy) throw new StoreError('recall_busy', 429);
    if (++turn.calls > MAX_CALLS || turn.pages >= MAX_PAGES || turn.returned >= MAX_RETURNED)
      throw new StoreError('recall_budget', 429);
    const resume = 'cursor' in input ? turn.continuations.get(input.cursor) : { query: input };
    if (!resume || resume.query.action !== input.action) expired();
    turn.busy = true;
    try {
      const visit = new Visit(this.deps, conversation, turn, resume);
      const result = await this.deps.tasks.task(() => visit.read(resume));
      if (this.issuer(workspaceId, caller).operation !== operation || this.turns.get(id) !== turn) denied();
      visit.recheck();
      turn.returned += JSON.stringify(result).length;
      if (turn.returned > MAX_RETURNED) throw new StoreError('recall_budget', 429);
      return result;
    } finally { turn.busy = false; }
  }
}

/** Single request. Each page is a cold adapter read. Only short positions survive the request. */
class Visit {
  private readonly deps: Deps;
  private readonly caller: Conversation;
  private readonly turn: Turn;
  private readonly result: Result;
  private readonly deadline = performance.now() + PAGE_DEADLINE_MS;
  private readonly visited = new Map<string, Conversation>();
  private readonly since: number | undefined;

  constructor(deps: Deps, caller: Conversation, turn: Turn, { query, since }: Resume) {
    this.deps = deps; this.caller = caller; this.turn = turn;
    if (query.action === 'list' || query.action === 'find' && !query.conversation)
      this.since = since ?? Date.now() - query.days * 86_400_000;
    this.result = { action: query.action, sources: [], coverage: { checked: 0, pages: 0, unavailable: [], partial: [] },
      scope: { archived: query.archived, ...(this.since !== undefined ? { activeSince: new Date(this.since).toISOString() } : {}),
        ...('role' in query && query.role ? { role: query.role } : {}) } };
  }

  private eligible(c: Conversation) {
    return c.id !== this.caller.id && c.workspaceId === this.caller.workspaceId && c.cwd === this.caller.cwd &&
      c.archived === this.result.scope.archived && !c.automationId && !c.forkPending && !c.abandonedFirstOperationId &&
      c.binding?.cwd === c.cwd && !this.deps.gate.isDeleting(c.id);
  }
  private check(source: Conversation) {
    this.deps.tasks.assertOpen();
    const current = this.deps.store.getConversation(source.id);
    if (!current || !this.eligible(current) || current.binding?.id !== source.binding?.id) unavailable();
    if (current.lastActivityAt !== source.lastActivityAt) expired();
  }
  recheck() { for (const source of this.visited.values()) this.check(source); }
  private more(resume: Resume) {
    const cursor = randomBytes(10).toString('hex');
    this.turn.continuations.set(cursor, { ...resume, since: this.since });
    this.result.next = cursor;
  }
  private room() {
    return this.result.coverage.pages < MAX_PAGES_PER_CALL && this.turn.pages < MAX_PAGES && performance.now() < this.deadline;
  }
  private async load(c: Conversation, page: Page): Promise<Chunk> {
    this.check(c);
    const revision = JSON.stringify([c.binding?.id, c.lastActivityAt]);
    if (page.revision !== undefined && page.revision !== revision) expired();
    const adapter = this.deps.bindings.historyAdapter(c);
    if (!adapter) throw new StoreError('recall_unavailable', 503);
    this.result.coverage.pages++; this.turn.pages++;
    const native = await readPage(c, adapter, page.cursor, 0);
    this.check(c);
    const lines: Line[] = [];
    for (const item of native.items) {
      if (item.kind !== 'assistant' && item.kind !== 'user') continue;
      const message = this.deps.history.words(c, item);
      if (!message?.text.trim()) continue;
      const at = message.sentAt ?? native.times?.get(item.id);
      const anchor = createHash('sha256').update(JSON.stringify([c.id, item.id, item.runId, item.kind, message.text])).digest('hex').slice(0, 20);
      lines.push({ anchor, role: item.kind, text: message.text,
        ...(message.confirmedAt !== undefined && { confirmedAt: new Date(message.confirmedAt).toISOString() }),
        ...(at && at > 0 && at < 8.64e15 ? { at: new Date(at).toISOString() } : {}) });
    }
    // Following a hit back toward "latest" can otherwise skip a correction after the page boundary moves.
    // Retain only a digest. Native cursors themselves need not be deterministic across identical reads.
    const mark = createHash('sha256').update(lines.map(line => line.anchor).join('')).digest('hex');
    if (page.mark !== undefined && page.mark !== mark) expired();
    page.mark = mark;
    page.revision = revision;
    const cursor = native.olderCursor;
    if (cursor) for (let previous: Page | undefined = page; previous; previous = previous.newer)
      if (previous.cursor === cursor) throw new StoreError('recall_cursor_stalled', 502);
    return { lines, page, ...(cursor ? { older: { cursor, newer: page, revision } } : {}) };
  }

  private show(c: Conversation, page: Page, line: Line, size: number, match?: number, offset?: number) {
    const position = match ?? this.turn.anchors.get(line.anchor)?.match ?? 0;
    this.turn.anchors.set(line.anchor, { source: c.id, page, match: position });
    return snippet(line, size, match ?? 0, offset);
  }

  async read(resume: Resume) {
    const { query } = resume;
    if (query.action === 'list' || query.action === 'find' && !query.conversation) await this.directory(query, resume.directory);
    else {
      const source = this.deps.store.getConversation(query.conversation!);
      if (!source || !this.eligible(source)) unavailable();
      this.visited.set(source.id, source);
      this.result.coverage.checked++;
      const messages = query.action === 'read'
        ? await this.window(source, query, resume)
        : await this.find(source, query, resume.page ?? {}, resume.skip);
      this.result.sources.push({ ...describe(source), messages });
    }
    return this.result;
  }

  private async directory(query: Exclude<Query, { action: 'read' }>, directory?: string) {
    const scope = { workspaceId: this.caller.workspaceId, archived: query.archived,
      ...(query.action === 'list' && query.title ? { title: query.title } : {}) };
    const rows = this.deps.store.listConversations({ ...scope, beforeId: directory, limit: 65 });
    let before = directory;
    for (const c of rows) {
      if (c.lastActivityAt < this.since!) return;
      if (this.result.sources.length >= query.limit || !this.room() || this.visited.size >= 12 || c === rows[64]) {
        this.more({ query, directory: before }); return;
      }
      before = conversationCursor(c, scope);
      if (!this.eligible(c)) continue;
      this.visited.set(c.id, c);
      this.result.coverage.checked++;
      if (query.action === 'list') { this.result.sources.push(describe(c)); continue; }
      try {
        const messages = await this.find(c, query, {});
        if (messages.length) this.result.sources.push({ ...describe(c), messages });
      } catch {
        this.result.coverage.unavailable.push(c.id);
      }
    }
  }

  /** Cross-conversation requests return one example per match. A named source can be searched all the way back. */
  private async find(c: Conversation, query: Extract<Query, { action: 'find' }>, start: Page, skip?: string) {
    const terms = query.terms.map(term => term.toLowerCase());
    const out: Passage[] = [];
    let page: Page | undefined = start;
    let visited = 0;
    let users = 0;
    let assistant: Passage | undefined;
    while (page && this.room() && (query.conversation || visited < BROAD_PAGES_PER_SOURCE)) {
      const chunk = await this.load(c, page);
      visited++;
      const lines = chunk.lines.reverse();
      const index = skip ? lines.findIndex(line => line.anchor === skip) : -1;
      if (skip && index < 0) expired();
      skip = undefined;
      for (const [i, line] of lines.entries()) {
        const laterUsers = users;
        if (line.role === 'user') users++;
        if (i <= index || query.role && line.role !== query.role || assistant && line.role === 'assistant') continue;
        const lower = line.text.toLowerCase();
        const match = Math.min(...terms.map(term => lower.indexOf(term)).filter(n => n >= 0));
        if (!Number.isFinite(match)) continue;
        let position = 0;
        for (const _ of line.text.slice(0, match)) position++;
        const hit = this.show(c, page, line, 180, position);
        if (!query.conversation) {
          hit.laterUsers = laterUsers;
          if (!laterUsers && line.role === 'user' && (chunk.older || lines.slice(i + 1).some(other => other.role === 'user')))
            hit.mayHaveEarlierUsers = true;
          if (line.role === 'user' || query.role === 'assistant') return [hit];
          assistant ??= hit;
          continue;
        }
        out.push(hit);
        if (out.length >= query.limit) {
          if (i < lines.length - 1) this.more({ query, page, skip: line.anchor });
          else if (chunk.older) this.more({ query, page: chunk.older });
          return out;
        }
      }
      page = chunk.older;
    }
    if (page) {
      if (query.conversation) this.more({ query, page });
      else this.result.coverage.partial.push(c.id);
    }
    return assistant ? [assistant] : out;
  }

  /** Follow chronological neighbours even if they no longer mention the search terms. */
  private async window(c: Conversation, query: Extract<Query, { action: 'read' }>, resume: Resume) {
    const location = query.anchor ? this.turn.anchors.get(query.anchor) : undefined;
    if (query.anchor && location?.source !== c.id) expired();
    const chunk = await this.load(c, resume.page ?? location?.page ?? {});
    const anchor = resume.page ? resume.skip : query.anchor;
    const index = anchor ? chunk.lines.findIndex(line => line.anchor === anchor) : chunk.lines.length;
    if (index < 0) expired();
    const around = query.mode === 'around';
    const size = around ? Math.floor(4800 / (query.before + query.after + 1)) : Math.floor(4800 / query.limit);
    const side = async (after: boolean, limit: number): Promise<Passage[]> => {
      const output: Passage[] = [];
      let current = chunk;
      let first = true;
      while (limit > 0) {
        const lines = after ? current.lines.slice(first && anchor ? index + 1 : 0)
          : current.lines.slice(0, first ? index : undefined).reverse();
        const next = after ? current.page.newer : current.older;
        for (const [i, line] of lines.entries()) {
          if (query.role && query.role !== line.role) continue;
          output.push(this.show(c, current.page, line, size));
          if (output.length === limit) {
            if (!around) {
              if (i < lines.length - 1) this.more({ query, page: current.page, skip: line.anchor });
              else if (next) this.more({ query, page: next });
            }
            return after ? output : output.reverse();
          }
        }
        if (!next) break;
        if (!this.room()) {
          if (around) this.result.coverage.windowIncomplete = true;
          else this.more({ query, page: next });
          break;
        }
        first = false;
        current = await this.load(c, next);
      }
      return after ? output : output.reverse();
    };
    if (!around) return side(query.mode === 'after', query.limit);
    const center = this.show(c, chunk.page, chunk.lines[index]!, size, location!.match, query.offset);
    return [...await side(false, query.before), center, ...await side(true, query.after)];
  }
}
