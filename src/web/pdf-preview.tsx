import { Minus, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions, PasswordException, TextLayer,
  type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from 'pdfjs-dist';
import { ReaderPages } from './reader-pages.tsx';

const assets = location.origin + '/assets/pdf/';
GlobalWorkerOptions.workerSrc = assets + 'worker.js';

export default function PdfPreview({ bytes }: { bytes: Uint8Array }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [error, setError] = useState('');
  useEffect(() => {
    setPdf(undefined);
    setError('');
    let task: PDFDocumentLoadingTask | undefined;
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      void task?.destroy().catch(() => { /* The reader has already closed. */ });
    }
    const timeout = setTimeout(() => { close(); setError('打开 PDF 超时，请稍后重试。'); }, 30_000);
    async function load() {
      // PDF.js transfers its input. Keep the reader's buffer available across remounts.
      task = getDocument({
        data: bytes.slice(), cMapUrl: assets + 'cmaps/', standardFontDataUrl: assets + 'standard_fonts/',
        wasmUrl: assets + 'wasm/', useWasm: false, enableXfa: false, disableWorkerRendering: true,
        maxImageSize: 32_000_000, canvasMaxAreaInBytes: 48_000_000, verbosity: 0,
      });
      const document = await task.promise;
      if (!closed) setPdf(document);
    }
    void load().catch(reason => {
      if (!closed) setError(reason instanceof PasswordException ? '此 PDF 受密码保护，暂时无法预览。' : '无法读取 PDF，请检查文件是否完整。');
      close();
    }).finally(() => clearTimeout(timeout));
    return () => { clearTimeout(timeout); close(); };
  }, [bytes]);
  if (error) return <p role="alert">{error}</p>;
  return pdf ? <PdfPages pdf={pdf}/> : <p role="status">正在打开 PDF…</p>;
}

function PdfPages({ pdf }: { pdf: PDFDocumentProxy }) {
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(100);
  const [width, setWidth] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => { if (entry) setWidth(Math.floor(entry.contentRect.width)); });
    observer.observe(scroll.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { scroll.current?.scrollTo(0, 0); }, [page]);
  return <>
    <div className="workspace-reader-tools reader-pdf-tools">
      <span>PDF · 只读</span>
      <ReaderPages page={page} total={pdf.numPages} onChange={setPage}/>
      <div className="reader-zoom">
        <button aria-label="缩小" disabled={zoom <= 50} onClick={() => setZoom(zoom - 25)}><Minus size={15}/></button>
        <button aria-label="适应宽度" title="适应宽度" onClick={() => setZoom(100)}>{zoom === 100 ? '适宽' : zoom + '%'}</button>
        <button aria-label="放大" disabled={zoom >= 300} onClick={() => setZoom(zoom + 25)}><Plus size={15}/></button>
      </div>
    </div>
    <div ref={scroll} className="reader-pdf-scroll" tabIndex={0}>
      {width > 0 && <PdfPage key={page} pdf={pdf} page={page} width={width * zoom / 100}/>}
    </div>
  </>;
}

function PdfPage({ pdf, page, width }: { pdf: PDFDocumentProxy; page: number; width: number }) {
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    let current: PDFPageProxy | undefined;
    let render: RenderTask | undefined;
    let layer: TextLayer | undefined;
    let cancelled = false;
    async function draw() {
      current = await pdf.getPage(page);
      if (cancelled) return;
      const scale = width / current.getViewport({ scale: 1 }).width;
      const viewport = current.getViewport({ scale });
      const height = viewport.height;
      if (!(height >= 1 && height <= 32_768) || !Number.isFinite(scale)) throw new Error();
      // One page at a time, even on high-density screens or large zoom levels.
      const ratio = Math.min(devicePixelRatio, 2, 8192 / Math.max(width, height), Math.sqrt(12_000_000 / (width * height)));
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(width * ratio);
      canvas.height = Math.ceil(height * ratio);
      canvas.style.width = width + 'px';
      canvas.style.height = height + 'px';
      render = current.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
      await render.promise;
      if (cancelled || !host.current) return;
      const text = document.createElement('div');
      text.className = 'reader-pdf-text';
      text.style.setProperty('--total-scale-factor', String(scale * viewport.userUnit));
      host.current.replaceChildren(canvas, text);
      setState('ready');
      // Selection is optional. A failed text layer must not hide the rendered page.
      try {
        layer = new TextLayer({ container: text, viewport, textContentSource: current.streamTextContent() });
        await layer.render();
      } catch { text.remove(); }
    }
    void draw().catch(() => { if (!cancelled) setState('failed'); });
    return () => {
      cancelled = true;
      render?.cancel();
      layer?.cancel();
      current?.cleanup();
    };
  }, [pdf, page, width]);
  return <>
    {state === 'loading' && <p role="status">正在渲染第 {page} 页…</p>}
    {state === 'failed' && <p role="alert">第 {page} 页无法显示。</p>}
    <div className="reader-pdf-page" ref={host} role="group" aria-label={`PDF 第 ${page} 页`} hidden={state !== 'ready'}/>
  </>;
}
