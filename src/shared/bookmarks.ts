import { z } from 'zod';
import { identifierSchema, revisionSchema } from './workbench.ts';

const label = z.string().trim().max(80).regex(/^[^\u0000-\u001f\u007f]*$/u);
const role = z.enum(['user', 'assistant']);
const text = z.string().min(1).max(16_000).refine(value => !!value.trim());
export const saveBookmarkSchema = z.object({ itemId: identifierSchema, role, text, label }).strict();
export type SaveBookmark = z.infer<typeof saveBookmarkSchema>;

/** The listing joins current conversation metadata. A label is optional and written by the user. */
export const bookmarkSchema = z.object({
  id: z.uuid(), label, savedAt: revisionSchema, role, conversationId: z.uuid(), runId: identifierSchema.optional(),
  title: z.string().max(200), workspaceId: identifierSchema, archived: z.boolean(),
}).strict();
export type Bookmark = z.infer<typeof bookmarkSchema>;
export const bookmarksSchema = z.object({ entries: z.array(bookmarkSchema).max(50), next: z.uuid().nullable() }).strict();
export const bookmarkTextSchema = z.object({ text }).strict();
export const bookmarkReceiptSchema = z.object({ id: z.uuid() }).strict();
