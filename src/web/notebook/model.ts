import { cashFields, type HoldingRow, type Note, type NoteTarget, type ReadProblem, type Snapshot } from '../../shared/notebook.ts';

export type Position = {
  target:Extract<NoteTarget,{kind:'position'}>; fields:HoldingRow[]; first:HoldingRow; quantity?:HoldingRow;
};
export const whole = {kind:'portfolio'} as const;
export function targetKey(target:NoteTarget) {
  switch (target.kind) {
    case 'none': case 'portfolio': return target.kind;
    case 'watch': return JSON.stringify(['watch',target.name]);
    case 'account': return JSON.stringify(['account',target.account]);
    case 'position': return JSON.stringify(['position',target.account,target.item]);
  }
}
export function targetLabel(target:NoteTarget) {
  switch (target.kind) {
    case 'none': return '未关联';
    case 'watch': return '关注 · '+target.name;
    case 'account': return '账户 · '+target.account;
    case 'position': return target.item+' · '+target.account;
    case 'portfolio': return '整户';
  }
}
export const problems:Record<ReadProblem,string> = {
  not_found:'这个范围内没有持仓快照。', missing_file:'所选快照缺少原件。',
  invalid_snapshot:'快照格式无法核实。', changed:'原件已变化，无法核对此版本。',
  unavailable:'持仓读取暂不可用，请检查只读工具和目录权限。',
};
export const caption = (n:Note) => n.bookmark?.title ?? n.text ?? '';
export const version = (n:Note) => ({id:n.id,version:n.version,bookmarkVersion:n.bookmark?.version});
export const amount = (r?:HoldingRow) => r ? r.value+' '+r.unit : '未知';
export const stamp = (r:HoldingRow) => r.as_of+' · '+r.source+(r.carried ? ' · 沿用' : '');
export const refOf = (data:Snapshot) => ({date:data.date,base:data.base});
export function reminders(entries:Note[]) {
  return entries.filter(n => n.state === 'active' && n.due).sort((a,b) => a.due!.localeCompare(b.due!));
}

export function indexSnapshot(data?:Snapshot) {
  const funds = new Map<string,HoldingRow[]>();
  const positions = new Map<string,Position>();
  for (const r of data?.rows ?? []) {
    if (!funds.has(r.account)) funds.set(r.account,[]);
    if (cashFields.some(field => field === r.field)) {
      funds.get(r.account)!.push(r);
      continue;
    }
    const target = {kind:'position',account:r.account,item:r.item} as const;
    const key = targetKey(target);
    const group:Position = positions.get(key) ?? {target,fields:[],first:r};
    group.fields.push(r);
    if (r.field === '数量') group.quantity = r;
    positions.set(key,group);
  }
  const items = Array.from(positions.values());
  const held = items.filter(p => p.quantity?.position === (data?.through ? 'held_as_of' : 'held'));
  const pending = items.filter(p => !p.quantity);
  const accounts = Array.from(funds.keys());
  return {positions,held,pending,accounts,funds,items};
}
