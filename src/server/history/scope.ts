import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { HarnessAdapter, HarnessId } from '../../harness/types.ts';
import type { WorkbenchStore, Conversation } from '../workbench-store.ts';
import type { WorkspaceRegistry } from '../workspace-registry.ts';
import { fail } from './contract.ts';

// Volatile content comparison, never an authorization credential or a persisted content index.
export const epoch = randomUUID();
const key = randomBytes(32);
export function revision(...parts: unknown[]): string {
  return createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
}
export type Access = { workspace: string; principal: string };
type Adapter = Pick<HarnessAdapter,'id'|'evidence'>;
export type Dependencies = {
  store: WorkbenchStore; registry: WorkspaceRegistry; adapters: ReadonlyMap<HarnessId,Adapter>;
  /** Provided only by the trusted server, never populated from tool arguments. */
  authorize: () => Access | null;
};
export type Archive = 'active' | 'only' | 'include';
export type Bound = Conversation & { binding: NonNullable<Conversation['binding']> };
export class Scope {
  readonly deps: Dependencies;
  readonly archive: Archive;
  private readonly initial?: Access;
  private readonly adapters: Map<HarnessId,Adapter>;
  constructor(deps: Dependencies, archive: Archive) {
    this.deps = deps;
    if (!['active','only','include'].includes(archive)) fail('invalid');
    this.archive = archive;
    const grant = deps.authorize();
    if (grant) this.initial = { ...grant };
    this.adapters = new Map(deps.adapters);
  }
  workspace() {
    const access = this.deps.authorize();
    if (!access?.principal || !this.initial || !access.workspace) fail('caller_unbound');
    if (access.workspace !== this.initial.workspace || access.principal !== this.initial.principal) fail('denied');
    const row = this.deps.registry.get(access.workspace);
    if (!row || row.removed) fail('denied');
    try { this.deps.registry.verify(row); } catch { fail('denied'); }
    return row;
  }
  allowed(c: Conversation | null): c is Bound {
    if (!c?.binding || c.workspaceId !== this.initial?.workspace || c.forkPending || c.abandonedFirstOperationId ||
        c.fork && c.readiness !== 'ready' || this.archive !== 'include' && c.archived !== (this.archive === 'only')) return false;
    const adapter = this.adapters.get(c.harnessId);
    return c.cwd === this.workspace().directory && c.binding.cwd === c.cwd && adapter?.id === c.harnessId &&
      adapter === this.deps.adapters.get(c.harnessId) && !this.deps.store.deletions.get(c.id) &&
      this.deps.store.uniqueBinding(c.harnessId, c.binding.id, c.id);
  }
  get(id: string): Bound {
    const c = this.deps.store.getConversation(id);
    if (!this.allowed(c)) fail('denied');
    return c;
  }
  check(c: Bound) {
    const now = this.get(c.id);
    if (now.archived !== c.archived || now.harnessId !== c.harnessId ||
        revision(now.binding, now.fork) !== revision(c.binding, c.fork)) fail('denied');
    if (now.lastActivityAt !== c.lastActivityAt) fail('source_changed');
  }
}
