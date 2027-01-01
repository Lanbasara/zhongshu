// ADR 0030. A confirmed message is inert until one transaction hands it to ordinary execution.
// The body then lives in the operation alone. Cancelled IDs remain as replay barriers until deletion.
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { lateWindow, timedCapacity, timedCommand, timedDraft, timedLimit,
  type MissedReason, type TimedCommand, type TimedDraft, type TimedMessage } from '../shared/timed-messages.ts';
import { StoreError, type Conversation, type OperationInput } from './workbench-store.ts';

type Mutate = <T>(action: (changed: (id: string, item?: string, scope?: 'state') => void) => T) => T;
type Row = {
  id: string; version: number; conversation_id: string; target: string; due_at: number; time_zone: string; deadline: number;
  body: string; confirmed_at: number | null; reason: MissedReason | null; state: 'pending' | 'proposal' | 'missed' | 'handed';
  status?: string; sent_at?: number;
};
export type Due = Pick<Row, 'id' | 'version' | 'conversation_id' | 'target' | 'deadline' | 'body'>;
export type TimedStore = ReturnType<typeof createTimedStore>;

function target(c: Conversation) {
  if (!c.binding || c.binding.cwd !== c.cwd || c.binding.configuration.permissionId !== c.configuration.permissionId) return '';
  return createHash('sha256').update(JSON.stringify([c.id, c.workspaceId, c.cwd, c.harnessId, c.binding.id,
    c.configuration.permissionId, c.configuration.agentPreset])).digest('hex');
}
function view(row: Row): TimedMessage {
  return { id: row.id, conversationId: row.conversation_id, version: row.version, dueAt: row.due_at,
    timeZone: row.time_zone, text: row.body, ...(row.reason && { reason: row.reason }),
    ...(row.confirmed_at !== null && { confirmedAt: row.confirmed_at }), ...(row.sent_at != null && { sentAt: row.sent_at }),
    state: row.state === 'handed' ? row.status === 'unknown' ? 'unknown' : row.status === 'accepted' ? 'sent' : 'sending' : row.state };
}
function conflict(): never { throw new StoreError('timed_message_changed', 409); }

