import type { NotebookCommand, NotebookReply } from '../shared/notebook.ts';
import type { HoldingsSettings } from './harness-config.ts';
import type { WorkspaceRegistry } from './workspace-registry.ts';
import { readHoldings } from './holdings.ts';
import { StoreError, type WorkbenchStore } from './workbench-store.ts';

function registered(registry:WorkspaceRegistry|undefined, id:string) {
  const row = registry?.get(id);
  if (!registry || !row || row.removed) throw new StoreError('notebook_unavailable',403);
  registry.verify(row);
  return row;
}

export function reviewCounts(store:WorkbenchStore, registry:WorkspaceRegistry|undefined, today:string) {
  return store.notebook.summary(today).filter(({workspace}) => {
    try { registered(registry,workspace); return true; } catch { return false; }
  });
}

export async function notebook(store:WorkbenchStore, registry:WorkspaceRegistry|undefined, config:HoldingsSettings|undefined,
    workspace:string, input:NotebookCommand, session:()=>string|undefined):Promise<NotebookReply> {
  const principal = session();
  if (!principal) throw new StoreError('unauthenticated',401);
  const row = registered(registry,workspace);
  const enabled = config?.workspaces.includes(workspace) ?? false;
  if (input.action === 'list') return {result:'list',enabled,...store.notebook.list(workspace,input.before)};

  async function read(query:{through?:string;ref?:{date:string;base:string}}) {
    if (!config || !enabled) throw new StoreError('notebook_unavailable',403);
    const result = await readHoldings(config,row,query);
    if (session() !== principal) throw new StoreError('unauthenticated',401);
    const current = registered(registry,workspace);
    if (current.directory !== row.directory || current.identity !== row.identity) throw new StoreError('notebook_unavailable',403);
    return result;
  }
  if (input.action === 'holdings' || input.action === 'original') return read(input);
  if (!enabled && input.action === 'create' && !['none','watch'].includes(input.target.kind))
    throw new StoreError('notebook_unavailable',403);
  if (input.action === 'create' && input.source) {
    const result = await read({ref:input.source});
    if (result.result !== 'original') return result;
  }
  store.notebook.change(workspace,input);
  return {result:'saved'};
}
