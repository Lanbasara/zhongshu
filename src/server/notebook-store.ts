import type { DatabaseSync } from 'node:sqlite';
import type { NotebookCommand, Note, ReviewSummary } from '../shared/notebook.ts';
import type { StorageAccounting } from './storage.ts';
import { StoreError } from './workbench-store.ts';

type Change = Exclude<NotebookCommand,{action:'list'|'original'|'holdings'}>;
const conflict = () => new StoreError('notebook_changed',409);

export function createNotebookStore(db:DatabaseSync, accounting:StorageAccounting, now:()=>number) {
  function insert(workspace:string, input:Extract<Change,{action:'create'}>) {
    const content = input.content;
    const bookmark = 'bookmark' in content ? content.bookmark : undefined;
    if (bookmark && !db.prepare('SELECT 1 FROM workbench_bookmarks WHERE workspace_id=? AND id=? AND version=?')
      .get(workspace,bookmark.id,bookmark.version)) throw conflict();
    const target = JSON.stringify(input.target);
    const source = input.source ? JSON.stringify(input.source) : null;
    const text = 'text' in content ? content.text : null;
    accounting.assertRoom(Buffer.byteLength(target + (source ?? '') + (text ?? '')) + 1);
    return db.prepare(`INSERT INTO workbench_notebook
      (id,workspace_id,created_at,text,bookmark_id,target_json,source_json,due,check_day)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(input.id,workspace,now(),text,bookmark?.id ?? null,target,source,input.due,input.checkDay);
  }

  function update(workspace:string, input:Exclude<Change,{action:'create'}>) {
    const key = [workspace,input.id,input.version] as const;
    const old = db.prepare(`SELECT n.bookmark_id, b.version, n.due, n.state FROM workbench_notebook n
      LEFT JOIN workbench_bookmarks b ON n.bookmark_id=b.id AND n.workspace_id=b.workspace_id
      WHERE n.workspace_id=? AND n.id=? AND n.version=?`).get(...key);
    if (!old || old.version !== (input.bookmarkVersion ?? null)) throw conflict();
    switch (input.action) {
      case 'remove':
        return db.prepare('DELETE FROM workbench_notebook WHERE workspace_id=? AND id=? AND version=?').run(...key);
      case 'edit':
        if ((old.bookmark_id === null) !== (input.text !== undefined)) throw conflict();
        return db.prepare(`UPDATE workbench_notebook SET text=?,target_json=?,due=?,check_day=?,state=?,version=version+1
          WHERE workspace_id=? AND id=? AND version=?`)
          .run(input.text ?? null,JSON.stringify(input.target),input.due,input.checkDay,
            input.due === old.due ? old.state! : 'active',...key);
      case 'reschedule':
        return db.prepare(`UPDATE workbench_notebook SET due=?,state='active',version=version+1
          WHERE workspace_id=? AND id=? AND version=?`).run(input.due,...key);
      case 'reviewed':
      case 'stopped':
        if (!old.due || old.state !== 'active') throw conflict();
        return db.prepare('UPDATE workbench_notebook SET state=?,version=version+1 WHERE workspace_id=? AND id=? AND version=?')
          .run(input.action,...key);
    }
  }

  return {
    change(workspace:string, input:Change) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous = accounting.used();
        const result = input.action === 'create' ? insert(workspace,input) : update(workspace,input);
        if (!result.changes) throw conflict();
        if (accounting.used() > previous) accounting.assertRoom();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    summary(today:string):ReviewSummary {
      return db.prepare(`SELECT workspace_id AS workspace, SUM(due<?) AS late, SUM(due=?) AS today
        FROM workbench_notebook WHERE state='active' AND due<=? GROUP BY workspace_id`).all(today,today,today) as ReviewSummary;
    },
    list(workspace:string, before = Number.MAX_SAFE_INTEGER) {
      const rows = db.prepare(`SELECT n.*, b.title,b.note,b.created_at AS saved,b.version AS revision,
        CASE WHEN b.question IS NOT NULL THEN 'question' WHEN b.source_json IS NULL THEN 'deleted' ELSE 'message' END AS kind
        FROM workbench_notebook n LEFT JOIN workbench_bookmarks b ON n.bookmark_id=b.id AND n.workspace_id=b.workspace_id
        WHERE n.workspace_id=? AND n.seq<? ORDER BY n.seq DESC LIMIT 61`).all(workspace,before);
      const entries:Note[] = rows.slice(0,60).map(row => ({
        id:String(row.id),version:Number(row.version),createdAt:Number(row.created_at),
        target:JSON.parse(String(row.target_json)),source:row.source_json ? JSON.parse(String(row.source_json)) : undefined,
        state:row.state as Note['state'],due:row.due as string|null,checkDay:row.check_day as string|null,
        ...(row.bookmark_id ? {bookmark:{id:String(row.bookmark_id),version:Number(row.revision),createdAt:Number(row.saved),
          kind:row.kind as NonNullable<Note['bookmark']>['kind'],title:String(row.title),note:String(row.note)}} : {text:String(row.text)}),
      }));
      return { entries, next:rows.length > 60 ? Number(rows[59]!.seq) : undefined };
    },
  };
}
