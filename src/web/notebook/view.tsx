import { useState } from 'react';
import { ArrowLeft, Bookmark, History, PenLine, RefreshCw, Wallet } from 'lucide-react';
import { Button, IconButton } from '../ui/controls.tsx';
import { dayLabel } from '../schedule-model.ts';
import { BookContext, useBook, useNotebook, type Props } from './book.tsx';
import { Notes, RecordView, Research, ReviewStrip } from './entries.tsx';
import { DataLine, Mini, Past, Portfolio, Positions } from './holdings.tsx';
import { Sheets } from './sheets.tsx';
import { refOf, targetKey, version } from './model.ts';
import './notebook.css';

function Home() {
  const {day,enabled,index,data,entries,problem,open,upcoming,busy,save,go} = useBook();
  const [tab,setTab] = useState(enabled ? '持有中' : '全部笔记');
  const watching = entries.filter(n => n.target.kind === 'watch');
  return <div className="nb-paper">
    <div className="nb-line nb-top"><h2>{enabled ? '持仓与笔记' : '我的笔记'}</h2><span className="nb-fill"/>
      {enabled && <><Button onClick={() => setTab('曾持有')}><History size={15}/>按日回查</Button>
        <Button onClick={() => go('portfolio')}><Wallet size={15}/>看整户</Button></>}</div>
    {enabled && <DataLine data={data} problem={problem}/>}
    <ReviewStrip day={day} busy={busy} entries={upcoming.filter(n => n.due! <= day)}
      open={(note,date) => open({type:date ? 'date' : 'entry',note})}
      mark={n => void save({action:'reviewed',...version(n)})} all={() => go('reviews')}/>
    <div className="nb-tabs">
      {[...(enabled ? ['持有中','曾持有'] : []),'持续关注','全部笔记'].map(t =>
        <button key={t} aria-current={tab === t ? 'page' : undefined} onClick={() => setTab(t)}>{t} <small>{
          t === '持有中' ? data && index.held.length : t === '持续关注' ? watching.length || '' : t === '全部笔记' ? entries.length : ''}</small></button>)}
    </div>
    {tab === '持有中' ? data && <Positions data={data}/> : tab === '曾持有' ? <Past/>
      : <Notes key={tab} entries={tab === '持续关注' ? watching : entries} search/>}
    <Research/>
  </div>;
}

function Reviews() {
  const {day,enabled,index,data,problem,open,go,entries,upcoming} = useBook();
  const [tab,choose] = useState('待回看');
  const groups = [
    ['错过',upcoming.filter(n => n.due! < day)],['今天',upcoming.filter(n => n.due === day)],['以后',upcoming.filter(n => n.due! > day)],
  ] as const;
  return <div className="nb-paper nb-b">
    <div className="nb-line nb-top"><h2>全部回看<span>{dayLabel(day)}</span></h2><span className="nb-fill"/>
      {enabled && <Button onClick={() => go('portfolio')}><Wallet size={15}/>看整户</Button>}
    </div>
    <div className={enabled ? 'nb-b-columns' : ''}>
      <section>
        <div className="nb-tabs">{['待回看','已看过','已停止','全部笔记'].map(t =>
          <button key={t} aria-current={tab === t ? 'page' : undefined} onClick={() => choose(t)}>{t}</button>)}</div>
        {tab === '待回看' ? <div className="nb-agenda">
          {groups.map(([label,notes]) => notes.length > 0 && <section className="nb-track" key={label} data-late={label === '错过'}>
            <h3><i/>{label} <small>{notes.length}</small></h3>
            {notes.map(n => <RecordView note={n} key={n.id}/>)}
          </section>)}
          {!upcoming.length && <p className="nb-empty">没有待回看的事。需要时再设日期。</p>}
        </div> : <Notes key={tab} entries={entries.filter(n => tab === '全部笔记' || n.state === (tab === '已看过' ? 'reviewed' : 'stopped'))} search/>}
        <Research/>
      </section>
      {enabled && <aside className="nb-rail"><h3>持有中 <small>{data && index.held.length}</small></h3><DataLine data={data} problem={problem}/>
        {index.held.map(p => <Mini key={targetKey(p.target)} row={p} onClick={() => open({type:'position',target:p.target,data})}/>)}
      </aside>}
    </div>
  </div>;
}

export function NotebookPage() {
  const {space,workspaces,page,enabled,go,refresh,open,counts,error,sheets,failed,focus,data} = useBook();
  const write = (link:boolean) => {
    if (page === 'portfolio' && enabled) open({type:'edit',target:focus,link,source:data && refOf(data)});
    else open({type:'edit',target:{kind:'none'},link});
  };
  const others = counts.filter(count => count.workspace !== space.id);
  return <>
    <div className="nb-line nb-toolbar">
      {page !== 'notes' && <IconButton label="返回记事本" onClick={() => go('notes')}><ArrowLeft size={16}/></IconButton>}
      <select aria-label="记事本工作区" value={space.id} onChange={e => go(page === 'reviews' ? page : 'notes',e.target.value)}>
        {workspaces.map(w => {
          const count = counts.find(c => c.workspace === w.id);
          return <option key={w.id} value={w.id}>{w.label}{count ? ' · '+(count.today+count.late)+' 待看' : ''}</option>;
        })}
      </select>
      <IconButton label="刷新记事本" onClick={refresh}><RefreshCw size={15}/></IconButton>
      <span className="nb-fill"/>
      <Button size="small" variant="quiet" onClick={() => write(true)}><Bookmark size={14}/>关联收藏</Button>
      <Button size="small" variant="primary" onClick={() => write(false)}><PenLine size={14}/>写笔记</Button>
    </div>
    {others.length > 0 && <div className="nb-line nb-meta nb-others">
      其他工作区待回看
      {others.map(c => <button key={c.workspace} className="nb-text" onClick={() => go('reviews',c.workspace)}>
        {workspaces.find(w => w.id === c.workspace)?.label} · {c.late+c.today}</button>)}
    </div>}
    {error && !sheets.length && <p role="alert">{error}</p>}
    <div className="nb-scroll" key={page}>
      {failed ? <p role="alert">记事本暂不可用，请刷新重试。</p> : enabled === undefined ? <p className="view-status">正在读取笔记…</p>
        : page === 'reviews' ? <Reviews/> : page === 'portfolio' && enabled ? <Portfolio/> : <Home key={String(enabled)}/>}
    </div>
    {!!sheets.length && <Sheets/>}
  </>;
}

export function Notebook(props:Props) {
  const value = useNotebook(props);
  return <BookContext.Provider value={value}><div className="nb nb-view"><NotebookPage/></div></BookContext.Provider>;
}
