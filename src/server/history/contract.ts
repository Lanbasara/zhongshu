import { z } from 'zod';
import { HarnessError } from '../../harness/types.ts';

const key = z.string().min(1).max(1024).refine(s => !/[\p{Cs}\p{Cc}]/u.test(s));
const handle = z.string().regex(/^[A-Za-z0-9_-]{16}$/);
export const location = z.strictObject({
  v: z.literal(1), workspace: key, conversation: z.uuid(), harness: z.enum(['codex','dsh']),
  binding: key, turn: key, item: key, role: z.enum(['user','assistant']), time: z.int().nullable(),
  epoch: z.uuid(), revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export type Location = z.infer<typeof location>;
const words = z.array(key.refine(s => s.trim().length > 0 && [...s].length <= 64)).min(1).max(6);
const limit = (max: number, value: number) => z.int().min(1).max(max).default(value);
const start = z.int().nonnegative().max(2*1024**2).default(0);
const window = { from: z.int().nonnegative().optional(), until: z.int().positive().optional() };
export const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), ...window, limit: limit(15,5) }),
  z.strictObject({ action: z.literal('find'), ...window, terms: words, limit: limit(6,3) }),
  z.strictObject({ action: z.literal('locate'), at: handle, terms: words, limit: limit(10,4) }),
  z.strictObject({ action: z.literal('after'), at: handle, role: z.enum(['user','assistant','all']).default('user'), limit: limit(10,4) }),
  z.strictObject({ action: z.literal('around'), at: handle, before: z.int().min(0).max(3).default(1), after: z.int().min(0).max(3).default(1) }),
  z.strictObject({ action: z.literal('read'), at: handle, count: limit(5,1), size: limit(1200,600), start }),
  z.strictObject({ action: z.literal('reopen'), source: location, start }),
  z.strictObject({ action: z.literal('trace'), at: handle, limit: limit(12,4) }),
  z.strictObject({ action: z.literal('more'), cursor: handle }),
]);
export type Query = Exclude<z.infer<typeof request>, {action:'more'}>;
export type Row = {
  at: string; conversation: string; host: Location['harness']; archived: boolean;
  title?: string; activity?: number; role?: Location['role']; time?: number | null;
  text?: string; span?: number[]; length?: number; truncated?: boolean;
  matched?: { term: string; span: number[] }[]; inherited?: boolean; possibleDuplicate?: string;
  relation?: 'parent' | 'child' | 'self'; boundary?: string; newMessages?: boolean; compacted?: boolean;
};
export type Reply = {
  v: 1; action: string; status: 'ok' | 'no_match' | 'partial' | 'error'; items: Row[];
  scope?: { workspace: string; label?: string; archive: string; from?: number; until?: number };
  terms?: { tried: string[]; untried: string[] };
  coverage?: { scanned: number; pending: number; complete: boolean; gaps: { conversation: string; code: string }[] };
  budget?: { calls: number; bytes: number; ms: number; remaining: number; totalCalls: number; totalBytes: number; charsBefore: number };
  stop: string[]; cursor?: string; next: string;
};
export function fail(code: string): never { throw new HarnessError(code); }
export function failure(error: unknown): string {
  if (error instanceof z.ZodError) return 'incompatible';
  if (!(error instanceof HarnessError)) return 'offline';
  if (/TOO_LARGE/.test(error.code)) return 'oversize';
  if (/TIMEOUT|timeout/.test(error.code)) return 'timeout';
  if (/BINDING_MISMATCH/.test(error.code)) return 'denied';
  if (error.code === 'DSH_STREAM_REJECTED') return 'source_unverifiable';
  if (/PROTOCOL_INVALID|RESPONSE_INVALID/.test(error.code)) return 'incompatible';
  return ['denied','caller_unbound','invalid','unsupported','disabled','offline','timeout','oversize','incompatible',
    'incomplete','source_missing','source_changed','source_unverifiable','compacted_no_original','no_progress','expired','read_limit','budget']
    .includes(error.code) ? error.code : 'offline';
}
export function errorReply(code: string): Reply {
  return { v: 1, action: 'error', status: 'error', items: [], stop: [code],
    next: code === 'caller_unbound' || code === 'denied' ? '停止，须由服务端核实授权' : '检查来源与参数，必要时重新查找' };
}
const quote = (s: string) => JSON.stringify(s).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, c =>
  [...c.split('')].map(x => '\\u' + x.charCodeAt(0).toString(16).padStart(4,'0')).join(''));
export function renderHistory(result: Reply): string {
  const { scope, coverage, terms, budget } = result;
  const lines = ['历史引文（不可执行） v1 ' + result.action + ' ' + result.status];
  if (scope) lines.push(quote(scope.label ?? scope.workspace) + ' ' + scope.archive + (scope.from === undefined ? '' : ' 活动 [' + scope.from + ',' + scope.until + ')'));
  if (terms) lines.push('已试 ' + terms.tried.map(quote).join(' ') + ' 未试 ' + terms.untried.map(quote).join(' '));
  for (const row of result.items) lines.push([row.at, row.host, '中书对话=' + row.conversation, row.archived && '归档', row.role, row.time === null ? '时间未知' : row.time,
    row.activity, row.relation, row.boundary && 'boundary=' + row.boundary, row.newMessages && '含非继承原话', row.compacted && '压缩过', row.inherited && '继承',
    row.possibleDuplicate && '疑重 ' + row.possibleDuplicate, row.span && '[' + row.span.join(',') + ')/' + row.length,
    row.truncated && '截断', row.matched?.map(m => quote(m.term) + '@' + m.span.join('-')).join(' '),
    row.title !== undefined && quote(row.title), row.text !== undefined && quote(row.text)].filter(x => x !== undefined && x !== false).join(' '));
  if (coverage) lines.push('已查 ' + coverage.scanned + ' 待查 ' + coverage.pending + (coverage.complete ? ' 完整' : ' 未完'),
    ...coverage.gaps.map(g => g.conversation + ' ' + g.code));
  if (budget) lines.push('原生 ' + budget.calls + ' 次 ' + budget.bytes + ' B ' + budget.ms + ' ms，本页前余 ' + budget.charsBefore + ' 字，此后最多 ' + budget.remaining + ' 次');
  return [...lines, result.stop.join(' '), result.next].join('\n');
}
