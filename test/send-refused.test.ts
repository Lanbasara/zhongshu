import assert from 'node:assert/strict';
import test from 'node:test';
import { RequestError, sendRefused } from '../src/web/workbench-client.ts';
import { isCompactCommand } from '../src/shared/content.ts';

test('only a standalone leading /compact word invokes compaction, including pasted commands with trailing text', () => {
  for (const text of ['/compact', '  /compact  不要发送', '/compact\nsecond line']) assert.equal(isCompactCommand(text), true);
  for (const text of ['解释 /compact', '/compactly', '/compact/path', 'https://a/compact', '⬡ compact', '/压缩'])
    assert.equal(isCompactCommand(text), false);
  assert.equal(sendRefused(new RequestError('compact_busy', 409)), true);
});

test('a send refused before it was recorded gives the input back; an unknown outcome does not', () => {
  assert.equal(sendRefused(new RequestError('file_reference_unavailable', 409)), true);
  assert.equal(sendRefused(new RequestError('invalid_request', 400)), true);
  assert.equal(sendRefused(new RequestError('message_images_too_large', 413)), true);
  assert.equal(sendRefused(new RequestError('request_failed', 502)), false);
  assert.equal(sendRefused(new RequestError('empty_response')), false);
  assert.equal(sendRefused(new TypeError('Failed to fetch')), false);
});