export function createTimedStore(db: DatabaseSync, now: () => number, mutate: Mutate) {
  function save(c: Conversation, command: TimedCommand, proposal = false) {
    if (!timedCommand.safeParse(command).success) throw new StoreError('invalid_workbench_input', 400);
    const { id, version } = command;
    return mutate(changed => {
      const row = db.prepare('SELECT * FROM workbench_timed_messages WHERE id=?').get(id);
      if (row ? row.conversation_id !== c.id || row.version !== version || !['proposal', 'missed', 'pending'].includes(String(row.state)) : version !== 0)
        conflict();
      if (command.action === 'cancel') {
        db.prepare("UPDATE workbench_timed_messages SET state='cancelled',body=NULL,version=version+1 WHERE id=?").run(id);
      } else {
        const { text, dueAt, timeZone } = command;
        const stamp = now();
        if (dueAt <= stamp) throw new StoreError('timed_message_past', 409);
        const key = target(c);
        if (!key || c.archived || c.readiness !== 'ready' || c.forkPending || !c.state.configurationVerified)
          throw new StoreError('conversation_not_ready', 409);
        if (row && row.target !== key) conflict();
        const state = proposal ? 'proposal' : 'pending';
        const confirmed = proposal ? null : stamp;
        if (row) {
          db.prepare(`UPDATE workbench_timed_messages SET body=?,due_at=?,time_zone=?,deadline=?,confirmed_at=?,state=?,
            reason=NULL,version=version+1 WHERE id=?`).run(text, dueAt, timeZone, dueAt + lateWindow, confirmed, state, id);
        } else {
          const count = db.prepare(`SELECT COUNT(*) AS total, COUNT(CASE WHEN conversation_id=? THEN 1 END) AS here
            FROM workbench_timed_messages WHERE state IN ('pending','missed','proposal') OR (state='handed' AND body IS NOT NULL)`).get(c.id)!;
          if (Number(count.here) >= timedLimit || Number(count.total) >= timedCapacity) throw new StoreError('timed_message_limit', 409);
          db.prepare(`INSERT INTO workbench_timed_messages(id,conversation_id,version,target,body,due_at,time_zone,deadline,confirmed_at,state)
            VALUES(?,?,1,?,?,?,?,?,?,?)`).run(id, c.id, key, text, dueAt, timeZone, dueAt + lateWindow, confirmed, state);
        }
      }
      changed(c.id, undefined, 'state');
    });
  }

  return {
    change(c: Conversation, input: TimedCommand) { save(c, input); },
    propose(c: Conversation, input: TimedDraft) {
      const old = db.prepare("SELECT id,version FROM workbench_timed_messages WHERE conversation_id=? AND state='proposal'").get(c.id);
      save(c, { ...timedDraft.parse(input), action: 'confirm', id: old ? String(old.id) : randomUUID(), version: Number(old?.version ?? 0) }, true);
    },
    list(id: string) {
      const rows = db.prepare(`SELECT t.*,o.status FROM workbench_timed_messages t LEFT JOIN workbench_operations o ON o.id=t.operation_id
        WHERE t.conversation_id=? AND t.body IS NOT NULL ORDER BY t.due_at,t.id LIMIT ?`).all(id, timedLimit);
      return (rows as Row[]).map(view);
    },
    agenda() {
      const rows = db.prepare(`SELECT t.id,t.version,t.conversation_id,t.due_at,t.time_zone,t.confirmed_at,t.state,t.reason,
        substr(coalesce(t.body,json_extract(o.payload_json,'$.text')),1,120) AS body,o.status,o.created_at AS sent_at
        FROM workbench_timed_messages t LEFT JOIN workbench_operations o ON o.id=t.operation_id
        WHERE t.state IN ('pending','missed','handed') ORDER BY t.body IS NULL,t.due_at DESC,t.id LIMIT ?`).all(timedCapacity);
      return (rows as Row[]).map(view);
    },
    due() {
      return db.prepare(`SELECT id,conversation_id,version,target,deadline,body FROM workbench_timed_messages
        WHERE state='pending' AND due_at<=? ORDER BY due_at,id LIMIT ?`).all(now(), timedCapacity) as Due[];
    },
    expired(entry: Due) { return entry.deadline <= now(); },
    matches(entry: Due, c: Conversation) { return target(c) === entry.target; },
    miss(entry: Due, reason: MissedReason) {
      mutate(changed => {
        const result = db.prepare(`UPDATE workbench_timed_messages SET state='missed',reason=?,version=version+1
          WHERE id=? AND version=? AND state='pending'`).run(reason, entry.id, entry.version);
        if (result.changes) changed(entry.conversation_id, undefined, 'state');
      });
    },
    // Must run inside enqueueOperation's transaction. Failure rolls the new operation back too.
    claim(entry: Due, c: Conversation, input: OperationInput, at: number) {
      if (input.type !== 'message' || !timedDraft.shape.text.safeParse(input.payload.text).success ||
        Object.keys(input.payload).length !== 1 || !c.state.configurationVerified || c.state.status !== 'idle') conflict();
      const row = db.prepare(`UPDATE workbench_timed_messages SET state='handed',operation_id=?,guarded=1,version=version+1
        WHERE id=? AND conversation_id=? AND version=? AND state='pending' AND due_at<=? AND deadline>? AND target=? AND body=?`)
        .run(input.id, entry.id, c.id, entry.version, at, at, target(c), input.payload.text);
      if (!row.changes) conflict();
    },
    // A negative receipt is final for this operation. Only another explicit confirmation may try again.
    settle(operation: string, status: string, c: Conversation) {
      if (status === 'rejected') db.prepare(`UPDATE workbench_timed_messages SET state='missed',reason='rejected',
        guarded=0,operation_id=NULL,version=version+1 WHERE operation_id=?`).run(operation);
      if (status === 'accepted') {
        const result = db.prepare('UPDATE workbench_timed_messages SET body=NULL WHERE operation_id=?').run(operation);
        if (result.changes) releaseGuard(c.id, c.state);
      }
    },
    releaseGuard,
    guarded() { return !!db.prepare('SELECT 1 FROM workbench_timed_messages WHERE guarded=1 LIMIT 1').get(); },
    stamp(operationId: string) {
      const row = db.prepare(`SELECT t.confirmed_at,o.created_at FROM workbench_timed_messages t
        JOIN workbench_operations o ON o.id=t.operation_id WHERE t.operation_id=?`).get(operationId);
      return row ? { confirmedAt: Number(row.confirmed_at), sentAt: Number(row.created_at) } : undefined;
    },
  };

  // The instance credential cannot attest a caller's run. Hold through restart, waiting and unknown receipts.
  function releaseGuard(id: string, state: Conversation['state']) {
    const current = ['idle','interrupted','failed'].includes(state.status) ? state.runId : null;
    if (!current && !state.terminalRunId) return;
    db.prepare(`UPDATE workbench_timed_messages SET guarded=0 WHERE guarded=1 AND conversation_id=? AND operation_id IN
      (SELECT id FROM workbench_operations WHERE conversation_id=? AND status='accepted' AND run_id IN (?,?))`)
      .run(id, id, current ?? null, state.terminalRunId ?? null);
  }
}
