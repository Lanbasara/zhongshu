import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HISTORY_PATH, HISTORY_PROTOCOL, type Caller, type Continue, type Query } from '../zhongshu/protocol.ts';
import type { Workbench } from './workbench.ts';
import { StoreError } from './workbench-store.ts';

export type HistoryGrant = { workspaceId: string; token: string };

const id = z.uuid();
const ref = z.string().regex(/^[a-f0-9]{20}$/);
const text = z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/u);
const role = z.enum(['user', 'assistant']).optional();
const days = z.number().int().min(1).max(3650).default(30);
const limit = z.number().int().min(1).max(8);
const side = z.number().int().min(0).max(4);
const archived = z.boolean().default(false);
const query: z.ZodType<Query | Continue> = z.union([
  z.object({ action: z.enum(['list', 'find', 'read']), cursor: ref }).strict(),
  z.object({ action: z.literal('list'), title: text.optional(), days, archived, limit: limit.default(8) }).strict(),
  z.object({ action: z.literal('find'), conversation: id.optional(), terms: z.array(text).min(1).max(6),
    days, archived, role, limit: limit.default(4) }).strict(),
  z.object({ action: z.literal('read'), conversation: id, mode: z.enum(['around', 'before', 'after', 'latest']),
    anchor: ref.optional(), before: side.default(1), after: side.default(2), role, archived,
    limit: limit.default(5), offset: z.number().int().min(0).max(2_097_152).optional() }).strict()
    .refine(v => (v.mode === 'latest') === !v.anchor && (v.mode === 'around' ? !v.role : v.offset === undefined)),
]);
const caller: z.ZodType<Caller> = z.object({ harness: z.enum(['codex', 'dsh']),
  session: z.string().min(1).max(240).regex(/^[a-zA-Z0-9._:-]+$/) }).strict();
const requestSchema = z.object({ protocol: z.literal(HISTORY_PROTOCOL), caller, query }).strict();

const digest = (value: string) => createHash('sha256').update(value).digest();

/** The notification/scheduling token never opens this endpoint. Only operator-configured grants select a workspace. */
export function registerHistory(app: FastifyInstance, workbench: Workbench, grants: readonly HistoryGrant[]): void {
  const keys = grants.map(({ workspaceId, token }) => ({ workspaceId, key: digest('Bearer ' + token) }));
  app.post(HISTORY_PATH, { bodyLimit: 8192 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.headers.origin !== undefined) return reply.code(403).send();
    const presented = digest(request.headers.authorization ?? '');
    const grant = keys.find(({ key }) => timingSafeEqual(presented, key));
    if (!grant) return reply.code(401).send();
    const parsed = requestSchema.safeParse(request.body);
    if (!parsed.success || request.url !== HISTORY_PATH) return reply.code(400).send({ error: 'invalid_history_request' });
    try {
      return await workbench.recall(grant.workspaceId, parsed.data.caller, parsed.data.query);
    } catch (error) {
      if (error instanceof StoreError && error.code.startsWith('recall_')) {
        return reply.code(error.statusCode).send({ error: error.code });
      }
      return reply.code(503).send({ error: 'recall_unavailable' });
    }
  });
}
