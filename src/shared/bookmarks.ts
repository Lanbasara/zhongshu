import { z } from 'zod';
import { identifierSchema, itemSchema } from './workbench.ts';

const field = (limit: number) => z.string().max(limit).refine(value => !/[\0\p{Cs}]/u.test(value));
const labels = { title: field(80).refine(value => !!value.trim() && !/[\r\n]/.test(value)), note: field(1000) };
const question = field(16_000).refine(value => !!value.trim());
const identity = { id: z.uuid(), version: z.int().positive() };
const role = z.enum(['user','assistant']);
export const messageAddress = z.strictObject({
  conversation: z.uuid(), turn: identifierSchema, item: identifierSchema, role,
});
export type MessageAddress = z.infer<typeof messageAddress>;
export const bookmarkCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), before: z.int().positive().optional() }),
  z.strictObject({ action: z.literal('create'), id: z.uuid(), ...labels, text: question }),
  z.strictObject({ action: z.literal('bookmark'), id: z.uuid(), ...labels,
    message: messageAddress, expected: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ action: z.literal('edit'), ...identity, ...labels, text: question.optional() }),
  z.strictObject({ action: z.literal('read'), ...identity }),
  z.strictObject({ action: z.literal('remove'), ...identity }),
]);
export type BookmarkCommand = z.infer<typeof bookmarkCommand>;

export const bookmarkSummary = z.strictObject({
  ...identity, ...labels, createdAt: z.int(), kind: z.enum(['message','question','deleted']),
});
export type BookmarkSummary = z.infer<typeof bookmarkSummary>;
export const bookmarkReply = z.discriminatedUnion('result', [
  z.strictObject({ result: z.literal('list'), entries: z.array(bookmarkSummary).max(30), next: z.int().positive().optional() }),
  z.strictObject({ result: z.literal('read'), text: itemSchema.shape.text, source: messageAddress.extend({
    time: z.int().nullable(), archived: z.boolean(), harness: z.enum(['codex','dsh']),
  }).optional() }),
  z.strictObject({ result: z.literal('saved') }),
]);
export type BookmarkReply = z.infer<typeof bookmarkReply>;
