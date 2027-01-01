import { createHash } from 'node:crypto';
import type { MessageAddress } from '../../shared/bookmarks.ts';
import { fail, location } from './contract.ts';
import { scan, ScanBudget } from './scan.ts';
import { Scope, type Dependencies } from './scope.ts';
import { z } from 'zod';

// Only the bookmark owner stores this address. The browser never supplies a native binding or revision.
export const originalSchema = location.omit({ epoch:true, revision:true }).extend({
  display: location.shape.item, digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type Original = z.infer<typeof originalSchema>;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
type Target = { message: MessageAddress; expected: string } | { original: Original };

/** Reuse History's passive reading, lineage and budgets without the investigation's transient handles or output excerpts. */
export async function resolveOriginal(deps: Dependencies, target: Target) {
  const prior = 'original' in target ? target.original : undefined;
  const address = 'message' in target ? target.message : { ...target.original, item: target.original.display };
  const scope = new Scope(deps, 'include');
  const c = scope.get(address.conversation);
  if (prior && (prior.workspace !== c.workspaceId || prior.harness !== c.harnessId || prior.binding !== c.binding.id))
    fail('source_changed');
  const budget = new ScanBudget(scope,{ calls:0, bytes:0, scenes:0, ms:0 });
  let found: { original: Original; text: string; archived: boolean } | undefined;
  const result = await scan(budget, c, ({source},text,raw) => {
    const display = raw.displayId ?? raw.id;
    if (display !== address.item || source.turn !== address.turn) return;
    if (found || source.role !== address.role || !text.trim() || Buffer.byteLength(text) > 1_048_576) fail('source_changed');
    if ('expected' in target && digest(text) !== target.expected) fail('source_changed');
    const { epoch: _epoch, revision: _revision, ...fields } = source;
    const original = originalSchema.parse({ ...fields, display,
      digest:digest(JSON.stringify([fields,c.createdAt,c.fork,raw.operationId,raw.text,text])) });
    if (prior && (original.item !== prior.item || original.time !== prior.time || original.digest !== prior.digest)) fail('source_changed');
    found = {original,text,archived:c.archived};
  });
  for (const dependency of budget.dependencies.values()) scope.check(dependency);
  if (!found) fail(result.gaps.size ? 'source_unverifiable' : 'source_missing');
  return found;
}
