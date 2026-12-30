import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GitFork, ListTree, SlidersHorizontal } from 'lucide-react';
import { conversationResponseSchema, conversationStateSchema, forkConversationSchema, forkPointsSchema, forkResponseWaitMs, forksSchema,
  type Conversation, type ForkInput, type ForkPoints, type WorkbenchConfiguration, type WorkbenchItem } from '../shared/workbench.ts';
import { request, RequestError } from './workbench-client.ts';
import { Button, MenuItem } from './ui/controls.tsx';
import { normalizeDraftPreference } from './conversation-configuration-label.ts';
import { missingForkIdentity } from './conversation-status.ts';

const pendingKey = (id:string) => 'zhongshu:fork:' + id;
function pending(id:string) {
  try { return forkConversationSchema.safeParse(JSON.parse(sessionStorage.getItem(pendingKey(id)) ?? 'null')).data; }
  catch { return; }
}
type Source = {source:Conversation; runId:string; plan:boolean};
type Props = { conversation?:Conversation; visible:WorkbenchItem[]; enabled:boolean; csrf:string; catalogs: WorkbenchConfiguration['harnesses'];
  choose(id:string):void; report(reason:unknown):void; error(message:string):void; refresh():void };

export function useForks({conversation,visible,enabled,csrf,catalogs,choose,report,error,refresh}:Props) {
  const id = conversation?.id;
  const view = useRef({id});
  useLayoutEffect(() => {
    view.current = {id};
    return () => { view.current = {id:undefined}; };
  },[id]);
  const busy = useRef(new Map<string,string>());
  const [custom,setCustom] = useState<Source>();
  const [list,setList] = useState<Conversation>();
  const [revision,update] = useState(0);
  const retry = useMemo(() => id ? pending(id) : undefined, [id,revision]);
  const [result,setResult] = useState<{key:string;data:ForkPoints}>();
  const runs = JSON.stringify([...new Set(visible.flatMap(item => item.runId ? [item.runId] : []))]);
  const key = JSON.stringify([id,enabled,conversation?.state.runId,conversation?.state.status,runs]);
  useEffect(() => { setCustom(undefined); setList(undefined); },[id]);
  useEffect(() => {
    if (!enabled || !id) { setResult(undefined); return; }
    const controller = new AbortController();
    const ids:string[] = JSON.parse(runs);
    const pages = Math.max(1,Math.ceil(ids.length/200));
    void (async () => {
      const data:ForkPoints = {points:[]};
      for (let page=0;page<pages;page++) {
        const response = await request('/conversations/'+id+'/fork-points',forkPointsSchema,
          {csrf,body:{runIds:ids.slice(page*200,page*200+200)},signal:controller.signal});
        if (!page) data.latestRunId = response.latestRunId;
        data.points.push(...response.points);
      }
      if (!controller.signal.aborted) setResult({key,data});
    })().catch(reason => {
      if (controller.signal.aborted) return;
      setResult({key,data:{points:[]}});
      if (reason instanceof RequestError && reason.status === 401) report(reason);
    });
    return () => controller.abort();
  },[key,csrf,runs,id,enabled,report]);
  const state = conversation?.state;
  const unconfirmed = state && ['running','waiting','unknown'].includes(state.status) ? state.runId : undefined;
  const data = useMemo(() => {
    if (result?.key !== key) return;
    // A turn index can advance before the corresponding execution-state event reaches this view.
    if (!unconfirmed) return result.data;
    return {
      latestRunId: result.data.latestRunId === unconfirmed ? undefined : result.data.latestRunId,
      points: result.data.points.filter(point => point.runId !== unconfirmed),
    };
  }, [result, key, unconfirmed]);
  const latest = data?.latestRunId;
  const sending = !!id && busy.current.has(id);
  const locked = sending || !!retry;
  const creating = (retry && sending) || (conversation?.fork && conversation.readiness === 'preparing');
  const needsVerification = conversation?.fork && !conversation.archived && !missingForkIdentity(conversation) &&
    (conversation.readiness !== 'ready' || !conversation.state.configurationVerified);
  const submit = async (source:string, input?:ForkInput) => {
    if (busy.current.has(source) || source !== view.current.id) return;
    const origin = view.current;
    if (input) {
      try { sessionStorage.setItem(pendingKey(source),JSON.stringify(input)); }
      catch { error('无法保存分叉操作编号，请允许此页面使用会话存储后重试。'); return; }
    }
    busy.current.set(source,input?.runId ?? '');
    update(value => value+1); setCustom(undefined); error('');
    const clear = () => {
      if (!input || pending(source)?.id !== input.id) return;
      try { sessionStorage.removeItem(pendingKey(source)); } catch { /* recovery will check the same operation */ }
    };
    try {
      const {conversation:child} = await request('/conversations/'+source+(input ? '/fork' : '/verify-fork'),conversationResponseSchema,
        {csrf,body:input ?? {},timeoutMs:forkResponseWaitMs});
      if (input && pending(source)?.id !== input.id) return;
      clear();
      if (origin === view.current && input) choose(child.id);
    } catch (reason) {
      if (input && pending(source)?.id !== input.id) return;
      // The server may outlive the browser's wait. Read the exact reservation once,
      // never infer a child from its title or issue a second native fork.
      const uncertain = reason instanceof TypeError || (reason instanceof DOMException && reason.name === 'TimeoutError') ||
        (reason instanceof RequestError && reason.code === 'fork_unconfirmed');
      if (input && origin === view.current && uncertain) {
        const result = await request('/conversations/'+input.id+'/state', conversationStateSchema).catch(() => undefined);
        if (origin !== view.current || pending(source)?.id !== input.id) return;
        const child = result?.conversation;
        if (child?.id === input.id && child.fork?.sourceId === source && child.fork.runId === input.runId &&
          (child.readiness !== 'blocked' || missingForkIdentity(child))) {
          clear();
          choose(child.id);
          return;
        }
      }
      const refused = reason instanceof RequestError && [400,404,409].includes(reason.status) &&
        !['fork_unconfirmed','fork_configuration_mismatch','fork_source_unavailable'].includes(reason.code);
      if (refused) clear();
      if (view.current !== origin) return;
      if (reason instanceof RequestError && reason.code === 'configuration_unavailable') {
        error('分叉配置不可用。请刷新后重试，或在「自定义分叉…」中重新选择模型、思考深度和权限。');
      } else if (reason instanceof RequestError) report(reason);
      else error('分叉结果待核实。请在网络恢复后核对这一次操作。');
    } finally {
      busy.current.delete(source);
      update(value => value+1);
      if (view.current === origin) refresh();
    }
  };
  const start = (runId:string, edit=false) => {
    if (!conversation || locked || !enabled || !data?.points.some(point => point.runId === runId)) return;
    const plan = !!conversation.plan?.active;
    if (edit) setCustom({source:conversation,runId,plan});
    else void submit(conversation.id,{id:crypto.randomUUID(),runId,plan});
  };
  const reason = !enabled ? '对话暂不可分叉' : !data ? '正在核对轮末…'
    : data.points.length ? '最近轮末未核实，请从正文选择' : '没有可核实的已结束轮次';
  return {
    points:data?.points, start, list:setList, locked, submitting:id ? busy.current.get(id) : undefined,
    menu:conversation && <>
      {!conversation.archived && <MenuItem disabled={!latest || locked} onSelect={() => latest && start(latest)}>
        <GitFork size={15}/>{latest ? '分叉对话' : '分叉对话 · '+reason}</MenuItem>}
      {!conversation.archived && <MenuItem disabled={!latest || locked} onSelect={() => latest && start(latest,true)}><SlidersHorizontal size={15}/>自定义分叉…</MenuItem>}
      <MenuItem onSelect={() => setList(conversation)}><ListTree size={15}/>查看直接分叉</MenuItem>
    </>,
    recovery:conversation && (creating
      ? <p className="state-notice" role="status">正在创建分叉，历史较长时可能需要多等一会儿。可以先切换对话。</p>
      : (retry || needsVerification) &&
      <p className="state-notice" role="status">{retry ? '核对分叉结果时会沿用原操作编号。' : '分叉配置尚未核实，已暂停发送。'}
        <Button size="small" disabled={sending} onClick={() => void submit(conversation.id,retry)}>{sending ? '正在核对…' : '核对分叉结果'}</Button>
        {retry && !sending && <Button size="small" variant="quiet" onClick={() => {
          try { sessionStorage.removeItem(pendingKey(conversation.id)); update(value => value+1); }
          catch { error('无法清除待核对记录，请允许此页面使用会话存储后重试。'); }
        }}>保留结果，结束核对</Button>}
      </p>),
    dialogs:<>
      {custom && custom.source.id === id && <ForkDialog choice={custom} catalogs={catalogs} close={() => setCustom(undefined)}
        create={selection => void submit(custom.source.id,{selection,id:crypto.randomUUID(),plan:custom.plan,runId:custom.runId})}/>}
      {list && <ForkList source={list} close={() => setList(undefined)} choose={choose}/>}
    </>,
  };
}

