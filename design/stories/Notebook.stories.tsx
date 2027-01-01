import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { HoldingRow, Note, NoteTarget, Snapshot } from '../../src/shared/notebook.ts';
import { NotebookPage } from '../../src/web/notebook/view.tsx';
import { BookContext, type Book, type Page } from '../../src/web/notebook/book.tsx';
import { indexSnapshot, reminders, targetKey, whole } from '../../src/web/notebook/model.ts';
import { phone } from './catalog.tsx';

const day = '2027-01-01';
const account = '长线账户';
const item = '南浦银行';
function field(line:number,field:HoldingRow['field'],value:string,unit:string,accountName=account):HoldingRow {
  return {account:accountName,item:field === '数量' ? item : '人民币',field,value,unit,as_of:'2026-12-31 15:00',
    source:'对账单',line,carried:false,position:field === '数量' ? 'held' : null};
}
const data:Snapshot = {
  schema:'jianwei.holdings.v1',through:null,date:'2026-12-31',base:'0'.repeat(64),file:'holdings/2026-12-31/portfolio.md',
  coverage:{scope:'listed_only',identity:'text_only',unlisted:'unknown'},
  rows:[field(1,'数量','800','股'),field(2,'可用','4200','元'),field(3,'冻结','1500','元'),field(4,'数量','200','股','备用账户')],
};
const index = indexSnapshot(data);
const common = {createdAt:Date.UTC(2026,11,30),version:1,checkDay:null,state:'active'} as const;
const sample:Note[] = [
  {...common,id:'one',target:{kind:'position',account,item},due:'2026-12-31',text:'核对公告有没有补充说明。'},
  {...common,id:'two',target:whole,due:day,text:'下一笔钱先给谁？',checkDay:'2027-01-08'},
];
const space = {id:'sample',label:'投资'};
function Demo({initial}:{initial:Page}) {
  const [page,go] = useState(initial);
  const [entries,set] = useState(sample);
  const [focus,select] = useState<NoteTarget>(whole);
  const [status,show] = useState('合成数据 · 可切换页面、账户和持仓，点看过或停止跟踪。');
  const book:Book = {
    space,workspaces:[space],csrf:'',page,day,reload:0,counts:[],entries,focus,select,index,data,enabled:true,
    error:'',problem:undefined,failed:false,busy:false,sheets:[],upcoming:reminders(entries),
    related:target => entries.filter(n => targetKey(n.target) === targetKey(target)),
    go:page => { select(whole); go(page); }, refresh:() => set(sample),
    bookmarks:() => show('打开收藏'),draft:text => show(text ?? '空白新对话'),
    open:sheet => {
      if (sheet.type === 'position') { select(sheet.target); go('portfolio'); }
      else show(({date:'选择日期',entry:'查看笔记',edit:'编辑关联或笔记',remove:'确认移除',file:'复核原件'})[sheet.type]);
    },
    close:() => {},failure:() => {},report:() => {},call:async () => ({result:'problem',reason:'not_found'}),
    save:async command => {
      if (command.action === 'reviewed' || command.action === 'stopped') {
        set(entries.map(n => n.id === command.id ? {...n,state:command.action} : n));
      }
    },
  };
  return <div style={{height:'100dvh',display:'flex',flexDirection:'column'}}>
    <output style={{padding:10}}>{status}</output>
    <BookContext.Provider value={book}><div className="nb nb-view"><NotebookPage/></div></BookContext.Provider>
  </div>;
}
const meta = {title:'工作台/记事本',component:Demo,render:args => <Demo key={args.initial} {...args}/>} satisfies Meta<typeof Demo>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Holdings:Story = {name:'持仓与笔记',args:{initial:'notes'}};
export const Portfolio:Story = {name:'整户',args:{initial:'portfolio'}};
export const Reviews:Story = {name:'全部回看',args:{initial:'reviews'}};
export const Phone:Story = {name:'手机',args:{initial:'notes'},globals:phone};
