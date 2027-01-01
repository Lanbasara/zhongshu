import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlarmClock, ChevronRight, Clock3, X } from 'lucide-react';
import { z } from 'zod';
import { lateWindow, messageInstant, timedText, type MissedReason, type TimedCommand, type TimedMessage } from '../shared/timed-messages.ts';
import { zoned } from '../sichen/time.ts';
import { Button } from './ui/controls.tsx';
import { request, RequestError, type Draft } from './workbench-client.ts';
import './timed-messages.css';

export type TimedChoice = { conversation: string; id: string; text: string; entry?: TimedMessage; source?: Draft };
const missed: Record<MissedReason, string> = {
  expired: '超过五分钟，未补发', waiting: '原对话在等你答复', stopped: '上一轮已停止或失败',
  target: '原会话、工作区或权限有变化', archived: '原对话已归档', restored: '已恢复备份，需要重新确认', rejected: '原会话拒绝了发送',
};
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const zoneName = (zone: string) => zone === 'Asia/Shanghai' ? '上海时间' : zone;
const display = (at: number, timeZone: string) => new Intl.DateTimeFormat('zh-CN', {
  timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(at);
const shortDay = (at: number, timeZone: string, now: number) => {
  const date = zoned(at, timeZone);
  const days = (Date.parse(date.date) - Date.parse(zoned(now, timeZone).date)) / 86400000;
  return days === 0 ? '今天 ' + date.time : days === 1 ? '明天 ' + date.time : display(at, timeZone);
};
export function timedLabel(item: TimedMessage, now: number) {
  switch (item.state) {
    case 'proposal': return '助手代拟 · 待确认';
    case 'pending': return now < item.dueAt ? '待发送' : now < item.dueAt + lateWindow ? '到点 · 等候发送' : '等待核对';
    case 'missed': return '已错过';
    case 'sending': return '发送中';
    case 'unknown': return '回执待核实';
    case 'sent': return '已发送';
  }
}

export function TimedStrip({ entries, select }: { entries: TimedMessage[]; select(entry: TimedMessage): void }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  return <div className="timed-strip" role="region" aria-label="本对话定时消息">
    {entries.map(item => {
      const locked = item.state === 'unknown' || item.state === 'sending';
      const action = item.state === 'proposal' ? '查看草稿' : item.state === 'missed' ? '重新安排' : '修改或取消';
      const hint = [timedLabel(item, now), item.reason && missed[item.reason], item.timeZone !== localZone() && zoneName(item.timeZone)].filter(Boolean).join(' · ');
      return <button key={item.id} type="button" onClick={() => select(item)} disabled={locked} data-state={item.state}>
        <Clock3 size={14} aria-hidden="true"/><span>{shortDay(item.dueAt, item.timeZone, now)}</span>
        <span title={hint}>{hint}</span><span className="timed-excerpt">{item.text}</span>
        {!locked && <span className="timed-action">{action}<ChevronRight size={13}/></span>}
      </button>;
    })}
  </div>;
}

const failures: Record<string, string> = {
  timed_message_changed: '这条消息已更新或开始发送。请返回原对话核对。',
  timed_message_limit: '待处理的消息较多，请先清理已错过的消息。',
  timed_message_past: '请选一个将来的时间。',
  conversation_not_ready: '暂时无法核实原对话，请稍后再试。',
};
type Props = {
  choice: TimedChoice; csrf: string; title: string; available: boolean;
  close(): void; finish(title?: string): void; report(reason: unknown): void;
};
export function TimedDialog({ choice, title, csrf, available, close, finish, report }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { entry, id, conversation } = choice;
  const zone = entry?.timeZone ?? localZone();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const [local, setLocal] = useState(() => zoned(entry?.dueAt ?? Math.ceil((now + 30 * 60000) / 60000) * 60000, zone));
  const [text, setText] = useState(choice.text);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const live = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    const node = dialog.current!;
    node.showModal();
    return () => { live.current = false; node.close(); };
  }, []);
  const dueAt = messageInstant(local.date, local.time, zone);
  const problem = !available ? '请等原对话和权限核实后再确认。'
    : !timedText.safeParse(text).success ? '请输入一条纯文字消息，不含命令，最多 16,000 字符。'
    : dueAt === null ? '请选择有效且不重复的当地时间。'
    : dueAt <= now ? '请选择将来的时间。' : '';
  async function change(body: TimedCommand) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await request(`/conversations/${conversation}/timed-messages`, z.object({ ok: z.literal(true) }), { csrf, body });
      if (!live.current) return;
      finish(body.action === 'cancel' ? entry?.state === 'pending' ? '已取消定时发送' : '已移除' : '已预约 · ' + display(body.dueAt, body.timeZone));
    } catch (reason) {
      if (!live.current) return;
      if (reason instanceof RequestError && reason.status === 401) report(reason);
      const failure = reason instanceof RequestError ? failures[reason.code] : undefined;
      setError(failure ?? '未能核对结果，请先回原对话查看。');
      finish();
    } finally { if (live.current) setBusy(false); }
  }
  const editing = entry?.state === 'pending';
  return <dialog className="file-picker timed-dialog" aria-labelledby="timed-heading" ref={dialog}
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header><h2 id="timed-heading"><AlarmClock size={18}/>{entry?.state === 'proposal' ? '助手代拟 · 待确认' : editing ? '修改定时消息' : '定时发送'}</h2>
      <button type="button" aria-label="关闭" disabled={busy} onClick={close}><X size={17}/></button></header>
    <p className="timed-target">本对话 · 仅一次<span>{title}</span></p>
    {entry?.reason && <p className="timed-warn">已错过 {display(entry.dueAt, zone)} · {missed[entry.reason]}</p>}
    {editing && <p className="timed-original">原定 {display(entry.dueAt, zone)} · {zoneName(zone)}。保存前原预约仍有效。</p>}
    <div className="timed-when">
      <label>日期<input type="date" required disabled={busy} value={local.date} onChange={e => { setError(''); setLocal({ ...local, date: e.target.value }); }}/></label>
      <label>时间<input type="time" required disabled={busy} value={local.time} onChange={e => { setError(''); setLocal({ ...local, time: e.target.value }); }}/></label>
    </div>
    <div className="timed-quick">
      <span>{zoneName(zone)}</span>
      <Button size="small" variant="quiet" disabled={busy} onClick={() => { setError(''); setLocal(zoned(Math.ceil((Date.now() + 30 * 60000) / 60000) * 60000, zone)); }}>30 分钟后</Button>
      <Button size="small" variant="quiet" disabled={busy} onClick={() => { setError(''); setLocal({ ...local, date: new Date(Date.parse(zoned(Date.now(), zone).date) + 86400000).toISOString().slice(0,10), time: '09:00' }); }}>明天 09:00</Button>
    </div>
    <label>待发原话<textarea rows={4} maxLength={16000} placeholder="到点在这里发什么？" value={text} disabled={busy} onChange={e => { setError(''); setText(e.target.value); }}/></label>
    <p className="timed-help">{dueAt !== null && !problem && <strong>{shortDay(dueAt, zone, now)} · {zoneName(zone)}<br/></strong>}
      按原文发到这段对话。可以关页，也可以继续聊。忙碌或离线时最多等 5 分钟，错过后不会补发。</p>
    {(error || (problem && !!text.trim())) && <p className="timed-warn" role="alert">{error || problem}</p>}
    <footer>
      {entry && <Button className="timed-cancel" variant="quiet" disabled={busy}
        onClick={() => void change({ action: 'cancel', id, version: entry.version })}>{editing ? '取消发送' : '移除'}</Button>}
      <Button variant="quiet" onClick={close} disabled={busy}>返回</Button>
      <Button variant="primary" disabled={busy || !!problem}
        onClick={() => { if (!problem && dueAt !== null) void change({ action: 'confirm', id, version: entry?.version ?? 0, dueAt, timeZone: zone, text }); }}>
        {editing ? '保存修改' : '确认定时发送'}</Button>
    </footer>
  </dialog>;
}
