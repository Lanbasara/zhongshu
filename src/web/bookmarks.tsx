import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, Bookmark, ChevronRight, FilePenLine, Plus, SquarePen, X } from 'lucide-react';
import { bookmarkReply, type BookmarkCommand, type BookmarkReply, type BookmarkSummary, type MessageAddress } from '../shared/bookmarks.ts';
import type { WorkbenchConfiguration } from '../shared/workbench.ts';
import { request, RequestError } from './workbench-client.ts';
import { Button } from './ui/controls.tsx';
import './bookmarks.css';

export type BookmarkTarget = { workspace: string; entry?:BookmarkSummary; message?: MessageAddress & {text:string} };
type Props = {
  target: BookmarkTarget; workspaces: WorkbenchConfiguration['workspaces']; csrf: string;
  close(): void; saved(): void; report(reason: unknown): void; draft(workspace: string,text: string): void;
  locate(source: MessageAddress, text: string): void;
};
type Preview = Extract<BookmarkReply,{result:'read'}>;
type View = 'list'|'create'|'detail'|'edit'|'remove';
const problems: Record<string,string> = {
  bookmark_source_changed:'来源已变化，无法带入。请重新核对原对话。',
  bookmark_source_missing:'找不到这条原话，无法带入。',
  bookmark_source_busy:'对话仍在运行，请结束后重试。',
  bookmark_source_unavailable:'来源暂时无法核实，请稍后重试。',
  bookmark_source_deleted:'原对话已删除，无法取回正文。',
  bookmark_changed:'收藏已变更，请返回列表重新打开。',
  bookmark_workspace_unavailable:'工作区不可用。',
  storage_budget_reached:'存储空间不足，请清理后重试。',
};
const timestamp = (at:number) => new Date(at).toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'short'});
const kind = {message:'原话',question:'我的问题',deleted:'原对话已删除'};
async function digest(text:string) {
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
}

export function Bookmarks(props: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [workspace,setWorkspace] = useState(props.target.workspace);
  const current = props.workspaces.find(w => w.id === workspace);
  useLayoutEffect(() => { dialog.current?.showModal(); },[]);
  return <dialog ref={dialog} className="create-dialog bookmarks" aria-labelledby="bookmarks-title" onClose={props.close}>
    <header><h2 id="bookmarks-title">{props.target.message ? '收藏原话' : '收藏'}</h2>
      <button type="button" aria-label="关闭" onClick={props.close}><X size={17}/></button></header>
    {current ? <Collection key={workspace} {...props} workspace={current} switchWorkspace={setWorkspace}/>
      : <p role="alert">工作区不可用，请重新打开。</p>}
  </dialog>;
}

