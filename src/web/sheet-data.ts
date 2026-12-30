import { unzipSync, zipSync } from 'fflate';
import Papa from 'papaparse';
import { read, utils, type CellObject } from 'xlsx';
import { previewLimits, type PreviewKind } from '../shared/document-preview.ts';

export type SheetFormat = Exclude<PreviewKind, 'pdf'>;
export type Sheet = { name: string; rows: string[][]; columns: number };
export type SheetResult = { sheets: Sheet[] } | { error: 'limit' | 'invalid' | 'encoding' };

class LimitError extends Error {}
class EncodingError extends Error {}

// Allow a full ASCII CSV and up to four times the XLSX byte limit in workbook XML.
const maxTextUnits = previewLimits.csv;
const maxXmlBytes = 4 * previewLimits.xlsx;

// Extract only workbook XML. Bound both stored and inflated entries before allocating,
// then give SheetJS a stored ZIP so it never inflates the untrusted archive itself.
function workbookXml(bytes: Uint8Array) {
  let entries = 0, expanded = 0;
  const parts = unzipSync(bytes, { filter({ name, size, originalSize }) {
    if (++entries > 2048) throw new LimitError();
    if (!/^(?:\[Content_Types\]\.xml|_rels\/\.rels|xl\/[\w./-]+\.(?:xml|rels))$/i.test(name) || name.includes('..')) return false;
    expanded += Math.max(size, originalSize);
    if (!Number.isSafeInteger(expanded) || expanded > maxXmlBytes) throw new LimitError();
    return true;
  } });
  if (!parts['[Content_Types].xml'] || !parts['xl/workbook.xml']) throw new Error();
  return zipSync(parts, { level: 0 });
}

function csvText(bytes: Uint8Array) {
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
  for (const encoding of bom ? [bom] : ['utf-8', 'gb18030']) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      if (!text.includes('\0')) return text.replace(/(?:\r\n?|\n)$/, '');
    } catch { /* Try the next supported encoding. */ }
  }
  throw new EncodingError();
}

/** Only display strings cross the worker boundary. No HTML, hyperlinks, macros or formula evaluation. */
export function parseSheets(format: SheetFormat, bytes: Uint8Array): SheetResult {
  let cells = 0, characters = 0;
  function put(sheet: Sheet, row: number, column: number, value: string) {
    cells++;
    characters += value.length;
    if (row >= 300_000 || column >= 256 || cells > 900_000 ||
        value.length > 65_536 || characters > maxTextUnits) throw new LimitError();
    (sheet.rows[row] ??= [])[column] = value;
    sheet.columns = Math.max(sheet.columns, column + 1);
  }
  try {
    if (format === 'csv') {
      const sheet: Sheet = { name: 'CSV', rows: [], columns: 0 };
      Papa.parse<string[]>(csvText(bytes), {
        delimitersToGuess: [',', '\t', ';'],
        step({ data, errors }) {
          if (errors.some(e => e.type === 'Quotes')) throw new Error();
          const row = sheet.rows.length;
          data.forEach((value, column) => put(sheet, row, column, value));
        },
      });
      return { sheets: [sheet] };
    }

    const book = read(format === 'xlsx' ? workbookXml(bytes) : bytes, {
      type: 'array', cellHTML: false, cellFormula: true, cellText: true, bookVBA: false,
    });
    if (book.SheetNames.length > 64) throw new LimitError();
    const sheets: Sheet[] = [];
    for (const [index, name] of book.SheetNames.entries()) {
      if (book.Workbook?.Sheets?.[index]?.Hidden) continue;
      if (!Object.hasOwn(book.Sheets, name) || name.length > 255) throw new Error();
      const source = book.Sheets[name]!;
      const sheet: Sheet = { name, rows: [], columns: 0 };
      // Iterate real cells. The declared range may cover millions of empty rows.
      for (const address of Object.keys(source)) {
        if (!/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(address)) continue;
        const cell: CellObject = source[address];
        const { r, c } = utils.decode_cell(address);
        if (cell.v == null && !cell.f) continue;
        const text = cell.v == null ? '=' + cell.f : utils.format_cell(cell);
        put(sheet, r, c, text);
      }
      sheets.push(sheet);
    }
    if (!sheets.length) throw new Error();
    return { sheets };
  } catch (reason) {
    return { error: reason instanceof LimitError ? 'limit' : reason instanceof EncodingError ? 'encoding' : 'invalid' };
  }
}
