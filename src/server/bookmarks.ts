import type { BookmarkCommand, BookmarkReply } from '../shared/bookmarks.ts';
import { failure } from './history/contract.ts';
import { resolveOriginal } from './history/bookmark.ts';
import { Scope, type Dependencies } from './history/scope.ts';
import { StoreError } from './workbench-store.ts';

async function verify(deps: Dependencies, target: Parameters<typeof resolveOriginal>[1]) {
  try { return await resolveOriginal(deps,target); }
  catch (error) {
    const code = failure(error);
    if (code === 'source_changed') throw new StoreError('bookmark_source_changed',409);
    if (code === 'source_missing') throw new StoreError('bookmark_source_missing',409);
    if (code === 'incomplete') throw new StoreError('bookmark_source_busy',409);
    throw new StoreError('bookmark_source_unavailable',409);
  }
}

export async function bookmarks(deps: Dependencies, input: BookmarkCommand): Promise<BookmarkReply> {
  const scope = new Scope(deps,'include');
  const check = () => {
    try { return scope.workspace().id; }
    catch { throw new StoreError('bookmark_workspace_unavailable',403); }
  };
  const workspace = check();
  const store = deps.store.bookmarks;
  switch (input.action) {
    case 'list': return { result:'list', ...store.list(workspace,input.before) };
    case 'read': {
      const {question,original} = store.find(workspace,input);
      if (question !== undefined) return {result:'read',text:question};
      if (!original) throw new StoreError('bookmark_source_deleted',409);
      const value = await verify(deps,{original});
      // The user may have removed this bookmark or changed its source during native I/O.
      store.find(check(),input);
      return {result:'read', text:value.text, source:{conversation:original.conversation,role:original.role,turn:original.turn,
        item:original.display,time:original.time,harness:original.harness,archived:value.archived}};
    }
    case 'bookmark': {
      const {original} = await verify(deps,input);
      store.add(check(),input,original);
      break;
    }
    case 'create': store.add(workspace,input); break;
    case 'remove': store.remove(workspace,input); break;
    case 'edit': store.edit(workspace,input); break;
  }
  return {result:'saved'};
}
