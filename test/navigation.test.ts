import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationCitation, forkLocation, parseRoute, routeHash, type Route } from '../src/web/navigation.ts';

const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
const notice = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

test('Markdown history citations only accept the exact conversation fragment', () => {
  assert.equal(conversationCitation('#' + id), true);
  for (const href of ['#' + id + ':notice:' + notice, '#' + id + ':turn:id', '#draft/' + id, '#settings', '#new',
    '/#' + id, 'https://example.test/#' + id, '#' + id + '\n', 'javascript:alert(1)', '#' + id + '?x'])
    assert.equal(conversationCitation(href), false);
});

test('every page has an address that reads back as the same page', () => {
  const routes: Route[] = [
    { kind: 'home' }, { kind: 'conversation', id }, { kind: 'draft', id }, { kind: 'new' }, { kind: 'new', workspaceId: 'haokun-stock' },
    { kind: 'schedule' }, { kind: 'schedule', tab: 'tasks' }, { kind: 'settings' },
    { kind: 'settings', tab: 'account' }, { kind: 'archive' },
  ];
  for (const route of routes) assert.deepEqual(parseRoute(routeHash(route)), route, JSON.stringify(route));
});
test('default tabs have the short address, and a notification marker is read but never written', () => {
  assert.equal(routeHash({ kind: 'schedule', tab: 'calendar' }), '#schedule');
  assert.equal(routeHash({ kind: 'settings', tab: 'workspaces' }), '#settings');
  assert.deepEqual(parseRoute(`#${id}:notice:${notice}`), { kind: 'conversation', id, notice });
  assert.equal(routeHash({ kind: 'conversation', id, notice }), `#${id}`);
});
test('old new-conversation links are entry points and never identify saved drafts', () => {
  for (const hash of ['#new', '#new:', '#new:%E0%A4%A', '#new:../a']) assert.deepEqual(parseRoute(hash), { kind: 'new' }, hash);
  assert.deepEqual(parseRoute('#new:%61'), { kind: 'new', workspaceId: 'a' });
});
test('return addresses point to the direct parent while dividers follow the local native run', () => {
  const runId = 'dsh:parent:turn:5';
  const childRunId = 'dsh:child:turn:5';
  const location = forkLocation({ sourceId: id, runId, childRunId });
  assert.equal(location.divider, childRunId);
  assert.equal(forkLocation({ sourceId: id, runId }).divider, runId);
  assert.deepEqual(parseRoute(routeHash(location.source)), { kind: 'conversation', id, turn: runId });
  for (const turn of ['# ?/%:中文', '/'.repeat(1024)]) {
    const route = { kind: 'conversation', id, turn } as const;
    assert.deepEqual(parseRoute(routeHash(route)), route);
  }
  for (const invalid of ['', '%00', '%E0%A4%A', 'x'.repeat(1025), encodeURIComponent('中'.repeat(342))]) {
    assert.deepEqual(parseRoute(`#${id}:turn:${invalid}`), { kind: 'home' });
  }
});
test('unknown or malformed addresses open the home page', () => {
  for (const hash of ['', '#', '#nothing', '#schedule:Bad', `#${id}x`, '#settings:x/y', '#draft/not-a-draft'])
    assert.deepEqual(parseRoute(hash), { kind: 'home' }, hash);
});
