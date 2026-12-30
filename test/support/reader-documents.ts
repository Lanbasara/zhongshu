import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { utils, write } from 'xlsx';

/** A small, two-page PDF with different graphics and selectable text on each page. */
function samplePdf() {
  const page = (contents: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 560] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contents} 0 R >>`;
  const stream = (label: string, width: number) => {
    const body = `0.3 0.35 0.8 rg 36 433 ${width} 18 re f\n0.1 g BT /F1 24 Tf 36 480 Td (${label}) Tj ET\n`;
    return `<< /Length ${body.length} >>\nstream\n${body}endstream`;
  };
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    page(5), stream('Inventory 01', 120), page(7), stream('Inventory 02', 275),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((value, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${value}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  return Buffer.from(pdf + `xref\n0 8\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

export function readerDocuments() {
  const book = utils.book_new();
  utils.book_append_sheet(book, utils.aoa_to_sheet([
    ['编号', '品名', '数量', '占比', '备注'],
    ['001', '铅笔', 36, { t: 'n', z: '0.0%', v: 0.75 }, '第一批'],
    ['002', '橡皮', 12, { t: 'n', z: '0.0%', v: 0.25 }, '第二批'],
  ]), '库存');
  utils.book_append_sheet(book, utils.aoa_to_sheet([['合计', { t: 'n', f: 'SUM(库存!C2:C3)', v: 48 }]]), '汇总');
  const csv = ['编号,说明,数量', '001,"蓝色,加长",36', '002,"第一行\r\n第二行",12', '003,"<b>原文</b>",=1+2',
    ...Array.from({ length: 98 }, (_, i) => `${i + 4},记录,${i + 4}`)].join('\r\n');
  return new Map<string, Buffer>([
    ['库存.xlsx', Buffer.from(write(book, { type: 'array', bookType: 'xlsx', compression: true }))],
    ['库存.xls', Buffer.from(write(book, { type: 'array', bookType: 'xls' }))],
    ['明细.csv', Buffer.from('\ufeff' + csv + '\r\n')], ['清单.pdf', samplePdf()],
    ['坏表.xlsx', Buffer.from('PK\x03\x04broken')], ['报告.html', Buffer.from('<a href="库存.xlsx">库存底稿</a>')],
  ]);
}

export function writeReaderDocuments(root: string, cwd: string) {
  if (cwd !== join(root, 'workspace-a') || realpathSync(cwd) !== cwd) throw new Error('fixture_workspace_a_required');
  const files = readerDocuments();
  for (const [name, bytes] of files) writeFileSync(join(cwd, name), bytes, { flag: 'wx', mode: 0o600 });
  return [...files.keys()].map(name => `[${name}](${name})`).join(' · ');
}
