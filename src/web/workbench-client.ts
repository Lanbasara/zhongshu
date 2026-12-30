import { z } from 'zod';
import { errorSchema } from '../shared/http.ts';
import { inputFields, validSkillSpans, type InputContent } from '../shared/content.ts';
import { clearNewDrafts } from './new-conversation-state.ts';
import { clearUploads } from './upload-drafts.ts';

export class RequestError extends Error {
  readonly code: string; readonly status: number;
  constructor(code: string, status = 0) { super(code); this.code = code; this.status = status; }
}
const refusedCodes = new Set(['conversation_archived', 'workspace_save_in_progress', 'workspace_execution_blocked', 'workspace_removed', 'workspace_remove_busy',
  'workspace_directory_changed', 'workspace_directory_unavailable', 'workspace_identity_unavailable', 'operation_needs_reconciliation', 'file_reference_unavailable',
  'file_reference_forbidden', 'quote_source_changed', 'image_reference_changed', 'image_unavailable', 'queue_full', 'queue_mode_unavailable', 'compact_busy']);
/** The server refused a send before recording it: nothing will run, so the input goes back to the person, editable. */
export function sendRefused(reason: unknown): reason is RequestError {
  return reason instanceof RequestError && ([400, 413].includes(reason.status) || refusedCodes.has(reason.code));
}
const root = '/api/private/workbench';
type Options = { signal?: AbortSignal; body?: unknown; csrf?: string; timeoutMs?: number };
async function receive(path: string, options: Options, limit: number) {
  const response = await fetch(root + path, {
    method: options.body === undefined ? 'GET' : 'POST', cache: 'no-store',
    signal: AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.timeoutMs ?? 15_000)]),
    headers: options.body === undefined ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': options.csrf ?? '' },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const reader = response.body?.getReader(); if (!reader) throw new RequestError('empty_response');
  const parts: Uint8Array[] = []; let length = 0;
  try { for (;;) { const part = await reader.read(); if (part.done) break; length += part.value.length; if (length > limit) { await reader.cancel(); throw new RequestError('response_too_large'); } parts.push(part.value); } }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  if (!response.ok) {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    throw new RequestError(errorSchema.safeParse(value).data?.error ?? 'request_failed', response.status);
  }
  return { bytes, contentType: response.headers.get('Content-Type') };
}

/** A bounded, same-origin read. An uncertain write is retried only with its original ID. */
export async function request<T>(path: string, schema: z.ZodType<T>, options: Options = {}): Promise<T> {
  const { bytes } = await receive(path, options, 12 * 1024 * 1024);
  return schema.parse(JSON.parse(new TextDecoder().decode(bytes)));
}

export async function requestDocumentBytes(path: string, limit: number, signal: AbortSignal) {
  const { bytes, contentType } = await receive(path, { signal, timeoutMs: 60_000 }, limit);
  if (contentType !== 'application/octet-stream') throw new RequestError('file_preview_invalid');
  return bytes;
}

const prefix = 'zhongshu:draft:v1:';
const draftContent = z.object({ text: z.string().max(16_000), ...inputFields });
const draftSchema = draftContent.extend({
  compactId: z.uuid().optional(),
  pending: draftContent.extend({ id: z.uuid(), queued: z.literal(true).optional() }).refine(validSkillSpans).optional(),
}).refine(validSkillSpans);
export type Draft = z.infer<typeof draftSchema>;
export function sameInput(a: InputContent, b: InputContent): boolean {
  return a.text === b.text && JSON.stringify(a.images ?? []) === JSON.stringify(b.images ?? []) &&
    JSON.stringify(a.references ?? []) === JSON.stringify(b.references ?? []) && JSON.stringify(a.skills ?? []) === JSON.stringify(b.skills ?? []);
}
export function readDraft(id: string): Draft {
  try { return draftSchema.parse(JSON.parse(sessionStorage.getItem(prefix + id) ?? '{}')); } catch { return { text: '' }; }
}
export function saveDraft(id: string, draft: Draft): boolean {
  try { if (!draft.text && !draft.pending && !draft.images?.length && !draft.references?.length && !draft.skills?.length) sessionStorage.removeItem(prefix + id); else sessionStorage.setItem(prefix + id, JSON.stringify(draft)); return true; } catch { return false; }
}
export function clearDrafts(): void {
  clearNewDrafts();
  void clearUploads().catch(() => {});
  try { for (const key of Object.keys(sessionStorage)) if (key.startsWith(prefix) || key.startsWith('zhongshu:fork:')) sessionStorage.removeItem(key); } catch { /* Storage may be disabled; in-memory drafts disappear with the authenticated view. */ }
}
