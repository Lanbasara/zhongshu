import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replaceQuery, slashAt } from '../src/web/patterns/skill-query.ts';

test('inserting a skill at the caret preserves every character of a prefilled question', () => {
  const label = '⬡ 查旧话';
  for (const prefix of ['', '另一个问题\n', '🐳 ']) {
    for (const suffix of ['蓝单第二批的最终决定是什么，是否已经发货？', 'BC17 release?', '123', '🐳', ' 原文', '\n原文', '']) {
      const typed = prefix + '/Recall';
      const value = typed + suffix;
      const range = slashAt(value, typed.length);
      assert.deepEqual(range, { start: prefix.length, end: typed.length, query: 'recall' });
      const { text, end, caret } = replaceQuery(value, range!, label);
      const space = /^\s/u.test(suffix) ? '' : ' ';
      assert.equal(text, prefix + label + space + suffix);
      assert.equal(text.slice(prefix.length, end), label);
      assert.equal(caret, end + (suffix.startsWith('\n') ? 0 : 1));
    }
  }
});

test('slash completion skips paths and URLs and permits a partial query before existing text', () => {
  assert.equal(slashAt('/folder/file', 3), null);
  assert.equal(slashAt('https://example.test', 14), null);
  assert.equal(slashAt('abc/x', 5), null);
  assert.deepEqual(slashAt('/查旧话正文', 2), { start: 0, end: 2, query: '查' });
  assert.deepEqual(slashAt('/未发草稿', 1), { start: 0, end: 1, query: '' });
});
