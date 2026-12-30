import { lazy, Suspense, useEffect, useState } from 'react';
import { FileSpreadsheet, LoaderCircle } from 'lucide-react';
import type { PreviewKind } from '../shared/document-preview.ts';
import type { Sheet, SheetFormat, SheetResult } from './sheet-data.ts';
import { ReaderPages } from './reader-pages.tsx';
import './document-preview.css';

const PdfPreview = lazy(() => import('./pdf-preview.tsx').catch(() => ({
  default: () => <p role="alert">PDF 阅读器未能加载，请刷新后重试。</p>,
})));

function columnLabel(index: number) {
  let label = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
  return label;
}

function SheetTable({ format, sheets }: { format: SheetFormat; sheets: Sheet[] }) {
  const [index, setIndex] = useState(0);
  const [page, setPage] = useState(1);
  const sheet = sheets[index]!;
  const columns = Array.from({ length: sheet.columns }, (_, i) => columnLabel(i));
  const pageSize = Math.min(100, Math.floor(5000 / Math.max(1, sheet.columns)));
  const start = (page - 1) * pageSize;
  const total = Math.ceil(sheet.rows.length / pageSize);
  return <>
    <div className="workspace-reader-tools">
      <FileSpreadsheet size={15}/><span>{format === 'csv' ? 'CSV' : 'Excel'} · 只读</span>
      <span className="reader-dimensions" aria-live="polite">{sheet.rows.length} 行 × {sheet.columns} 列</span>
      {total > 1 && <ReaderPages page={page} total={total} onChange={setPage}/>}
    </div>
    <div className="reader-sheet-scroll" key={index + ':' + page} tabIndex={0}>
      {!total ? <p className="reader-placeholder">此表为空。</p> : <table aria-label={sheet.name}>
        <thead><tr><th aria-label="行号"/>{columns.map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
        <tbody>{Array.from({ length: Math.min(pageSize, sheet.rows.length - start) }, (_, i) => {
          const row = sheet.rows[start + i];
          return <tr key={i}><th scope="row">{start + i + 1}</th>
            {columns.map((label, c) => {
              const value = row?.[c];
              const numeric = value && /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?%?$/.test(value);
              return <td key={label} className={numeric ? 'is-number' : undefined}>{value}</td>;
            })}
          </tr>;
        })}</tbody>
      </table>}
    </div>
    {format !== 'csv' && <nav className="reader-sheets" aria-label="工作表">
      {sheets.map(({ name }, i) => <button key={i} aria-current={index === i} onClick={() => {
        if (index !== i) { setPage(1); setIndex(i); }
      }}>{name}</button>)}
    </nav>}
  </>;
}

const sheetErrors = {
  limit: '表格超出预览范围，请拆分为较小的文件后重试。',
  encoding: '无法识别 CSV 编码，请另存为 UTF-8 后重试。',
  invalid: '无法读取表格，请检查文件格式、内容或密码保护。',
};
const loading = <div className="reader-editor-pending" role="status"><LoaderCircle size={16} className="spin"/>正在生成预览…</div>;

function SheetPreview({ format, bytes }: { format: SheetFormat; bytes: Uint8Array }) {
  const [result, setResult] = useState<SheetResult>();
  useEffect(() => {
    setResult(undefined);
    let worker: Worker | undefined;
    function stop() { clearTimeout(timer); worker?.terminate(); }
    function finish(next: SheetResult) { stop(); setResult(next); }
    const timer = setTimeout(() => finish({ error: 'limit' }), 15_000);
    try {
      worker = new Worker(new URL('./sheet-worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (event: MessageEvent<SheetResult>) => finish(event.data);
      worker.onerror = event => { event.preventDefault(); finish({ error: 'invalid' }); };
      worker.postMessage({ format, bytes });
    } catch { finish({ error: 'invalid' }); }
    return stop;
  }, [format, bytes]);
  if (!result) return loading;
  return 'error' in result ? <p role="alert">{sheetErrors[result.error]}</p> : <SheetTable format={format} sheets={result.sheets}/>;
}

export function DocumentPreview({ format, bytes }: { format: PreviewKind; bytes: Uint8Array }) {
  return <div className="reader-document">
    {format === 'pdf' ? <Suspense fallback={loading}><PdfPreview bytes={bytes}/></Suspense>
      : <SheetPreview format={format} bytes={bytes}/>}
  </div>;
}
