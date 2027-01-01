import { z } from 'zod';
import { bookmarkSummary } from './bookmarks.ts';
import { workspaceIdSchema } from './workbench.ts';

const day = z.iso.date().refine(value => !value.startsWith('0000'));
const label = z.string().min(1).max(160).regex(/^[\p{L}\p{N}_ .()（）·+%\-]{1,80}$/u)
  .refine(value => value.trim() === value && !value.includes('..'));
const snapshotRef = z.strictObject({ date: day, base: z.string().regex(/^[a-f0-9]{64}$/) });
export type SnapshotRef = z.infer<typeof snapshotRef>;
export const cashFields = ['现金','可用','冻结','在途','总额','余额'] as const;
const field = z.enum(['数量','可卖','市值','成本价','现价','占比','盈亏', ...cashFields]);
const row = z.strictObject({
  account: label, item: label, field, source: label,
  value: z.string().max(28).regex(/^-?(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,10})?$/),
  unit: z.string().max(24).regex(/^[\p{L}\p{N}_%/]{1,12}$/u),
  as_of: z.string().max(16).regex(/^\d{4}-\d{2}-\d{2}(?: (?:[01]\d|2[0-3]):[0-5]\d)?$/)
    .refine(v => day.safeParse(v.slice(0,10)).success),
  line: z.int().positive(), carried: z.boolean(), position: z.enum(['held','held_as_of','zero']).nullable(),
});
export type HoldingRow = z.infer<typeof row>;
export const snapshot = snapshotRef.extend({
  schema: z.literal('jianwei.holdings.v1'), through: day.nullable(), file: z.string().max(64),
  coverage: z.strictObject({ scope:z.literal('listed_only'), unlisted:z.literal('unknown'), identity:z.literal('text_only') }),
  rows: z.array(row).max(32_768),
}).refine(data => {
  if (data.file !== 'holdings/'+data.date+'/portfolio.md' || (data.through && data.date > data.through)) return false;
  const keys = new Set<string>();
  let line = 0;
  for (const r of data.rows) {
    const key = JSON.stringify([r.account,r.item,r.field]);
    if (keys.has(key) || r.line <= line || r.as_of.slice(0,10) > data.date || r.carried !== (r.as_of.slice(0,10) < data.date)) return false;
    keys.add(key);
    line = r.line;
    if (['数量','可卖','占比','在途'].includes(r.field) && r.value.startsWith('-')) return false;
    const expected = r.field !== '数量' ? null : /^0(?:\.0+)?$/.test(r.value) ? 'zero' : data.through ? 'held_as_of' : 'held';
    if (r.position !== expected) return false;
  }
  return true;
});
export type Snapshot = z.infer<typeof snapshot>;
export const readProblem = z.enum(['not_found','missing_file','invalid_snapshot','unavailable','changed']);
export type ReadProblem = z.infer<typeof readProblem>;

const text = (max:number) => z.string().max(max).refine(s => !!s.trim() && !/[\0\p{Cs}]/u.test(s));
export const noteTarget = z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('none')}),
  z.strictObject({kind:z.literal('watch'), name:text(100).refine(s => !/[\r\n]/.test(s))}),
  z.strictObject({kind:z.literal('portfolio')}),
  z.strictObject({kind:z.literal('account'), account:label}),
  z.strictObject({kind:z.literal('position'), account:label, item:label}),
]);
export type NoteTarget = z.infer<typeof noteTarget>;
const identity = { id:z.uuid(), version:z.int().positive() };
const fields = { target:noteTarget, due:day.nullable(), checkDay:day.nullable() };
const content = z.union([
  z.strictObject({ text:text(16_000) }), z.strictObject({ bookmark:z.strictObject(identity) }),
]);
const versioned = { ...identity, bookmarkVersion:z.int().positive().optional() };
export const notebookCommand = z.discriminatedUnion('action',[
  z.strictObject({ action:z.literal('list'), before:z.int().positive().optional() }),
  z.strictObject({ action:z.literal('holdings'), through:day.optional() }),
  z.strictObject({ action:z.literal('original'), ref:snapshotRef }),
  z.strictObject({ action:z.literal('create'), id:z.uuid(), ...fields, content, source:snapshotRef.optional() }),
  z.strictObject({ action:z.literal('edit'), ...versioned, ...fields, text:text(16_000).optional() }),
  z.strictObject({ action:z.literal('reschedule'), ...versioned, due:day }),
  z.strictObject({ action:z.literal('reviewed'), ...versioned }),
  z.strictObject({ action:z.literal('stopped'), ...versioned }),
  z.strictObject({ action:z.literal('remove'), ...versioned }),
]);
export type NotebookCommand = z.infer<typeof notebookCommand>;
const note = z.strictObject({
  ...identity, ...fields, createdAt:z.int(), state:z.enum(['active','reviewed','stopped']),
  text:text(16_000).optional(), bookmark:bookmarkSummary.optional(), source:snapshotRef.optional(),
}).refine(v => (v.text === undefined) !== (v.bookmark === undefined));
export type Note = z.infer<typeof note>;
export const notebookReply = z.discriminatedUnion('result',[
  z.strictObject({result:z.literal('list'), enabled:z.boolean(), entries:z.array(note).max(60), next:z.int().positive().optional()}),
  z.strictObject({result:z.literal('holdings'), data:snapshot}),
  z.strictObject({result:z.literal('original'), text:z.string().max(512*1024)}),
  z.strictObject({result:z.literal('problem'), reason:readProblem}),
  z.strictObject({result:z.literal('saved')}),
]);
export type NotebookReply = z.infer<typeof notebookReply>;
export const reviewQuery = z.strictObject({ today:day });
export const reviewSummary = z.array(z.strictObject({ workspace:workspaceIdSchema, late:z.int().nonnegative(), today:z.int().nonnegative() }));
export type ReviewSummary = z.infer<typeof reviewSummary>;
