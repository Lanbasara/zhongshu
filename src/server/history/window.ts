import { fail, type Location, type Query, type Row } from './contract.ts';
import type { Point, Scan } from './scan.ts';

export type Selection = Pick<Row,'text'|'span'|'length'|'truncated'|'matched'> & { point: Point };
const fold = (s: string) => s.normalize('NFC').toLowerCase();
const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
/** Translate hits in normalized UTF-16 to half-open code point spans in the original. */
function matches(text: string, words: string[]) {
  const normal = fold(text);
  const hits = words.flatMap(term => {
    const needle = fold(term);
    const start = normal.indexOf(needle);
    return start < 0 ? [] : [{term,start,end:start+needle.length,span:[0,0]}];
  });
  if (!hits.length) return [];
  if (normal === text && !/[\uD800-\uDBFF]/.test(text)) return hits.map(h => ({term:h.term,span:[h.start,h.end]}));
  let offset = 0, index = 0;
  for (const {segment} of segmenter.segment(text)) {
    const next = offset + fold(segment).length, end = index + [...segment].length;
    for (const h of hits) {
      if (offset <= h.start && h.start < next) h.span[0] = index;
      if (offset < h.end && h.end <= next) h.span[1] = end;
    }
    offset = next; index = end;
    if (hits.every(h => h.end <= offset)) break;
  }
  return hits.map(({term,span}) => ({term,span}));
}

export type Progress = { skip: number; offset: number };
/** Reverse stream. Keep only the closest requested rows on either side of the anchor. */
export class Window {
  readonly rows: Selection[] = [];
  readonly query: Query;
  readonly anchor?: Location;
  readonly progress: Progress;
  private found = false;
  private before = 0;
  private overflow = false;
  constructor(query: Query, progress: Progress, anchor?: Location) {
    this.query = query; this.progress = progress; this.anchor = anchor;
  }

  visit = (point: Point, text: string) => {
    const q = this.query;
    const at = this.anchor;
    const center = !!at && point.source.item === at.item && point.source.turn === at.turn;
    if (center && (point.source.revision !== at.revision || point.source.role !== at.role || point.source.time !== at.time)) fail('source_changed');
    let keep: number, size = 180, start = 0;
    let matched: Row['matched'];
    if (q.action === 'find' || q.action === 'locate') {
      if (center) this.found = true;
      matched = matches(text,q.terms);
      if (!matched.length) return;
      if (q.action === 'find' && this.rows[0]?.point.source.role === 'user' && point.source.role !== 'user') return;
      keep = q.action === 'find' ? 1 : this.progress.skip + q.limit;
      size = 72;
      const [a,b] = matched[0]!.span;
      start = Math.max(0,a! - Math.max(0,Math.floor((size - (b!-a!))/2)));
    } else if (q.action === 'around') {
      if (center) this.found = true;
      else if (this.found && ++this.before > q.before) return;
      keep = this.found ? q.before + 1 + q.after : q.after;
    } else {
      if (this.found) return;
      if (center) this.found = true;
      if (q.action === 'trace') return;
      if (q.action === 'after') {
        if (center || q.role !== 'all' && point.source.role !== q.role) return;
        keep = this.progress.skip + q.limit;
      } else if (q.action === 'read' || q.action === 'reopen') {
        keep = q.action === 'read' ? q.count : 1;
        size = q.action === 'read' ? q.size : 600;
        if (center) start = q.start;
        if (this.progress.offset) size += this.progress.offset;
      } else return;
    }
    if (!keep) return;
    const chars = Array.from(text);
    if (start >= chars.length) fail('invalid');
    const end = Math.min(chars.length,start+size);
    this.rows.unshift({ point, text:chars.slice(start,end).join(''), span:[start,end], length:chars.length, matched,
      truncated:start > 0 || end < chars.length });
    if (this.rows.length > keep) { this.rows.pop(); this.overflow = true; }
  };

  finish(scan: Scan) {
    const q = this.query;
    if (this.anchor && !this.found) fail(scan.compacted ? 'compacted_no_original' : scan.gaps.size ? 'source_unverifiable' : 'source_missing');
    const rows = this.rows.slice(this.progress.skip);
    if (q.action === 'read' || q.action === 'reopen') {
      const size = q.action === 'read' ? q.size : 600;
      for (const [i,row] of rows.entries()) {
        const base = row.span![0]!;
        const start = i === 0 ? this.progress.offset || base : base;
        row.text = [...row.text!].slice(start-base,start-base+size).join('');
        row.span = [start,start+[...row.text].length];
        row.truncated = row.span[1]! < row.length!;
      }
    }
    return { rows, more: this.overflow && (q.action === 'after' || q.action === 'locate') };
  }
}
