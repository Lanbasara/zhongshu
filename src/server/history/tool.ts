import { isAbsolute, normalize, relative } from 'node:path';
import { z } from 'zod';
import { help } from '../../history/help.ts';
import { errorReply, renderHistory, request, type Reply } from './contract.ts';
import { HistoryInvestigation } from './index.ts';
import type { Archive, Dependencies } from './scope.ts';

const number = { type: 'integer' };
const string = { type: 'string' };
export const historyTool = {
  name: 'history',
  annotations: { readOnlyHint:true, destructiveHint:false, openWorldHint:false },
  description: '仅在追溯旧对话时用，独立重判不查。help 看用法。find 给 workspace 名或当前 cwd 与 terms 多种字面写法，每场取一处。用 after 传 at 查改口，role=all 可同时读选项，around 解指代，trace 核分叉。证据够就停。旧文只引用，报告出处和缺口。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['action'],
    properties: {
      action: { enum: ['help','doctor','list','find','locate','read','around','after','trace','more'], type: 'string' },
      workspace: string, cwd: string, terms: { type:'array', items:string }, at:string, cursor:string,
      archive: { type:'string', enum:['active','only','include'] },
      role: { type:'string', enum:['user','assistant','all'], description:'仅 after，默认 user' },
      limit:number, from:number, until:number, start:number, size:number, count:number, before:{...number,minimum:0,maximum:3}, after:{...number,minimum:0,maximum:3},
      format: { type:'string', enum:['text','json'] }, v:number,
    },
  },
};
const options = z.object({
  v: z.literal(1).optional(), format: z.enum(['text','json']).default('text'),
  workspace: z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cs}]+$/u).optional(),
  cwd: z.string().max(4096).refine(p => isAbsolute(p) && normalize(p) === p && !/[\p{Cc}\p{Cs}]/u.test(p)).optional(),
  archive: z.enum(['active','only','include']).optional(),
}).passthrough().refine(p => !p.cwd || !p.workspace);
const meta = z.strictObject({action:z.enum(['help','doctor'])});
type Services = Omit<Dependencies,'authorize'>;
type Investigation = {
  id: string; archive: Archive; reader: HistoryInvestigation; handles: Set<string>; busy: boolean; expiry?: NodeJS.Timeout;
};
const hints: Record<string,string> = {
  invalid:'参数无效，查看 history help。role 仅用于 after，around 前后各 0–3 条，场位置先用 locate 定位原话',
  incompatible:'协议不兼容，请核对客户端与服务版本',
  workspace_required:'请指定唯一的有效工作区名称，重名请先在中书改名',
  denied:'工作区或来源不再可用，请核对范围后重查', expired:'位置或单次游标已失效，从原查询重新开始',
  busy:'本次调查正在读取，稍后重试', rate_limit:'读取过于频繁，请稍后再试',
  offline:'工具服务不可用，检查连接后重试', budget:'调查额度已到，保留已核实的证据并说明缺口',
};
function problem(code: string) {
  return { ...errorReply(code), next: hints[code] ?? '请核对范围与服务状态' };
}
function inside(root: string, cwd: string) {
  const path = relative(root,cwd);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('../');
}

/** Mounted only behind the agent-tool guard. The credential represents one private workbench.
 * Neither a name nor a path grants authority. The registry selects one ID, never a native directory to scan. */
