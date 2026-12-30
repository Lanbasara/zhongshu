import { ChevronLeft, ChevronRight } from 'lucide-react';

export function ReaderPages({ page, total, onChange }: { page: number; total: number; onChange(page: number): void }) {
  return <nav className="reader-pages" aria-label="预览分页">
    <button aria-label="上一页" disabled={page <= 1} onClick={() => onChange(page - 1)}><ChevronLeft size={16}/></button>
    <input key={page} name="page" aria-label="页码" inputMode="numeric" maxLength={7} defaultValue={page}
      onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
      onBlur={event => {
        const value = Number(event.currentTarget.value);
        if (Number.isInteger(value) && value >= 1 && value <= total) onChange(value);
        event.currentTarget.value = String(page);
      }}/>
    <span>/ {total}</span>
    <button aria-label="下一页" disabled={page >= total} onClick={() => onChange(page + 1)}><ChevronRight size={16}/></button>
  </nav>;
}