function useModal() {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const element = ref.current; element?.showModal(); return () => element?.close(); },[]);
  return ref;
}

function ForkDialog({choice,catalogs,close,create}:{choice:Source;catalogs:Props['catalogs'];close():void;create(selection:NonNullable<ForkInput['selection']>):void}) {
  const dialog = useModal();
  const source = normalizeDraftPreference(choice.source,catalogs);
  const catalog = catalogs.find(row => row.id === source.harnessId && row.available);
  const [modelId,setModel] = useState(source.configuration.modelId);
  const [effort,setEffort] = useState(source.configuration.reasoningEffort);
  const [permissionId,setPermission] = useState(source.configuration.permissionId);
  const model = catalog?.models.find(row => row.id === modelId);
  const permission = catalog?.permissions.find(row => row.id === permissionId);
  const preset = source.configuration.agentPreset;
  const presetAvailable = !preset || catalog?.presets?.some(row => row.id === preset && row.available);
  const valid = !!model && !!permission && presetAvailable &&
    (model.reasoningEfforts?.length ? model.reasoningEfforts.some(row => row.id === effort) : effort === undefined);
  return <dialog ref={dialog} className="create-dialog manage-dialog" onCancel={close} aria-label="自定义分叉">
    <form onSubmit={e => {e.preventDefault(); if (valid) create({modelId,permissionId,reasoningEffort:effort});}}>
      <header><h2>自定义分叉</h2><Button type="button" variant="quiet" onClick={close}>取消</Button></header>
      <p className="manage-current">{source.title}</p>
      <p>{source.harnessId === 'codex' ? 'Codex' : 'DSH · '+(source.configuration.agentPreset === 'ptc' ? 'PTC' : '标准')} · Plan {choice.plan ? '已开启' : '已关闭'}</p>
      <label>模型<select value={modelId} onChange={e => {
        const next = catalog?.models.find(row => row.id === e.target.value);
        setModel(e.target.value); setEffort(next?.reasoningEfforts?.some(row => row.id === effort) ? effort : next?.defaultReasoningEffort);
      }}>{!model && <option value={modelId}>当前模型不可用</option>}{catalog?.models.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>
      {!!model?.reasoningEfforts?.length && <label>思考深度<select value={effort ?? ''} onChange={e => setEffort(e.target.value)}>
        {!model.reasoningEfforts.some(row => row.id === effort) && <option value="">请选择深度</option>}
        {model.reasoningEfforts.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>}
      <label>权限<select value={permissionId} onChange={e => setPermission(e.target.value)}>
        {!permission && <option value={permissionId}>当前权限不可用</option>}
        {catalog?.permissions.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>
      <p className="quiet">{permission?.description}</p>
      <p>只继承至所选轮末。共用当前工作区文件，同时写入可能冲突。</p>
      {!valid && <p role="alert">{presetAvailable ? '请先选择当前可用的配置。' : '原对话的 Agent 预设不可用，暂时无法分叉。'}</p>}
      <Button type="submit" variant="primary" disabled={!valid}>创建分叉</Button>
    </form>
  </dialog>;
}

function ForkList({source,close,choose}:{source:Conversation;close():void;choose(id:string):void}) {
  const dialog = useModal();
  const [rows,setRows] = useState<Conversation[]>([]);
  const [cursor,setCursor] = useState<string>();
  const [next,setNext] = useState<string|null>();
  const [failed,setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void request('/conversations/'+source.id+'/forks'+(cursor ? '?beforeId='+cursor : ''),forksSchema,{signal:controller.signal}).then(page => {
      if (!controller.signal.aborted) {setRows(previous => cursor ? previous.concat(page.conversations) : page.conversations); setNext(page.next);}
    }).catch(() => {if (!controller.signal.aborted) setFailed(true);});
    return () => controller.abort();
  },[source.id,cursor]);
  return <dialog ref={dialog} onCancel={close} className="create-dialog manage-dialog" aria-label="直接分叉">
    <div className="fork-list">
      <header><h2>直接分叉</h2><Button variant="quiet" onClick={close}>关闭</Button></header>
      <p className="manage-current">{source.title}</p>
      {rows.map(row => <button key={row.id} onClick={() => {close();choose(row.id);}}>{row.title}{row.archived ? ' · 已归档' : row.readiness !== 'ready' ? ' · 待核实' : ''}</button>)}
      {failed ? <p role="alert">分叉列表暂不可用，请重新打开。</p> : next === undefined ? <p>正在读取…</p> :
        next ? <Button onClick={() => {setCursor(next);setNext(undefined);}}>查看更多</Button> : !rows.length && <p>还没有直接分叉。</p>}
    </div>
  </dialog>;
}
