import { useEffect, useMemo, useState } from 'react';
import { Bookmark, ChevronRight, PenLine, Wallet } from 'lucide-react';
import { cashFields, type HoldingRow, type NoteTarget, type ReadProblem, type Snapshot } from '../../shared/notebook.ts';
import { localDate } from '../schedule-model.ts';
import { Button } from '../ui/controls.tsx';
import { useBook } from './book.tsx';
import { DateLabel, Related, Research } from './entries.tsx';
import { amount, caption, indexSnapshot, problems, refOf, stamp, targetKey, targetLabel, whole, type Position } from './model.ts';

export function DataLine({data,problem}:{data?:Snapshot;problem?:ReadProblem}) {
  const {open} = useBook();
  return <div className="nb-line nb-meta nb-data">
    {data ? <>
      <span>{data.through ? '截至 '+data.through+' 查到' : '最近核实'} · {data.date} 快照</span>
      <span>仅列已载项目，缺项未知。同名请核对账户和原件。</span>
      <button className="nb-text" onClick={() => open({type:'file',source:refOf(data)})}>查看原件<ChevronRight size={13}/></button>
    </> : <span role="status">{problem ? problems[problem] : '正在读取快照…'}</span>}
  </div>;
}

function PositionRow({row,data}:{row:Position;data:Snapshot}) {
  const {day,related,open} = useBook();
  const {target,quantity,fields} = row;
  const entries = related(target);
  const n = entries.find(n => n.due && n.state === 'active') ?? entries[0];
  const sale = fields.find(r => r.field === '可卖');
  const primary = quantity ?? row.first;
  const show = () => open({type:'position',target,data});
  return <div className="nb-grid nb-position">
    <button className="nb-holding" onClick={show}><strong>{target.item}</strong><span>{target.account}</span></button>
    <button className="nb-quantity" onClick={show}>{quantity ? amount(quantity) : '数量未知'}
      <span>{quantity ? '可卖 '+amount(sale) : primary.field+' '+amount(primary)}</span>
      {sale && quantity && (sale.as_of !== quantity.as_of || sale.source !== quantity.source) && <span>{stamp(sale)}</span>}</button>
    <button className="nb-stamp" onClick={() => open({type:'file',source:refOf(data),line:primary.line})}>{primary.as_of}<span>{primary.carried && '沿用 · '}{primary.source}</span></button>
    {n ? <button className="nb-snippet" onClick={() => open({type:'entry',note:n})}>
      {n.bookmark && <Bookmark size={13}/>}<span><time>{localDate(new Date(n.createdAt))}</time>{caption(n)}</span>{entries.length > 1 && <small>+{entries.length-1}</small>}</button>
      : <button className="nb-jot" onClick={() => open({type:'edit',target,source:refOf(data)})}><PenLine size={13}/>记一句</button>}
    <button className="nb-go" aria-label={'查看'+targetLabel(target)} onClick={show}>{n && <DateLabel note={n} day={day}/>}<ChevronRight size={15}/></button>
  </div>;
}

export function Positions({data}:{data:Snapshot}) {
  const {held,pending} = useMemo(() => indexSnapshot(data),[data]);
  return <div className="nb-table">
    <div className="nb-grid nb-head"><span>项目 / 账户</span><span>数量 / 可卖</span><span>核实时点</span><span>留给自己的话</span><span>下次回看</span></div>
    {!held.length && <p className="nb-empty">本份快照中没有数量为正的持仓。</p>}
    {held.map(row => <PositionRow key={targetKey(row.target)} row={row} data={data}/>)}
    {!!pending.length && <><div className="nb-pending">数量待核 <small>仅有其他字段</small></div>
      {pending.map(row => <PositionRow key={targetKey(row.target)} row={row} data={data}/>)}</>}
  </div>;
}

export function Past() {
  const {call,failure,day,reload} = useBook();
  const [through,setThrough] = useState(day);
  const [data,setData] = useState<Snapshot>();
  const [problem,setProblem] = useState<ReadProblem>();
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    setData(undefined); setProblem(undefined);
    if (through) void call({action:'holdings',through},signal).then(result => {
      if (signal.aborted) return;
      if (result.result === 'holdings') setData(result.data);
      else setProblem(result.result === 'problem' ? result.reason : 'unavailable');
    },reason => { if (!signal.aborted) { failure(reason); setProblem('unavailable'); } });
    return () => controller.abort();
  },[through,call,failure,reload]);
  return <>
    <div className="nb-find"><label>查到哪一天 <input type="date" value={through} onChange={e => {
      setThrough(e.target.value);
    }}/></label></div>
    <p className="nb-sub">只显示所选日期或之前最近一份快照中的证据。无法据此列出所有买过的项目。</p>
    {through && <DataLine data={data} problem={problem}/>}
    {data?.through === through && <Positions data={data}/>}
  </>;
}

