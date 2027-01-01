import { randomBytes } from 'node:crypto';
import { errorReply, fail, failure, renderHistory, request, type Location, type Query, type Reply, type Row } from './contract.ts';
import { epoch, Scope, type Archive, type Bound, type Dependencies } from './scope.ts';
import { scan, ScanBudget, type Point, type Scan } from './scan.ts';
import { Window, type Progress, type Selection } from './window.ts';

export { renderHistory, type Location, type Reply } from './contract.ts';

type Target = { c: Bound; source?: Location; cut?: string };
type Page = Progress & {
  q: Query; scenes: Bound[]; seen: Map<string,string>; contents: Map<string,string>; index: number; cut?: string; clipped?: boolean; unavailable?: boolean; matched: boolean; incomplete: boolean;
};
const handle = () => randomBytes(12).toString('base64url');
const day = 86_400_000;
type Output = 'text' | 'json' | 'both';
const cost = (r: Reply, output: Output) => {
  const json = JSON.stringify(r), text = renderHistory(r);
  const pageChars = Math.max([...json].length,[...text].length);
  const pageBytes = Math.max(Buffer.byteLength(json),Buffer.byteLength(text));
  // Each representation must fit a page. Charge the cumulative quota for what was delivered.
  const sent = output === 'text' ? text : output === 'json' ? json : undefined;
  return { pageChars, pageBytes, chars:sent ? [...sent].length : pageChars, bytes:sent ? Buffer.byteLength(sent) : pageBytes };
};
function nextStep(r: Reply) {
  if (r.cursor) return 'more ' + r.cursor;
  if (r.stop.includes('budget')) return '调查额度已到，报告未查部分，必要时缩小范围重新 find';
  if (r.stop.some(c => ['offline','disabled','unsupported','incompatible'].includes(c))) return '部分来源不可读，用 doctor 核对接入和版本';
  if (r.stop.some(c => c.startsWith('source_') || c === 'compacted_no_original')) return '原件无法复核，检查归档组或重新查找';
  const item = r.items[0];
  if (!item) return r.status === 'partial' ? '有缺口，核对来源与范围后重查' : '核对范围、写法和缺口';
  if (r.action === 'trace') return '同一原话只计一次。用该行 boundary 查本场后续，父场另用 locate 核对';
  if (r.action === 'list') return 'locate ' + item.at + ' --stdin';
  if (r.action === 'find') return 'after ' + item.at + ' 查改口，加 --role all 同看选项。继承用 trace 核对';
  if (r.action === 'around') return '指代已清楚即可停，截断用 read，跨场条件回查对应原话';
  return (item.truncated ? 'read ' : r.action === 'after' ? 'around ' : 'after ') + item.at;
}

/** One trusted, bounded investigation. Only the server owns its scope and cursor state. */
export class HistoryInvestigation {
  private readonly scope: Scope;
  private readonly targets = new Map<string,Target>();
  private readonly pages = new Map<string,Page>();
  private readonly spent = { calls:0, bytes:0, scenes:0, ms:0, chars:0, output:0, requests:0 };
  private readonly now: () => number;
  private readonly offset: number;
  private last = performance.now();
  private expiry?: NodeJS.Timeout;
  private busy = false;
  private closed = false;

  constructor(deps: Dependencies, options: { archive?: Archive; now?: () => number; utcOffsetMinutes?: number } = {}) {
    this.scope = new Scope(deps, options.archive ?? 'active');
    this.now = options.now ?? Date.now;
    this.offset = options.utcOffsetMinutes ?? 0;
  }
  close() {
    clearTimeout(this.expiry);
    this.closed = true;
    this.targets.clear();
    this.pages.clear();
  }
  private check() {
    if (this.closed || performance.now() - this.last >= 600_000) { this.close(); fail('expired'); }
    return this.scope.workspace();
  }
  private target(at: string) {
    const target = this.targets.get(at);
    if (!target) fail('denied');
    this.scope.check(target.c);
    return target;
  }
  /** Server-side handoff only. A cursor or directory entry is not a source. */
  location(at: string): Location | undefined {
    try {
      this.check();
      const source = this.target(at).source;
      return source && { ...source };
    } catch { return; }
  }
  private remember(c: Bound, point?: Point, cut?: string) {
    const at = handle();
    this.targets.set(at, { c, source:point?.source, cut });
    return at;
  }