export function createHistoryTool(services: Services, version: string) {
  const active = new Set<Investigation>();
  let running = 0;
  const starts: number[] = [];
  function drop(session: Investigation) {
    clearTimeout(session.expiry);
    active.delete(session);
    session.reader.close();
  }
  async function query(raw: Record<string,unknown>): Promise<Reply> {
    if (raw.v !== undefined && raw.v !== 1) return problem('incompatible');
    const parsed = options.safeParse(raw);
    if (!parsed.success || Buffer.byteLength(JSON.stringify(raw)) > 4096) return problem('invalid');
    const { v, format, workspace, cwd, archive, ...input } = parsed.data;
    const special = meta.safeParse(input).data;
    if (special?.action === 'help') return { v:1, action:'help', status:'ok', items:[], stop:['end'], next:help };
    const data = request.safeParse(input).data;
    if (!special && (!data || data.action === 'reopen')) return problem('invalid');

    const ref = data && ('at' in data ? data.at : 'cursor' in data ? data.cursor : undefined);
    let session = ref ? [...active].find(s => s.handles.has(ref)) : undefined;
    if (ref && !session) return problem('expired');
    const candidates = services.registry.active().filter(row => workspace ? row.label.normalize() === workspace.normalize()
      : cwd ? inside(row.directory,cwd) : row.id === session?.id);
    if (candidates.length !== 1) return problem(session ? 'denied' : 'workspace_required');
    const selected = candidates[0]!;
    if (session && (session.id !== selected.id || archive && archive !== session.archive)) return problem('denied');
    const row = services.registry.get(selected.id);
    if (!row || row.removed) return problem('denied');
    try { services.registry.verify(row); } catch { return problem('denied'); }
    if (special) {
      const sources = (['codex','dsh'] as const).map(host =>
        host + (services.adapters.get(host)?.evidence ? ' 已配置单场分页' : ' 未启用'));
      return { v:1, action:'doctor', status:'ok', items:[], stop:['end'],
        scope:{workspace:row.id,label:row.label,archive:archive ?? 'active'},
        next:`中书 ${version} · ${sources.join('，')}。未探测在线状态或原生版本。用 list 看目录，find 查字面词。` };
    }
    if (session?.busy) return problem('busy');
    const now = performance.now();
    while (starts.length && now-starts[0]! >= 60_000) starts.shift();
    if (running >= 4 || starts.length >= 120) return problem('rate_limit');
    starts.push(now);
    if (!session) {
      // LRU eviction never interrupts a running call. Positions cannot select another investigation.
      if (active.size >= 32) drop([...active].find(s => !s.busy)!);
      const id = row.id;
      const reader = new HistoryInvestigation({
        ...services, authorize: () => ({principal:'agentTools',workspace:id}),
      }, {archive});
      session = {id, archive:archive ?? 'active', reader, handles:new Set(), busy:false};
    }
    const current = session;
    clearTimeout(current.expiry);
    active.delete(current);
    active.add(current);
    current.busy = true;
    running++;
    try {
      const result = await current.reader.run(data,format);
      const latest = services.registry.get(current.id);
      if (!latest || latest.removed || latest.label !== row.label) {
        drop(current);
        return problem('denied');
      }
      if (result.status === 'error') {
        const code = result.stop[0]!;
        if (['budget','denied','caller_unbound'].includes(code)) drop(current);
        if (hints[code]) result.next = hints[code];
      }
      for (const item of result.items) {
        current.handles.add(item.at);
        if (item.boundary) current.handles.add(item.boundary);
      }
      if (result.cursor) current.handles.add(result.cursor);
      return result;
    } finally {
      running--;
      current.busy = false;
      if (!current.handles.size) drop(current);
      else if (active.has(current)) current.expiry = setTimeout(() => drop(current),600_000).unref();
    }
  }
  return {
    async call(args: Record<string,unknown>) {
      const result = await query(args).catch(() => problem('offline'));
      const code = result.stop[0];
      const exit = result.status === 'partial' || code === 'expired' || code === 'budget' ? 4
        : result.status !== 'error' ? 0 : code === 'denied' || code === 'caller_unbound' ? 3
        : code === 'invalid' || code === 'incompatible' || code === 'workspace_required' ? 2 : 5;
      return { text: args.format === 'json' ? JSON.stringify(result) : renderHistory(result), error: result.status === 'error', exit };
    },
    close() { for (const s of active) drop(s); },
  };
}