function Fields({data,rows,missing=[]}:{data:Snapshot;rows:HoldingRow[];missing?:string[]}) {
  const {open} = useBook();
  return <dl>{rows.map(r => <div key={r.line}>
    <dt>{r.item} · {r.field}</dt><dd data-cash={r.field === '可用'}>{amount(r)}</dd>
    <button onClick={() => open({type:'file',source:refOf(data),line:r.line})}>
      <small>{r.as_of}</small><small>{r.source}{r.carried && ' · 沿用'} · 第 {r.line} 行</small>
    </button>
  </div>)}{missing.filter(field => !rows.some(r => r.field === field)).map(field => <div key={field}>
    <dt>{field}</dt><dd>未知</dd><small>未列</small>
  </div>)}</dl>;
}

export function Details({target,data}:{target:NoteTarget;data?:Snapshot}) {
  const row = useMemo(() => indexSnapshot(data).positions.get(targetKey(target)),[target,data]);
  return <>
    {row && data && <div className="nb-funds"><section>
      <p className="nb-meta">{row.target.account} · {data.date} {data.through ? '历史快照' : '核实快照'}
        {row.quantity?.position === 'zero' && ' · 已清仓'}</p>
      <Fields data={data} rows={row.fields} missing={['数量','可卖']}/>
    </section></div>}
    <Related target={target} data={data}/><Research/>
  </>;
}

export function Mini({row,onClick}:{row:Position;onClick():void}) {
  return <button className="nb-mini" onClick={onClick}>
    <span><strong>{row.target.item}</strong><small>{row.target.account}</small></span><span className="nb-fill"/>
    <span className="nb-right">{row.quantity ? amount(row.quantity) : '数量待核'}<small>{stamp(row.quantity ?? row.first)}</small></span>
    <ChevronRight size={14}/>
  </button>;
}

export function Portfolio() {
  const {data,problem,index,go,related,focus,select} = useBook();
  const {accounts,funds,items} = index;
  const key = targetKey(focus);
  const current = focus.kind === 'position' ? index.positions.get(key) : undefined;
  const filter = focus.kind === 'account' ? focus.account : undefined;
  const active = items.filter(r => r.quantity?.position !== 'zero');
  const choose = (target:NoteTarget) => {
    select(target);
    document.querySelector('.nb-scroll')?.scrollTo(0,0);
  };
  const accountTargets = accounts.map(account => ({kind:'account',account} as const));
  return <div className="nb-c">
    <aside className="nb-master">
      <h3>账户与持仓</h3>
      <button aria-current={focus.kind === 'portfolio'} onClick={() => choose(whole)}>
        <Wallet size={16}/>整户<span className="nb-fill"/>{related(whole).length || ''}</button>
      {accountTargets.map(target => <section key={target.account}>
        <button aria-current={key === targetKey(target)} onClick={() => choose(target)}>{target.account}</button>
        {active.filter(p => p.target.account === target.account).map(p =>
          <button key={targetKey(p.target)} aria-current={key === targetKey(p.target)} onClick={() => choose(p.target)}>
            {p.target.item}<span className="nb-fill"/><small>{p.quantity ? amount(p.quantity) : '待核'}</small></button>)}
      </section>)}
    </aside>
    <section className="nb-focus" key={key}>
      <div className="nb-line nb-top"><h2>{focus.kind === 'portfolio' ? '整户回看' : targetLabel(focus)}</h2><span className="nb-fill"/>
        <Button size="small" onClick={() => go('reviews')}>全部回看</Button></div>
      <DataLine data={data} problem={problem}/>
      <div className="nb-mobile nb-line">
        <select aria-label="切换持仓" value={key} onChange={e => choose(active.find(p => targetKey(p.target) === e.target.value)?.target ?? whole)}>
          <option value={filter ? key : targetKey(whole)}>{filter || '整户'}</option>
          {active.map(p => <option key={targetKey(p.target)} value={targetKey(p.target)}>{targetLabel(p.target)}</option>)}
        </select>
        {focus.kind !== 'portfolio' && <Button onClick={() => choose(whole)}>整户</Button>}
      </div>
      {focus.kind === 'position' ? <>
        <button className="nb-text" onClick={() => choose(whole)}>返回整户</button>
        {!current && data && <p className="nb-sub">这份快照未列此项。</p>}
        <Details target={focus} data={current && data}/>
      </> : <>
        <div className="nb-segment">{[whole,...accountTargets].map(t => <button key={targetKey(t)} aria-pressed={key === targetKey(t)}
          onClick={() => choose(t)}>{t.kind === 'portfolio' ? '整户' : t.account}</button>)}</div>
        {data && <><div className="nb-funds">{accounts.filter(a => !filter || filter === a).map(a =>
          <section key={a}><div className="nb-line"><Wallet size={15}/><strong>{a}</strong></div>
            <Fields data={data} rows={funds.get(a)!} missing={[...cashFields]}/>
          </section>)}</div>
          <p className="nb-sub">按原件分列，各项可能重叠。未合计或预留资金。</p></>}
        <Related target={focus} data={data}/>
        {data && <section className="nb-related"><h3>持仓与待核项</h3>{active.filter(p => !filter || filter === p.target.account)
          .map(p => <Mini key={targetKey(p.target)} row={p} onClick={() => choose(p.target)}/>)}</section>}
        <Research/>
      </>}
    </section>
  </div>;
}
