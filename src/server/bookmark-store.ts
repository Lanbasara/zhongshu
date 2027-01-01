import type { DatabaseSync } from 'node:sqlite';
import type { BookmarkCommand, BookmarkSummary } from '../shared/bookmarks.ts';
import { originalSchema, type Original } from './history/bookmark.ts';
import type { StorageAccounting } from './storage.ts';
import { StoreError } from './workbench-store.ts';

type Identity = Pick<BookmarkSummary,'id'|'version'>;
const conflict = () => new StoreError('bookmark_changed',409);

export function createBookmarkStore(db: DatabaseSync, accounting: StorageAccounting, now: () => number) {
  function find(workspace: string, entry: Identity) {
    const row = db.prepare('SELECT question, source_json, conversation_id FROM workbench_bookmarks WHERE workspace_id=? AND id=? AND version=?')
      .get(workspace,entry.id,entry.version);
    if (!row) throw conflict();
    const original = row.source_json === null ? undefined : originalSchema.parse(JSON.parse(String(row.source_json)));
    if (original && (original.workspace !== workspace || original.conversation !== row.conversation_id)) throw conflict();
    return { original, question: row.question === null ? undefined : String(row.question) };
  }
  function write(change: () => number | bigint) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = accounting.used();
      if (!change()) throw conflict();
      if (accounting.used() > previous) accounting.assertRoom();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    find,
    list(workspace: string, before = Number.MAX_SAFE_INTEGER) {
      const rows = db.prepare(`SELECT seq,id,title,note,created_at,version,
        CASE WHEN question IS NOT NULL THEN 'question' WHEN source_json IS NULL THEN 'deleted' ELSE 'message' END AS kind
        FROM workbench_bookmarks WHERE workspace_id=? AND seq<? ORDER BY seq DESC LIMIT 31`).all(workspace,before);
      const entries = rows.slice(0,30).map(row => ({ id:String(row.id), version:Number(row.version), title:String(row.title),
        note:String(row.note), createdAt:Number(row.created_at), kind:row.kind as BookmarkSummary['kind'] }));
      return { entries, next:rows.length > 30 ? Number(rows[29]!.seq) : undefined };
    },
    add(workspace: string, input: Extract<BookmarkCommand,{action:'create'|'bookmark'}>, original?: Original) {
      if (input.action === 'bookmark' && (!original || original.workspace !== workspace)) throw conflict();
      const source = original ? JSON.stringify(original) : null;
      const question = input.action === 'create' ? input.text : null;
      accounting.assertRoom(Buffer.byteLength(input.title + input.note + (source ?? question ?? '')) + 1);
      write(() => db.prepare(`INSERT INTO workbench_bookmarks
        (id,workspace_id,title,note,created_at,question,conversation_id,source_json)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
        .run(input.id,workspace,input.title,input.note,now(),question,original?.conversation ?? null,source).changes);
    },
    edit(workspace: string, input: Extract<BookmarkCommand,{action:'edit'}>) {
      const old = find(workspace,input);
      if ((old.question === undefined) !== (input.text === undefined)) throw conflict();
      write(() => db.prepare(`UPDATE workbench_bookmarks SET title=?,note=?,question=?,version=version+1
        WHERE workspace_id=? AND id=? AND version=?`).run(input.title,input.note,input.text ?? null,workspace,input.id,input.version).changes);
    },
    remove(workspace: string, input: Identity) {
      if (!db.prepare('DELETE FROM workbench_bookmarks WHERE workspace_id=? AND id=? AND version=?')
        .run(workspace,input.id,input.version).changes) throw conflict();
    },
  };
}
