import { useState } from 'react';
import { ArrowUpRight, Bookmark, CalendarClock, Check, ChevronRight, Clock3, PenLine, SquarePen } from 'lucide-react';
import type { Note, NoteTarget, Snapshot } from '../../shared/notebook.ts';
import { Button } from '../ui/controls.tsx';
import { localDate } from '../schedule-model.ts';
import { useBook } from './book.tsx';
import { caption, refOf, targetLabel, version } from './model.ts';

export function DateLabel({note:n,day}:{note:Note;day:string}) {
  if (n.state !== 'active') return <span className="nb-sub">{n.state === 'reviewed' ? '已看过' : '已停止'}</span>;
  if (!n.due) return null;
  const late = n.due < day;
  const label = n.due.startsWith(day.slice(0,4)) ? n.due.slice(5) : n.due;
  return <span className="nb-due" data-when={late ? 'late' : n.due === day ? 'today' : 'later'}><Clock3 size={13}/>
    {late ? label+' 错过' : n.due === day ? '今天' : label}</span>;
}

export function ReviewStrip({day,entries,open,mark,all,busy}:{
  day:string; entries:Note[]; open(n:Note,date:boolean):void; mark(n:Note):void; all():void; busy:boolean;
}) {
  return <section className="nb-callout">
    <div className="nb-line nb-title"><CalendarClock size={16}/><h3>今天 {entries.filter(n => n.due === day).length}
      <span>错过 {entries.filter(n => n.due! < day).length}</span></h3>
      <span className="nb-fill"/><button className="nb-text" onClick={all}>全部回看<ChevronRight size={14}/></button></div>
    {entries.slice(0,3).map(n => <div className="nb-compact" key={n.id}>
      <button className="nb-compact-text" onClick={() => open(n,false)}><DateLabel note={n} day={day}/>
        <strong title={targetLabel(n.target)}>{targetLabel(n.target)}</strong><span>{caption(n)}</span></button>
      <div className="nb-actions">
        <Button size="small" disabled={busy} onClick={() => mark(n)}><Check size={14}/>看过</Button>
        <Button size="small" variant="quiet" disabled={busy} onClick={() => open(n,true)}><CalendarClock size={14}/>推迟</Button>
      </div>
    </div>)}
    {entries.length > 3 && <button className="nb-text" onClick={all}>另有 {entries.length-3} 项</button>}
    {!entries.length && <p className="nb-clear">今天没有待回看项。</p>}
  </section>;
}

export function RecordView({note:n,detail=false}:{note:Note;detail?:boolean}) {
  const {day,open,close,bookmarks,save,busy,enabled} = useBook();
  const active = n.due && n.state === 'active';
  const entry = n.bookmark;
  const show = () => open({type:'entry',note:n});
  return <article className="nb-record">
    <div className="nb-line nb-meta">
      <span className="nb-scope">{targetLabel(n.target)}</span>
      <time>{localDate(new Date(n.createdAt))}</time>
      {entry && <><Bookmark size={13}/>{entry.kind === 'question' ? '收藏问题' : entry.kind === 'message' ? '收藏原话' : '原对话已删除'}</>}
      <span className="nb-fill"/><DateLabel note={n} day={day}/>
    </div>
    {detail ? <p className="nb-body">{caption(n)}</p> : <button className="nb-body" onClick={show}>{caption(n)}</button>}
    {entry?.note && <p className="nb-sub">{entry.note}</p>}
    <div className="nb-line nb-meta">
      {n.checkDay && <span>原检验日 {n.checkDay}</span>}
      {n.due && <span>{active ? '回看' : '原回看日'} {n.due}</span>}
      {n.source && (enabled ? <button className="nb-text" onClick={() => open({type:'file',source:n.source!})}>{n.source.date} 留笔时原件</button>
        : <span>原件读取未启用</span>)}
    </div>
    <div className="nb-actions">
      {entry && <Button size="small" onClick={() => { close(true); bookmarks(entry); }}>{entry.kind === 'message' ? '查看原话' : '查看收藏'}<ArrowUpRight size={14}/></Button>}
      {active && <Button size="small" disabled={busy} onClick={() => void save({action:'reviewed',...version(n)})}><Check size={14}/>看过</Button>}
      <Button size="small" variant="quiet" onClick={() => open({type:'date',note:n})}>{active ? '推迟' : '设回看'}</Button>
      <Button size="small" variant="quiet" onClick={() => open({type:'edit',target:n.target,note:n})}>编辑</Button>
      {active && <Button size="small" variant="quiet" disabled={busy} onClick={() => void save({action:'stopped',...version(n)})}>停止跟踪</Button>}
      <Button size="small" variant="quiet" onClick={() => open({type:'remove',note:n})}>{entry ? '解除关联' : '删除'}</Button>
    </div>
  </article>;
}

export function Notes({entries,search=false}:{entries:Note[];search?:boolean}) {
  const [filter,setFilter] = useState('');
  const filtered = entries.filter(n => [caption(n),n.bookmark?.note,targetLabel(n.target),n.source?.date,n.due,n.checkDay]
    .some(s => s?.includes(filter.trim())));
  return <>
    {search && entries.length > 0 && <div className="nb-find"><input type="search" aria-label="查找笔记" placeholder="搜索笔记、对象、日期或收藏标题" value={filter} onChange={e => setFilter(e.target.value)}/></div>}
    {filtered.map(n => <RecordView note={n} key={n.id}/>)}
    {!filtered.length && <p className="nb-empty">{filter ? '没有匹配的笔记。' : '还没有记录。想记时再写。'}</p>}
  </>;
}

export function Related({target,data}:{target:NoteTarget;data?:Snapshot}) {
  const {related,open} = useBook();
  const list = related(target);
  const write = (link:boolean) => open({type:'edit',target,link,source:data && refOf(data)});
  return <section className="nb-related">
    <div className="nb-line"><h3>{target.kind === 'portfolio' ? '整户笔记' : '留下的话'} <small>{list.length}</small></h3><span className="nb-fill"/>
      <Button size="small" variant="quiet" onClick={() => write(true)}><Bookmark size={14}/>关联收藏</Button>
      <Button size="small" onClick={() => write(false)}><PenLine size={14}/>写笔记</Button></div>
    <Notes entries={list}/>
  </section>;
}

export function Research() {
  const {draft,space,bookmarks} = useBook();
  return <div className="nb-research">
    <Button onClick={() => draft()}><SquarePen size={15}/>空白新对话</Button>
    <Button variant="quiet" onClick={() => bookmarks()}>打开收藏</Button>
    <Button variant="quiet" onClick={() => draft('帮我查一下「'+space.label+'」工作区之前的讨论，')}>查历史<ArrowUpRight size={14}/></Button>
  </div>;
}
