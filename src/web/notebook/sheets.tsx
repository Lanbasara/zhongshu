import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { bookmarkReply, type BookmarkSummary } from '../../shared/bookmarks.ts';
import type { Note, NoteTarget } from '../../shared/notebook.ts';
import { Button } from '../ui/controls.tsx';
import { addDays } from '../schedule-model.ts';
import { request } from '../workbench-client.ts';
import { useBook, type Sheet } from './book.tsx';
import { caption, problems, refOf, targetKey, targetLabel, version, whole } from './model.ts';
import { RecordView, Research } from './entries.tsx';
import { Details } from './holdings.tsx';

function PickBookmark({value,select}:{value?:BookmarkSummary;select(value?:BookmarkSummary):void}) {
  const {entries,space,csrf,failure} = useBook();
  const [options,setOptions] = useState<BookmarkSummary[]>([]);
  const [before,setBefore] = useState<number>();
  const [next,setNext] = useState<number>();
  const [message,setMessage] = useState('正在读取收藏…');
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    void request('/workspaces/'+encodeURIComponent(space.id)+'/bookmarks',bookmarkReply,
      {csrf,signal,body:{action:'list',before}}).then(result => {
      if (signal.aborted || result.result !== 'list') return;
      setOptions(old => before ? [...old,...result.entries] : result.entries);
      setNext(result.next);
      setMessage(!before && !result.entries.length ? '还没有收藏。可从侧栏收藏写问题，或在对话中收藏原话。' : '');
    },reason => { if (!signal.aborted) { setMessage('无法读取收藏。'); failure(reason); } });
    return () => controller.abort();
  },[space.id,csrf,before,failure]);
  const linked = new Set(entries.map(n => n.bookmark?.id));
  return <div><label>选择收藏<select required value={value?.id ?? ''} onChange={e => select(options.find(b => b.id === e.target.value))}>
    <option value="">请选择</option>
    {options.map(b => <option key={b.id} value={b.id} disabled={linked.has(b.id) || b.kind === 'deleted'}>
      {b.title}{linked.has(b.id) ? '（已关联）' : b.kind === 'deleted' ? '（已删源）' : ''}</option>)}
  </select></label>
    {next && <Button onClick={() => { setBefore(next); setNext(undefined); }}>更多收藏</Button>}
    <p className="nb-sub">{message || '每条收藏可关联一次。删除收藏会同时移除关联和提醒。'}</p>
  </div>;
}

function Editor({sheet}:{sheet:Extract<Sheet,{type:'edit'}>}) {
  const {index,enabled,close,save,busy,data} = useBook();
  const {note,link} = sheet;
  const [id] = useState(() => crypto.randomUUID());
  const [text,setText] = useState(note?.text ?? '');
  const overLimit = text.length > 16_000;
  const [target,pick] = useState(sheet.target);
  const [bookmark,select] = useState<BookmarkSummary>();
  const [due,setDue] = useState(note?.due ?? '');
  const [check,setCheck] = useState(note?.checkDay ?? '');
  const [attach,toggle] = useState(true);
  const targets:NoteTarget[] = [{kind:'none'},{kind:'watch',name:''}];
  if (enabled) targets.push(whole,...index.accounts.map(account => ({kind:'account',account} as const)),...index.items.map(p => p.target));
  const key = (t:NoteTarget) => t.kind === 'watch' ? 'watch' : targetKey(t);
  if (!targets.some(t => key(t) === key(sheet.target))) targets.push(sheet.target);
  const source = !note && !['none','watch'].includes(target.kind) ?
    sheet.source && key(sheet.target) === key(target) ? sheet.source : data && refOf(data) : undefined;
  function submit() {
    const fields = {target,due:due || null,checkDay:check || null};
    if (note) void save({action:'edit',...version(note),...fields,text:note.bookmark ? undefined : text});
    else void save({action:'create',id,...fields,source:attach ? source : undefined,
      content:bookmark ? {bookmark:{id:bookmark.id,version:bookmark.version}} : {text}});
  }
  return <form className="nb-form" onSubmit={e => { e.preventDefault(); submit(); }}>
    {link ? <PickBookmark value={bookmark} select={select}/> : note?.bookmark ? <strong>{note.bookmark.title}</strong>
      : <label>留给自己的话<textarea autoFocus required rows={5} aria-invalid={overLimit} value={text} onChange={e => setText(e.target.value)}
        placeholder="下次回来想核实什么？"/></label>}
    {overLimit && <p role="alert">笔记超过 16,000 字符，请精简后再保存。</p>}
    <label>关联到<select value={key(target)} onChange={e => pick(targets.find(t => key(t) === e.target.value)!)}>
      {targets.map(t => <option key={key(t)} value={key(t)}>{t.kind === 'watch' ? '持续关注…' : targetLabel(t)}</option>)}
    </select></label>
    {target.kind === 'watch' && <label>关注对象<input required maxLength={100} value={target.name} onChange={e => pick({kind:'watch',name:e.target.value})}/></label>}
    {source && <label className="nb-check"><input type="checkbox" checked={attach} onChange={e => toggle(e.target.checked)}/>附上 {source.date} 的原件位置</label>}
    {note?.source && <p className="nb-sub">改关联仍保留 {note.source.date} 的原始出处。</p>}
    <div className="nb-dates">
      <label>下次回看（可选）<input type="date" value={due} onChange={e => setDue(e.target.value)}/></label>
      <label>原检验日（可选）<input type="date" value={check} onChange={e => setCheck(e.target.value)}/></label>
    </div>
    <p className="nb-sub">到日打开中书时提示。推迟回看不改检验日。</p>
    <footer className="nb-controls"><Button variant="quiet" onClick={() => close()}>取消</Button>
      <Button type="submit" variant="primary" disabled={overLimit || busy || (target.kind === 'watch' && !target.name.trim()) ||
        (link ? !bookmark : !note?.bookmark && !text.trim())}>{note ? '保存修改' : link ? '确认关联' : '保存笔记'}</Button></footer>
  </form>;
}