function Collection({workspace,workspaces,switchWorkspace,target,csrf,close,saved,draft,locate,report}: Props & {
  workspace: Props['workspaces'][number]; switchWorkspace(id:string):void;
}) {
  const [view,setView] = useState<View>(target.message ? 'create' : 'list');
  const [entries,setEntries] = useState<BookmarkSummary[]>([]);
  const [next,setNext] = useState<number>();
  const [entry,setEntry] = useState<BookmarkSummary>();
  const [preview,setPreview] = useState<Preview>();
  const [title,setTitle] = useState('');
  const [note,setNote] = useState('');
  const [text,setText] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const pending = useRef<AbortController | undefined>(undefined);
  const createId = useRef('');
  const original = target.message;
  const native = !!original || !!entry && entry.kind !== 'question';
  const remove = native ? '取消收藏' : '删除问题';
  const identity = () => ({id:entry!.id, version:entry!.version});

  function run(input:BookmarkCommand | (() => Promise<BookmarkCommand>), done:(reply:BookmarkReply)=>void) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true); setError('');
    void (async () => {
      try {
        const body = typeof input === 'function' ? await input() : input;
        const reply = await request('/workspaces/' + encodeURIComponent(workspace.id) + '/bookmarks',bookmarkReply,
          {body,csrf,signal:controller.signal});
        if (!controller.signal.aborted) {
          pending.current = undefined; setBusy(false);
          done(reply);
        }
      } catch (reason) {
        if (controller.signal.aborted) return;
        pending.current = undefined; setBusy(false);
        if (reason instanceof RequestError && reason.status === 401) { report(reason); return; }
        const code = reason instanceof RequestError ? reason.code : '';
        if (view === 'detail') setPreview(undefined);
        setError(problems[code] ?? '未能确认结果，请重新打开收藏核对。');
      }
    })();
  }
  function list(before?:number) {
    if (before === undefined) {
      setView('list'); setEntries([]); setNext(undefined); setEntry(undefined); setPreview(undefined);
      setTitle(''); setText(''); setNote(''); createId.current = crypto.randomUUID();
    }
    run({action:'list',before},reply => {
      if (reply.result !== 'list') return;
      setEntries(old => before ? [...old,...reply.entries] : reply.entries);
      setNext(reply.next);
    });
  }
  useEffect(() => {
    createId.current = crypto.randomUUID();
    if (target.entry && target.workspace === workspace.id) read(target.entry);
    else if (!original) list();
    return () => { pending.current?.abort(); pending.current = undefined; };
  },[]);

  function read(row:BookmarkSummary, action?:'draft'|'locate') {
    if (!action) {
      setEntry(row); setView('detail'); setPreview(undefined); setError('');
      if (row.kind === 'deleted') return;
    }
    run({action:'read',id:row.id,version:row.version},reply => {
      if (reply.result !== 'read') return;
      setPreview(reply);
      if (!action) return;
      if (reply.text !== preview?.text) { setError('内容有变，请重新确认。'); return; }
      if (action === 'draft') draft(workspace.id,reply.text);
      else if (reply.source) locate(reply.source,reply.text);
    });
  }
  function save() {
    const labels = {title:title.trim(),note};
    const id = createId.current;
    if (entry) run({action:'edit',...identity(),...labels,...(native ? {} : {text})},() => list());
    else if (original) {
      const {text:body,...message} = original;
      run(async () => ({action:'bookmark',id,...labels,message,expected:await digest(body)}),saved);
    } else run({action:'create',id,...labels,text},() => list());
  }

  const source = preview?.source;
  const long = preview && preview.text.length > 16_000;
  const overLimit = !native && text.length > 16_000;
  return <fieldset disabled={busy} aria-busy={busy}>
    {view === 'list' ? <>
      <div className="bookmarks-toolbar">
        <select aria-label="收藏工作区" value={workspace.id} onChange={event => switchWorkspace(event.target.value)}>
          {workspaces.map(w => <option key={w.id} value={w.id}>{w.label}</option>)}
        </select>
        <Button onClick={() => setView('create')}><Plus size={15}/>写问题</Button>
      </div>
      <div className="bookmarks-list">
        {entries.map(row => <button key={row.id} onClick={() => read(row)}>
          {row.kind === 'question' ? <FilePenLine size={17}/> : <Bookmark size={17}/>}
          <span><strong>{row.title}</strong><small>{kind[row.kind]} · {timestamp(row.createdAt)}</small></span>
          <ChevronRight size={15}/>
        </button>)}
        {!entries.length && !busy && !error && <div className="bookmarks-empty">
          <Bookmark size={24}/><strong>留一个问题，下次接着问</strong>
          <span>在消息旁点「收藏原话」，或在这里写下问题。</span>
        </div>}
      </div>
      {next && <Button variant="quiet" onClick={() => list(next)}>更多收藏</Button>}
      {error && <Button onClick={() => list()}>刷新</Button>}
    </> : <>
      {original ? <small>{workspace.label} · 只保存出处和你的备注，原文从对话读取。</small>
        : <Button variant="quiet" size="small" onClick={() => list()}><ArrowLeft size={14}/>返回收藏</Button>}
      {view === 'create' || view === 'edit' ? <form onSubmit={event => {event.preventDefault();save();}}>
        <label>短标题<input autoFocus required maxLength={80} value={title} placeholder="下次回来时，想找什么？" onChange={e => setTitle(e.target.value)}/></label>
        {original && <div className="bookmarks-preview">{original.text}</div>}
        {!native && <label>我的问题<textarea required rows={6} value={text} aria-invalid={overLimit}
          placeholder="写下完整问题，也可以粘贴后修改" onChange={e => setText(e.target.value)}/></label>}
        {overLimit && <div role="alert">问题超过 16,000 字符，请精简后再保存。</div>}
        <label>说明（可选）<textarea rows={2} maxLength={1000} value={note} onChange={e => setNote(e.target.value)}/></label>
        <small>{native ? '原话删除或变化后，标题和说明仍会保留。' : '问题正文独立保存，不受原对话删除影响。'}</small>
        <footer><Button variant="quiet" onClick={() => original ? close() : entry ? read(entry) : list()}>取消</Button>
          <Button type="submit" variant="primary" disabled={!title.trim() || !native && (!text.trim() || overLimit)}>{entry ? '保存修改' : native ? '保存收藏' : '保存问题'}</Button></footer>
      </form> : entry && <>
        <h3>{entry.title}</h3>
        <small>{workspace.label} · {kind[entry.kind]} · {timestamp(entry.createdAt)} 收藏</small>
        {entry.note && <p className="bookmarks-note">{entry.note}</p>}
        {view === 'remove' ? <>
          <p>{native ? '将移除这条收藏和说明，原对话不受影响。' : '将删除问题正文和说明。'}依附这条收藏的记事本关联与提醒一同移除。已带入的草稿不受影响。</p>
          <footer><Button onClick={() => read(entry)}>返回</Button>
            <Button variant="danger" onClick={() => run({action:'remove',...identity()},() => list())}>确认{remove}</Button></footer>
        </> : <>
          {entry.kind === 'deleted' && <p role="status">原对话已删除，无法取回原文。</p>}
          {preview && <>
            <div className="bookmarks-preview">{preview.text}</div>
            {source && <small>{source.harness === 'codex' ? 'Codex' : 'DSH'} · {source.role === 'user' ? '你' : '助手'}
              {source.time !== null && ' · ' + timestamp(source.time)}{source.archived && ' · 已归档'}</small>}
            {long && <p role="status">全文超出草稿的 16,000 字符上限。请复制后精简为自己的问题。</p>}
          </>}
          {error && <Button onClick={() => read(entry)}>重新核对</Button>}
          <footer>
            <Button variant="quiet" onClick={() => { setError(''); setView('remove'); }}>{remove}</Button>
            <Button variant="quiet" disabled={!native && !preview} onClick={() => {
              setTitle(entry.title); setNote(entry.note); setText(native ? '' : preview!.text); setError(''); setView('edit');
            }}>编辑</Button>
            {source && <Button onClick={() => read(entry,'locate')}>回原文<ArrowUpRight size={14}/></Button>}
            <Button variant="primary" disabled={!preview || !!long} onClick={() => read(entry,'draft')}><SquarePen size={14}/>带到新对话</Button>
          </footer>
        </>}
      </>}
    </>}
    {busy && <div role="status">正在核对…</div>}
    {error && <div role="alert">{error}</div>}
  </fieldset>;
}
