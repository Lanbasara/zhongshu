import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { utils, write } from 'xlsx';
import { parseSheets } from '../src/web/sheet-data.ts';
import { readerDocuments } from './support/reader-documents.ts';

test('both Excel formats preserve Chinese names, display numbers and stored formula results', () => {
  const files = readerDocuments();
  for (const format of ['xls', 'xlsx'] as const) {
    const result = parseSheets(format, new Uint8Array(files.get('库存.' + format)!));
    assert.ok('sheets' in result);
    assert.deepEqual(result.sheets.map(sheet => sheet.name), ['库存', '汇总']);
    assert.deepEqual(result.sheets[0]?.rows[1], ['001', '铅笔', '36', '75.0%', '第一批']);
    assert.deepEqual(result.sheets[1]?.rows, [['合计', '48']]);
  }
});

test('sparse Excel worksheets do not expand the declared range or evaluate formulas', () => {
  const book = utils.book_new();
  utils.book_append_sheet(book, {
    '!ref': 'C3:C3', C3: { t: 'n', f: '2+3' },
  }, '间隔');
  utils.book_append_sheet(book, {}, '空白');
  utils.book_append_sheet(book, utils.aoa_to_sheet([['hidden']]), '隐藏');
  utils.book_set_sheet_visibility(book, 2, 1);
  const bytes = new Uint8Array(write(book, { type: 'array', bookType: 'xlsx' }));
  const result = parseSheets('xlsx', bytes);
  assert.ok('sheets' in result);
  assert.equal(result.sheets.length, 2);
  assert.equal(result.sheets[0]?.columns, 3);
  assert.equal(result.sheets[0]?.rows[2]?.[2], '=2+3');
  assert.equal(result.sheets[1]?.rows.length, 0);
});

test('CSV keeps quoted values, escaped quotes, line breaks and literal markup and formulas', () => {
  const files = readerDocuments();
  const result = parseSheets('csv', files.get('明细.csv')!);
  assert.ok('sheets' in result);
  const rows = result.sheets[0]!.rows;
  assert.equal(rows.length, 102);
  assert.deepEqual(rows.slice(0, 4), [
    ['编号', '说明', '数量'], ['001', '蓝色,加长', '36'], ['002', '第一行\r\n第二行', '12'], ['003', '<b>原文</b>', '=1+2'],
  ]);
  for (const bytes of [Buffer.from('\ufeff中文;"a""b"', 'utf16le'), Buffer.from('d6d0cec43b226122226222', 'hex')]) {
    assert.deepEqual(parseSheets('csv', bytes), { sheets: [{ name: 'CSV', columns: 2, rows: [['中文', 'a"b']] }] });
  }
  assert.deepEqual(parseSheets('csv', Buffer.alloc(0)), { sheets: [{ name: 'CSV', columns: 0, rows: [] }] });
});

test('a full 24 MiB CSV preserves rows beyond the old row, cell and text limits', () => {
  const row = '001,' + 'a'.repeat(120) + ',42\n';
  const bytes = Buffer.from(row.repeat(196_608));
  assert.equal(bytes.length, 24 * 1024 * 1024);
  const result = parseSheets('csv', bytes);
  assert.ok('sheets' in result);
  const sheet = result.sheets[0]!;
  assert.equal(sheet.rows.length, 196_608);
  assert.deepEqual(sheet.rows.at(-1), ['001', 'a'.repeat(120), '42']);
});

test('damaged, undecodable or excessively large tables fail without returning partial cells', () => {
  assert.deepEqual(parseSheets('xlsx', readerDocuments().get('坏表.xlsx')!), { error: 'invalid' });
  assert.deepEqual(parseSheets('csv', Buffer.from('a,"unclosed')), { error: 'invalid' });
  assert.deepEqual(parseSheets('csv', Buffer.from([0x81])), { error: 'encoding' });
  assert.deepEqual(parseSheets('csv', Buffer.from('a,'.repeat(256) + 'b')), { error: 'limit' });
  assert.deepEqual(parseSheets('csv', Buffer.from('a'.repeat(65537))), { error: 'limit' });
  const large = zipSync({ 'xl/workbook.xml': new Uint8Array(96 * 1024 * 1024 + 1) }, { level: 1 });
  assert.deepEqual(parseSheets('xlsx', large), { error: 'limit' });
});
