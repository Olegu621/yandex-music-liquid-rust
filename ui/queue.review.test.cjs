// Run with node --test ui/queue.review.test.cjs from the repository root.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const start = source.indexOf('  function syncQueueToAndroid()');
const end = source.indexOf('  function buildPlaybackSnapshotPayload()', start);
assert.ok(start >= 0 && end > start, 'Adapt function boundaries if app.js changed');

function captureQueue(queueIndex) {
  const state = {
    queue: Array.from({length: 220}, (_, i) => ({id: String(i + 1)})),
    queueIndex, repeat: 'off', likedIds: new Set(),
  };
  let received;
  const AndroidBridge = {
    syncQueue(_base, raw, index) { received = {queue: JSON.parse(raw), index}; },
  };
  const ctx = {
    state, engineBase: 'http://localhost/test', isAndroidNative: () => true,
    window: {location: {origin: 'http://localhost'}, AndroidBridge},
    artistNames: () => '', coverUrl: () => '',
  };
  vm.runInNewContext(source.slice(start, end), ctx);
  ctx.syncQueueToAndroid();
  assert.ok(received, 'AndroidBridge.syncQueue was never called');
  return received;
}

for (const n of [1, 149, 150, 151, 181, 220]) {
  test('Android queue includes track ' + n + ' and its successor if present', () => {
    const {queue, index} = captureQueue(n - 1);
    assert.equal(queue[index]?.id, String(n), 'Current track at the supplied index');
    if (n < 220) assert.equal(queue[index + 1]?.id, String(n + 1), 'Next track');
  });
}
