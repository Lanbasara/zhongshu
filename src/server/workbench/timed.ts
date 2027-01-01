// Layer 4. Only due messages touch the native conversation. Every wait precedes a fresh admission check.
import type { HarnessId, NativeState } from '../../harness/types.ts';
import type { TimedCommand, TimedDraft } from '../../shared/timed-messages.ts';
import type { Due } from '../timed-message-store.ts';
import { StoreError, type WorkbenchStore } from '../workbench-store.ts';
import type { Bindings } from './bindings.ts';
import type { Execution } from './execution.ts';
import type { Gate } from './gate.ts';
import type { Ledger } from './ledger.ts';
import type { Observation } from './observation.ts';
import type { Participant } from './participant.ts';
import type { Tasks } from './tasks.ts';

type Deps = { store: WorkbenchStore; tasks: Tasks; bindings: Bindings; gate: Gate; observation: Observation; ledger: Ledger; execution: Execution };

export class Timed implements Participant {
  private readonly deps: Deps;
  private readonly checking = new Set<string>();
  private readonly retries = new Map<string, { ticket: string; next: number; interval: number }>();
  private pass = 0;
  private timer?: NodeJS.Timeout;
  constructor(deps: Deps) { this.deps = deps; }
  retains(id: string) { return this.checking.has(id); }
  verified(id: string, state: NativeState) {
    // Wake on the ordinary observation of a turn ending, without dispatching in an event handler.
    if (!this.checking.has(id) && state.status !== 'running' && state.status !== 'unknown') this.retries.delete(id);
  }

  change(id: string, input: TimedCommand) {
    const { store, tasks, bindings, gate } = this.deps;
    tasks.assertOpen();
    const c = bindings.conversation(id);
    if (input.action === 'confirm') {
      gate.assertDispatchable(c);
      bindings.adapter(c);
    }
    store.timed.change(c, input);
  }

  /** The Agent can only offer text to the person in a live conversation. No ability to confirm or cancel. */
  async propose(workspaceId: string, harness: HarnessId, session: string, draft: TimedDraft) {
    const { store, tasks, bindings } = this.deps;
    const caller = this.caller(workspaceId, harness, session);
    // The last state event can still say running after a turn finished. Read the native session,
    // then re-check the caller and all admission rules synchronously before writing a proposal.
    const state = await tasks.task(() => bindings.adapter(caller).state(caller.binding!));
    const current = this.caller(workspaceId, harness, session);
    if (state.status !== 'running' || !state.configurationVerified || state.runId !== caller.state.runId ||
      current.id !== caller.id || current.state.runId !== caller.state.runId)
      throw new StoreError('timed_proposal_unavailable', 409);
    store.timed.propose(current, draft);
  }

  private caller(workspaceId: string, harness: HarnessId, session: string) {
    const { store, tasks, bindings, gate, ledger } = this.deps;
    tasks.assertOpen();
    const c = store.conversationForNative(harness, session);
    if (!c || c.workspaceId !== workspaceId || !bindings.configured(c) || c.state.status !== 'running' ||
      !c.state.runId || store.timed.guarded()) throw new StoreError('timed_proposal_unavailable', 409);
    gate.assertDispatchable(c);
    const request = ledger.latestAcceptedMessage(c.id);
    if (!request || request.runId !== c.state.runId || store.isScheduledOperation(request.id) || store.timed.stamp(request.id))
      throw new StoreError('timed_proposal_unavailable', 409);
    return c;
  }

  start() {
    const tick = () => {
      if (this.deps.tasks.closed) return;
      try { this.sweep(); } catch { /* Storage will be checked again on the next pass. */ }
    };
    this.timer ??= setInterval(tick, 1000).unref();
    tick();
  }
  close() { clearInterval(this.timer); }

  sweep() {
    const { store, tasks, observation } = this.deps;
    // One head per conversation. Check new arrivals first, then the oldest retry. A busy or
    // disconnected thread must not make every second reread its history or block the other threads.
    const pass = ++this.pass;
    const seen = new Set<string>();
    const ready: { due: Due; ticket: string; next: number; interval: number }[] = [];
    for (const due of store.timed.due()) {
      const id = due.conversation_id;
      if (store.timed.expired(due)) { store.timed.miss(due, 'expired'); continue; }
      if (seen.has(id)) continue;
      seen.add(id);
      const ticket = `${due.id}:${due.version}`;
      const previous = this.retries.get(id);
      const retry = previous?.ticket === ticket ? previous : { ticket, next: 0, interval: 1 };
      if (!this.checking.has(id) && retry.next <= pass) ready.push({ ...retry, due });
    }
    for (const id of this.retries.keys()) if (!seen.has(id)) this.retries.delete(id);
    for (const { due, ticket, interval } of ready.sort((a, b) => a.next - b.next)) {
      if (this.checking.size >= 4) break;
      const id = due.conversation_id;
      this.retries.set(id, { ticket, next: pass + interval, interval: Math.min(5, interval * 2) });
      this.checking.add(id);
      tasks.launch(tasks.task(async () => {
        try { await this.inspect(due); }
        finally { this.checking.delete(id); observation.release(id); }
      }));
    }
  }

  private async inspect(due: Due) {
    const { store, tasks, bindings, gate, observation, execution } = this.deps;
    const id = due.conversation_id;
    const c = bindings.conversation(id);
    if (gate.isDeleting(id) || gate.removing(c.workspaceId)) return;
    if (c.archived || !store.timed.matches(due, c) || !bindings.configured(c)) return store.timed.miss(due, 'target');
    if (gate.busy(id) || gate.executionBlocked(c.cwd)) return;
    const adapter = bindings.adapter(c);
    await observation.observe(id);
    await observation.sync(id);
    if (tasks.closed || gate.isDeleting(id)) return;
    const runtime = observation.slot(id);
    if (!runtime || runtime.dirty || runtime.syncing) return;
    const requests = await adapter.requests?.(c.binding!);
    if (tasks.closed || gate.isDeleting(id) || runtime !== observation.slot(id) || runtime.dirty || runtime.syncing) return;
    const current = bindings.conversation(id);
    if (store.timed.expired(due)) return store.timed.miss(due, 'expired');
    if (!store.timed.matches(due, current) || !bindings.configured(current) || current.archived)
      return store.timed.miss(due, 'target');
    const { state } = current;
    if (state.status === 'waiting' || requests?.length || store.requests.busy(id)) return store.timed.miss(due, 'waiting');
    if (state.status === 'failed' || state.status === 'interrupted') return store.timed.miss(due, 'stopped');
    if (state.status === 'unknown' && state.reason !== 'codex_configuration_mismatch') return;
    if (!state.configurationVerified || current.readiness !== 'ready') return store.timed.miss(due, 'target');
    if (state.status !== 'idle' || state.plan?.pending || gate.removing(current.workspaceId) || gate.executionBlocked(c.cwd)) return;
    await execution.sendTimed(current, due);
  }
}
