import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, Bookmark, ChevronRight, X } from 'lucide-react';
import { bookmarksSchema, bookmarkReceiptSchema, bookmarkTextSchema, type Bookmark as Entry, type SaveBookmark } from '../shared/bookmarks.ts';
import type { WorkbenchConfiguration } from '../shared/workbench.ts';
import { Button } from './ui/controls.tsx';
import { request, RequestError } from './workbench-client.ts';
import './bookmarks.css';

export type BookmarkTarget = 'list' | {
  conversationId: string; title: string; workspaceId: string; message: Omit<SaveBookmark, 'label'>;
};

type Props = {
  target: BookmarkTarget; workspaces: WorkbenchConfiguration['workspaces']; csrf: string;
  schedule?(text: string): void;
  close(): void; saved(): void; report(reason: unknown): void;
  original(id: string, turn?: string): void; carry(workspaceId: string, text: string): boolean;
};

const author = (role: Entry['role']) => role === 'user' ? '我的消息' : '助手回复';
const failure = (reason: unknown) => {
  if (reason instanceof RequestError) {
    if (reason.code === 'bookmark_changed') return '原消息已变化或找不到了。请打开原对话核对。';
    if (reason.code === 'bookmark_missing') return '记录已移除。请重新打开列表。';
    if (reason.code === 'bookmark_unavailable') return '暂时读不到这条消息。可以稍后重试，或到原对话查看。';
  }
  return '未能核对结果，请重新打开列表确认。';
};

/** A bookmark is a link. Only the person opening a link asks for that message's text. */
export function Bookmarks({ target, workspaces, csrf, close, saved, report, original, carry, schedule }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [label, setLabel] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [page, setPage] = useState<string>();
  const [selected, setSelected] = useState<Entry>();
  const [preview, setPreview] = useState<{ id: string; text: string }>();
  const [busy, setBusy] = useState(target === 'list');
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const lifetime = useRef<AbortController>(undefined);
  useLayoutEffect(() => {
    const controller = lifetime.current = new AbortController();
    dialog.current?.showModal();
    return () => { controller.abort(); };
  }, []);
  const candidate = target === 'list' ? undefined : target;
  const entry = candidate ?? selected;
  const workspace = (id: string) => workspaces.find(w => w.id === id)?.label;
  const text = candidate?.message.text ?? (selected && preview?.id === selected.id ? preview.text : undefined);
  const oversized = !!text && text.length > 16_000;
  const showError = (reason: unknown) => {
    if (reason instanceof RequestError && reason.status === 401) report(reason);
    else setError(failure(reason));
  };

  useEffect(() => {
    if (target !== 'list' || selected) return;
    const controller = new AbortController();
    const signal = controller.signal;
    setBusy(true);
    void request('/bookmarks' + (page ? '?beforeId=' + page : ''), bookmarksSchema, { signal }).then(result => {
      if (signal.aborted) return;
      setEntries(old => page ? [...old.filter(item => !result.entries.some(e => e.id === item.id)), ...result.entries] : result.entries);
      setNext(result.next);
    }).catch(reason => { if (!signal.aborted) showError(reason); }).finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [target, page, selected]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    const signal = controller.signal;
    void request('/bookmarks/' + selected.id, bookmarkTextSchema, { signal }).then(value => {
      if (!signal.aborted) setPreview({ id: selected.id, text: value.text });
    }).catch(reason => { if (!signal.aborted) showError(reason); }).finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [selected]);

  function list() {
    setSelected(undefined); setPreview(undefined); setConfirm(false); setError('');
    setBusy(true); setPage(undefined); setNext(null); setEntries([]);
  }
  async function update() {
    if (busy || !entry) return;
    if (selected && !confirm) { setConfirm(true); return; }
    const signal = lifetime.current!.signal;
    setBusy(true); setError('');
    try {
      if (candidate) {
        await request(`/conversations/${candidate.conversationId}/bookmarks`, bookmarkReceiptSchema,
          { csrf, signal, body: { ...candidate.message, label: label.trim() } });
        if (!signal.aborted) saved();
      } else if (selected) {
        await request(`/bookmarks/${selected.id}/remove`, bookmarkReceiptSchema, { csrf, signal, body: {} });
        if (!signal.aborted) list();
      }
    } catch (reason) { if (!signal.aborted) showError(reason); }
    finally { if (!signal.aborted) setBusy(false); }
  }

  return <dialog ref={dialog} className="file-picker bookmark-dialog" aria-labelledby="bookmark-heading" onCancel={close}>
    <header>
      {selected && <button type="button" aria-label="返回列表" onClick={list}><ArrowLeft size={17}/></button>}
      <h2 id="bookmark-heading">{selected?.label || '留到下次'}</h2>
      <button type="button" aria-label="关闭" onClick={close}><X size={17}/></button>
    </header>
    {entry ? <>
      <p>{workspace(entry.workspaceId) ?? '工作区不可用'} · {entry.title} · {author(candidate?.message.role ?? selected!.role)}</p>
      {text && !oversized && <div className="bookmark-text" tabIndex={0}>{text}</div>}
      {oversized ? <p role="alert">这条消息超过了草稿的 16000 字符上限。请先让助手把下次要问的事写成一条短消息。</p> : <>
        {candidate && <label>标题（可选）<input maxLength={80} placeholder={candidate.title} value={label} disabled={busy} onChange={e => setLabel(e.target.value)}/></label>}
        {candidate && <p>只保存位置和标题。删除原对话后，这条记录也会移除。</p>}
        {text && <p>{workspace(entry.workspaceId) ? '新对话只带入上面这段文字，编辑后由你发送。' : '原工作区不可用，无法带到新对话。'}</p>}
      </>}
      {selected && <button type="button" className="text-button" onClick={() => original(selected.conversationId, selected.runId)}>查看原对话 <ArrowUpRight size={13}/></button>}
    </> : <>
      <p>在消息下方点书签，留下下次想问的事。只有点开后才读取原文。</p>
      {!busy && !entries.length && !error && <div className="bookmark-empty"><Bookmark size={20}/>还没有留下的消息</div>}
      <div className="bookmark-list">{entries.map(item => <button type="button" key={item.id} disabled={busy}
        onClick={() => { setBusy(true); setError(''); setSelected(item); }}>
        <span><strong>{item.label || item.title}</strong>
          <small>{workspace(item.workspaceId) ?? '工作区不可用'} · {author(item.role)} · {new Date(item.savedAt).toLocaleDateString()}{item.archived ? ' · 已归档' : ''}</small>
        </span><ChevronRight size={15}/>
      </button>)}</div>
      {next && <Button disabled={busy} size="small" onClick={() => setPage(next)}>加载更多</Button>}
    </>}
    {busy && <p role="status">正在核对…</p>}
    {error && <div className="bookmark-error" role="alert">{error}</div>}
    {entry && !oversized && <footer>
      {selected && <Button className="bookmark-remove" variant={confirm ? 'danger' : 'quiet'} disabled={busy} onClick={() => void update()}>{confirm ? '确认移除' : '移除记录'}</Button>}
      {candidate && schedule && text && !oversized && <Button variant="quiet" disabled={busy} onClick={() => schedule(text)}>定时发送</Button>}
      {text && <Button variant={candidate ? 'secondary' : 'primary'} disabled={busy || !workspace(entry.workspaceId)}
        onClick={() => { if (!carry(entry.workspaceId, text)) setError('无法保存新草稿。请检查浏览器存储空间。'); }}>带到新对话</Button>}
      {candidate && <Button variant="primary" disabled={busy} onClick={() => void update()}>保存位置</Button>}
    </footer>}
  </dialog>;
}