  private open(q: Query): Page {
    const scope = this.scope;
    const workspace = this.check().id;
    const start = { q, seen:new Map<string,string>(), contents:new Map<string,string>(), skip:0, offset:0, index:0, matched:false, incomplete:false };
    if (q.action === 'list' || q.action === 'find') {
      const now = this.now();
      const shift = this.offset*60_000;
      const until = q.until ?? now+1;
      const from = q.from ?? (Math.floor((until-1 + shift)/day)-6)*day-shift;
      if (from >= until || until > now+1 || until-from > 31*day) fail('invalid');
      const rows = scope.deps.store.historyScope(workspace,from,until,scope.archive === 'include' ? undefined : scope.archive === 'only');
      const scenes = rows.slice(0,100).filter((c): c is Bound => scope.allowed(c));
      const unavailable = rows.some(c => !scope.deps.adapters.has(c.harnessId));
      return { ...start, q:{...q,from,until}, scenes, clipped:rows.length > 100, unavailable };
    }
    if (q.action === 'reopen') {
      if (q.source.workspace !== workspace) fail('denied');
      const c = scope.get(q.source.conversation);
      if (c.binding.id !== q.source.binding || c.harnessId !== q.source.harness) fail('denied');
      if (q.source.epoch !== epoch) fail('source_unverifiable');
      return { ...start, scenes:[c] };
    }
    const { c, source, cut } = this.target(q.at);
    if (!source && q.action !== 'locate' && q.action !== 'trace') fail('invalid');
    if (q.action !== 'trace') return { ...start, scenes:[c], cut };
    const forks = scope.deps.store.directForks(c.id);
    const parent = c.fork && scope.deps.store.getConversation(c.fork.sourceId);
    const edges = [parent ?? null,...forks.conversations].filter((edge): edge is Bound => scope.allowed(edge));
    return { ...start, scenes:[c,...edges], clipped:!!forks.next, cut };
  }