function Reschedule({note}:{note:Note}) {
  const {day,save,close,busy} = useBook();
  const start = note.state === 'active' && note.due && note.due > day ? note.due : day;
  const [date,update] = useState(addDays(start,1));
  return <form className="nb-form" onSubmit={e => { e.preventDefault(); void save({action:'reschedule',...version(note),due:date}); }}>
    <p className="nb-body">{caption(note)}</p>
    <label>下次回看<input type="date" value={date} required onChange={e => update(e.target.value)}/></label>
    <div className="nb-quick">{[1,3,7].map(n => <Button key={n} aria-pressed={date === addDays(start,n)}
      onClick={() => update(addDays(start,n))}>推迟 {n} 天</Button>)}</div>
    {note.checkDay && <p className="nb-sub">原检验日仍为 {note.checkDay}</p>}
    <footer className="nb-controls"><Button variant="quiet" onClick={() => close()}>取消</Button>
      <Button type="submit" variant="primary" disabled={busy || !date}>确认日期</Button></footer>
  </form>;
}

function Original({sheet}:{sheet:Extract<Sheet,{type:'file'}>}) {
  const {call,failure} = useBook();
  const [text,setText] = useState('');
  const [message,setMessage] = useState('正在复核原件…');
  const line = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    void call({action:'original',ref:sheet.source},signal).then(result => {
      if (signal.aborted) return;
      if (result.result === 'original') setText(result.text);
      else setMessage(result.result === 'problem' ? problems[result.reason] : problems.unavailable);
    },reason => { if (!signal.aborted) { failure(reason); setMessage(problems.unavailable); } });
    return () => controller.abort();
  },[call,sheet.source,failure]);
  useLayoutEffect(() => { line.current?.scrollIntoView({block:'center'}); },[text]);
  return <div className="nb-file"><code>holdings/{sheet.source.date}/portfolio.md</code>
    {text ? text.split('\n').map((row,i) => <div className="nb-source-row" key={i} data-highlight={sheet.line === i+1}
      ref={sheet.line === i+1 ? line : undefined}><small>{i+1}</small><code>{row}</code></div>) : <p role="status">{message}</p>}
  </div>;
}

export function Sheets() {
  const {sheets,close,busy,save,error,data} = useBook();
  const ref = useRef<HTMLDialogElement>(null);
  const sheet = sheets.at(-1)!;
  const title = sheet.type === 'edit' ? sheet.note ? '编辑记录' : sheet.link ? '关联收藏' : '写笔记'
    : sheet.type === 'position' ? targetLabel(sheet.target) : sheet.type === 'file' ? '核对原件'
    : sheet.type === 'date' ? '设置回看日期' : sheet.type === 'remove' ? '移除记录' : '笔记详情';
  useLayoutEffect(() => { ref.current?.showModal(); },[]);
  return <dialog ref={ref} className="nb nb-sheet" aria-labelledby="nb-title" onCancel={e => { e.preventDefault(); close(); }}>
    <header className="nb-sheet-head">
      {sheets.length > 1 && <button aria-label="返回" onClick={() => close()}><ArrowLeft size={17}/></button>}
      <h2 id="nb-title">{title}</h2><span className="nb-fill"/>
      <button aria-label="关闭" onClick={() => close(true)}><X size={17}/></button>
    </header>
    <div className="nb-sheet-scroll" key={sheets.length}>
      <fieldset disabled={busy}>
        {sheet.type === 'edit' ? <Editor sheet={sheet}/>
          : sheet.type === 'file' ? <Original sheet={sheet}/>
          : sheet.type === 'position' ? <Details target={sheet.target} data={sheet.data?.through ? sheet.data : data}/>
          : sheet.type === 'entry' ? <><RecordView note={sheet.note} detail/><Research/></>
          : sheet.type === 'date' ? <Reschedule note={sheet.note}/>
          : <div className="nb-form"><p>{sheet.note.bookmark ? '解除关联和提醒，收藏仍保留。' : '将删除这条笔记和提醒。'}已带入的草稿不受影响。</p>
            <p className="nb-body">{caption(sheet.note)}</p>
            <footer className="nb-controls"><Button onClick={() => close()}>取消</Button>
              <Button variant="danger" onClick={() => void save({action:'remove',...version(sheet.note)})}>{sheet.note.bookmark ? '确认解除' : '确认删除'}</Button></footer></div>}
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </div>
  </dialog>;
}
