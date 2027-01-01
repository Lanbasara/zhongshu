import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { WorkbenchConfiguration } from '../../shared/workbench.ts';
import type { BookmarkSummary } from '../../shared/bookmarks.ts';
import { notebookReply, reviewSummary, type NotebookCommand, type Note, type NoteTarget, type ReviewSummary,
  type Snapshot, type SnapshotRef, type ReadProblem } from '../../shared/notebook.ts';
import { request, RequestError } from '../workbench-client.ts';
import { localDate } from '../schedule-model.ts';
import { indexSnapshot, problems, reminders, targetKey } from './model.ts';

export type Page = 'notes'|'reviews'|'portfolio';
type Spaces = WorkbenchConfiguration['workspaces'];
export type Props = {
  space:Spaces[number]; workspaces:Spaces; csrf:string; page:Page; counts:ReviewSummary; day:string;
  reload:number; refresh():void; report(reason:unknown):void;
  go(page:Page,workspace?:string):void; draft(text?:string):void; bookmarks(entry?:BookmarkSummary):void;
};
export type Sheet =
  | {type:'edit'; note?:Note; target:NoteTarget; link?:boolean; source?:SnapshotRef}
  | {type:'position'; target:NoteTarget; data?:Snapshot}
  | {type:'file'; source:SnapshotRef; line?:number}
  | {type:'entry'|'date'|'remove'; note:Note};
const today = () => localDate(new Date());
export function useReviews(csrf:string,spaces:Spaces|undefined,report:Props['report']) {
  const [day,setDay] = useState(today);
  const [reload,bump] = useState(0);
  const [counts,setCounts] = useState<ReviewSummary>([]);
  const [failed,setFailed] = useState(false);
  const refresh = useCallback(() => { setDay(today()); bump(n => n+1); },[]);
  useEffect(() => {
    const resume = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange',resume);
    const timer = setInterval(() => { if (!document.hidden && today() !== day) refresh(); },60_000);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange',resume); };
  },[refresh,day]);
  const ids = spaces?.map(w => w.id).join(',');
  useEffect(() => {
    if (!ids) { setCounts([]); return; }
    const controller = new AbortController();
    void request('/review-counts',reviewSummary,{csrf,body:{today:day},signal:controller.signal}).then(value => {
      if (!controller.signal.aborted) { setCounts(value); setFailed(false); }
    },reason => {
      if (controller.signal.aborted) return;
      setCounts([]); setFailed(true);
      if (reason instanceof RequestError && reason.status === 401) report(reason);
    });
    return () => controller.abort();
  },[csrf,day,ids,reload,report]);
  const late = counts.reduce((sum,c) => sum+c.late,0);
  const due = counts.reduce((sum,c) => sum+c.today,0);
  return {counts,late,due,failed,refresh,day,reload};
}

export function useNotebook(props:Props) {
  const {space,csrf,report,reload,refresh} = props;
  const [focus,select] = useState<NoteTarget>({kind:'portfolio'});
  useEffect(() => { select({kind:'portfolio'}); setSheets([]); setError(''); },[props.page]);
  const [entries,setEntries] = useState<Note[]>([]);
  const [enabled,setEnabled] = useState<boolean>();
  const [failed,setFailed] = useState(false);
  const [data,setData] = useState<Snapshot>();
  const [problem,setProblem] = useState<ReadProblem>();
  const [sheets,setSheets] = useState<Sheet[]>([]);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const pending = useRef<AbortController|undefined>(undefined);
  const call = useCallback((body:NotebookCommand,signal:AbortSignal) =>
    request('/workspaces/'+encodeURIComponent(space.id)+'/notebook',notebookReply,{body,csrf,signal}),[space.id,csrf]);
  const failure = useCallback((reason:unknown) => {
    if (reason instanceof RequestError && reason.status === 401) report(reason);
  },[report]);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    setData(undefined); setProblem(undefined); setFailed(false);
    void (async () => {
      const next:Note[] = [];
      let before:number|undefined;
      do {
        const result = await call({action:'list',before},signal);
        if (signal.aborted || result.result !== 'list') return;
        next.push(...result.entries);
        before = result.next;
        if (before) continue;
        setEntries(next); setEnabled(result.enabled);
        if (result.enabled) {
          try {
            const answer = await call({action:'holdings'},signal);
            if (signal.aborted) return;
            if (answer.result === 'holdings') setData(answer.data);
            else setProblem(answer.result === 'problem' ? answer.reason : 'unavailable');
          } catch (reason) { if (!signal.aborted) { failure(reason); setProblem('unavailable'); } }
        }
      } while (before);
    })().catch(reason => {
      if (!signal.aborted) { setEntries([]); setEnabled(undefined); setFailed(true); failure(reason); }
    });
    return () => controller.abort();
  },[reload,call,failure]);
  useEffect(() => () => pending.current?.abort(),[]);
  function open(sheet:Sheet) { setError(''); setSheets(stack => [...stack,sheet]); }
  function close(all = false) {
    if (pending.current) return;
    setError(''); setSheets(stack => all ? [] : stack.slice(0,-1));
  }
  async function save(input:NotebookCommand) {
    if (pending.current) return;
    const controller = pending.current = new AbortController();
    setBusy(true); setError('');
    try {
      const result = await call(input,controller.signal);
      if (controller.signal.aborted) return;
      if (result.result === 'problem') { setError(problems[result.reason]+' 可取消附上原件后再保存。'); return; }
      if (result.result !== 'saved') throw new Error();
      setSheets(stack => stack.filter(s => s.type === 'position'));
      refresh();
    } catch (reason) {
      if (controller.signal.aborted) return;
      failure(reason);
      const code = reason instanceof RequestError ? reason.code : '';
      setError(code === 'notebook_changed' ? '记录已变化或收藏已关联，请刷新后核对。'
        : code === 'storage_budget_reached' ? '存储空间不足，请清理后重试。' : '未能确认保存结果，请刷新核对。');
    } finally {
      pending.current = undefined; setBusy(false);
    }
  }
  const index = useMemo(() => indexSnapshot(data),[data]);
  const byTarget = useMemo(() => {
    const map = new Map<string,Note[]>();
    for (const n of entries) {
      const key = targetKey(n.target);
      if (!map.has(key)) map.set(key,[]);
      map.get(key)!.push(n);
    }
    return map;
  },[entries]);
  const upcoming = useMemo(() => reminders(entries),[entries]);
  return {...props,focus,select,call,failure,entries,enabled,failed,data,problem,index,upcoming,sheets,open,close,error,busy,save,
    related:(target:NoteTarget) => byTarget.get(targetKey(target)) ?? []};
}
export type Book = ReturnType<typeof useNotebook>;
export const BookContext = createContext<Book|null>(null);
export function useBook() {
  const book = useContext(BookContext);
  if (!book) throw new Error('Missing notebook');
  return book;
}