  async run(input: unknown, output: Output = 'both'): Promise<Reply> {
    if (this.busy) return errorReply('busy');
    this.busy = true;
    let budget: ScanBudget | undefined;
    try {
      this.check();
      const parsed = request.safeParse(input);
      if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > 4096) fail('invalid');
      const s = this.spent;
      if (s.requests >= 12 || s.chars >= 6000 || s.output >= 24*1024 || s.calls >= 120 || s.bytes >= 24*1024**2 || s.ms >= 30_000 || s.scenes >= 48)
        fail('budget');
      const q = parsed.data;
      const page = q.action === 'more' ? this.pages.get(q.cursor) : this.open(q);
      if (!page) fail('expired');
      if (q.action === 'more') this.pages.delete(q.cursor);
      s.requests++;
      budget = new ScanBudget(this.scope,s);
      const result = await this.execute(page,budget,output);
      this.check();
      for (const c of budget.dependencies.values()) this.scope.check(c);
      const used = cost(result,output);
      if (!this.fits(used)) fail('budget');
      s.chars += used.chars; s.output += used.bytes;
      return result;
    } catch (error) {
      const code = failure(error);
      if (code === 'caller_unbound' || code === 'denied' || code === 'budget') this.close();
      return errorReply(code);
    } finally {
      if (budget) {
        const s = this.spent;
        s.calls += budget.calls; s.bytes += budget.bytes; s.scenes += budget.scenes;
        s.ms += performance.now()-budget.start;
      }
      this.last = performance.now();
      this.busy = false;
      clearTimeout(this.expiry);
      if (!this.closed && (this.targets.size || this.pages.size)) {
        const ref = new WeakRef(this);
        this.expiry = setTimeout(() => ref.deref()?.close(),600_000).unref();
      }
    }
  }
  private fits(size: ReturnType<typeof cost>) {
    return size.pageChars <= 1600 && size.pageBytes <= 8192 &&
      size.chars <= 6000-this.spent.chars && size.bytes <= 24*1024-this.spent.output;
  }

  private async execute(page: Page, budget: ScanBudget, output: Output): Promise<Reply> {
    const { q, scenes, seen, contents } = page;
    const initialIndex = page.index;
    const scope = this.scope;
    for (const at of seen.values()) this.target(at);
    const anchor = q.action === 'reopen' ? q.source : 'at' in q ? this.target(q.at).source : undefined;
    const limit = 'limit' in q ? q.limit : 7;
    const cursor = handle();
    const workspace = this.check();
    const coverage: NonNullable<Reply['coverage']> = { scanned:0, pending:0, complete:false, gaps:[] };
    const r: Reply = { v:1, action:q.action, status:'partial', items:[], coverage,
      scope:{workspace:workspace.id,label:workspace.label,archive:scope.archive,...('from' in q ? {from:q.from,until:q.until} : {})},
      stop:[], next:'' };
    let attempted = false;
    const summarize = (more: boolean) => {
      const s = this.spent;
      const ms = Math.ceil(performance.now()-budget.start);
      const available = s.requests < 12 && s.calls+budget.calls < 120 && s.scenes+budget.scenes < 48 &&
        s.ms+ms < 30_000 && s.bytes+budget.bytes < 24*1024**2;
      r.budget = { calls:budget.calls, bytes:budget.bytes, ms, remaining:12-s.requests,
        totalCalls:s.calls+budget.calls,totalBytes:s.bytes+budget.bytes, charsBefore:6000-s.chars };
      r.cursor = more && available ? cursor : undefined;
      coverage.pending = scenes.length-page.index;
      const empty = !scenes.length && q.action === 'find';
      coverage.complete = !more && !page.incomplete && !page.clipped && !empty && !page.unavailable;
      r.stop = [...new Set(coverage.gaps.map(g=>g.code))];
      if (page.unavailable) r.stop.push('disabled');
      else if (empty) r.stop.push('empty_scope');
      if (page.clipped) r.stop.push('directory_limit');
      if (more) r.stop.push(available ? 'page_limit' : 'budget');
      if (page.incomplete && !r.stop.length) r.stop.push('earlier_gap');
      if (!r.stop.length) r.stop.push('end');
      if ('terms' in q) r.terms = { tried:attempted ? [...q.terms] : [], untried:attempted ? [] : [...q.terms] };
      r.status = !coverage.complete ? 'partial' : 'terms' in q && !page.matched ? 'no_match' : 'ok';
      r.next = nextStep(r);
    };
    const append = (row: Row, split = false): boolean => {
      r.items.push(row);
      summarize(true);
      if (this.fits(cost(r,output))) return true;
      if (split && row.text && row.span) {
        const chars = [...row.text];
        let low = 0, high = chars.length;
        row.truncated = true;
        while (low < high) {
          const n = Math.ceil((low+high)/2);
          row.text = chars.slice(0,n).join(''); row.span[1] = row.span[0]! + n;
          if (this.fits(cost(r,output))) low = n; else high = n-1;
        }
        if (low > 0) { row.text = chars.slice(0,low).join(''); row.span[1] = row.span[0]! + low; return true; }
      }
      r.items.pop();
      return false;
    };
    const emit = (c: Bound, scan: Scan, selected: Selection) => {
      const {point,...excerpt} = selected;
      const prior = seen.get(point.identity);
      if (q.action === 'find' && prior) return true;
      const at = this.remember(c,point,scan.cut);
      const row: Row = { at,conversation:c.id, host:c.harnessId, archived:c.archived, ...excerpt, role:point.source.role,
        time:point.source.time, inherited:point.inherited || undefined, compacted:scan.compacted || undefined,
        possibleDuplicate:contents.get(point.content) };
      const read = q.action === 'read' || q.action === 'reopen';
      if (!append(row,read)) return false;
      seen.set(point.identity,at); contents.set(point.content,at);
      if (read && row.truncated) { page.offset = row.span![1]!; return false; }
      page.offset = 0;
      return true;
    };

    outer: while (page.index < scenes.length && r.items.length < limit) {
      const c = scenes[page.index]!;
      scope.check(c);
      const base = {conversation:c.id,host:c.harnessId,archived:c.archived};
      if (q.action === 'list') {
        budget.dependencies.set(c.id,c);
        const title = [...c.title];
        if (!append({...base,at:this.remember(c),title:title.slice(0,40).join(''),truncated:title.length>40,activity:c.lastActivityAt})) break;
        coverage.scanned++; page.index++; continue;
      }
      // Reserve space for a failure even when previous sources used almost all of the output.
      summarize(true);
      if (page.index > initialIndex && cost(r,output).pageChars > 1410) break;
      const window = new Window(q,page,page.index === 0 ? anchor : undefined);
      try {
        const result = await scan(budget,c,window.visit);
        const selection = window.finish(result);
        if (page.cut && page.cut !== result.cut) fail('source_changed');
        page.cut = result.cut;
        attempted = true;
        coverage.scanned++;
        for (const code of result.gaps) { coverage.gaps.push({conversation:c.id,code}); page.incomplete = true; }
        if (q.action === 'trace') {
          const relation = page.index === 0 ? 'self' : scenes[0]!.fork?.sourceId === c.id ? 'parent' : 'child';
          if (!append({...base, relation, at:this.remember(c,undefined,result.cut), compacted:result.compacted,
            boundary:result.boundary && this.remember(c,result.boundary,result.cut),newMessages:result.newMessages})) break;
        } else {
          for (const selected of selection.rows) {
            if (!emit(c,result,selected)) break outer;
            page.matched = true;
            if (q.action !== 'find') page.skip++;
          }
          if (selection.more) break;
        }
        page.cut = undefined;
        page.index++;
      } catch (error) {
        const code = failure(error);
        if (code === 'denied' || code === 'caller_unbound') throw error;
        if (code === 'read_limit' && coverage.scanned) break;
        page.cut = undefined;
        coverage.gaps.push({conversation:c.id,code}); page.incomplete = true; page.index++;
        if (code === 'timeout' || code === 'oversize' || code === 'read_limit') break;
      }
    }
    summarize(page.index < scenes.length);
    if (r.cursor) {
      const used = cost(r,output);
      if ((r.items.length === 0 && initialIndex === page.index) || this.spent.chars+used.chars+500 > 6000 ||
          this.spent.output+used.bytes+500 > 24*1024) {
        delete r.cursor;
        r.stop = r.stop.map(code => code === 'page_limit' ? 'budget' : code);
        r.next = nextStep(r);
      } else this.pages.set(cursor,page);
    }
    return r;
  }
}
