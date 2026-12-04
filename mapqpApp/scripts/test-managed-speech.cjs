const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function harness({ platform = 'android', available = true, granted = true, stop = async () => {} } = {}) {
  const calls = [], spoken = [];
  let timeout;
  const native = {
    acquire(id) { calls.push(['acquire', id]); return granted; },
    release(id) { calls.push(['release', id]); },
  };
  const dependencies = {
    'react-native': { Platform: { OS: platform } },
    'expo-modules-core': { requireOptionalNativeModule: () => available ? native : null },
    'expo-speech': { speak: (text, options) => spoken.push({ text, options }), stop },
  };
  const exports = {};
  const source = fs.readFileSync('src/utils/managed-speech.ts', 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  vm.runInNewContext(js, { exports, console, setTimeout: fn => { timeout = fn; return 1; }, clearTimeout() {}, require: name => {
    assert.ok(name in dependencies, `Unexpected dependency ${name}`);
    return dependencies[name];
  } });
  return { ...exports, calls, spoken, expireFocus: () => timeout?.() };
}

for (const event of ['onDone', 'onStopped', 'onError']) {
  test(`Android focus is released on ${event} and the caller is notified`, () => {
    const h = harness(); let notified = 0;
    h.speakManaged('Turn', { [event]: () => notified++ }, true);
    assert.deepEqual(h.calls, [['acquire', 'speech-1']]);
    h.spoken[0].options[event](new Error('test'));
    assert.deepEqual(h.calls, [['acquire', 'speech-1'], ['release', 'speech-1']]);
    assert.equal(notified, 1);
  });
}

test('stale completion and stop cannot release a newer utterance', async () => {
  let finishStop;
  const h = harness({ stop: () => new Promise(resolve => { finishStop = resolve; }) });
  h.speakManaged('Old', {}, true);
  const stopped = h.stopManagedSpeech();
  h.speakManaged('New', {}, true);
  h.spoken[0].options.onStopped();
  finishStop(); await stopped;
  assert.deepEqual(h.calls, [['acquire', 'speech-1'], ['acquire', 'speech-2']]);
  h.spoken[1].options.onDone();
  assert.deepEqual(h.calls.at(-1), ['release', 'speech-2']);
});

test('stopping speech releases focus even when stopping fails', async () => {
  const h = harness({ stop: async () => { throw Error('failed'); } });
  h.speakManaged('Turn', {}, true);
  await assert.rejects(h.stopManagedSpeech(), /failed/);
  assert.deepEqual(h.calls.at(-1), ['release', 'speech-1']);
});

test('focus is released if the speech engine never reports completion', () => {
  const h = harness();
  h.speakManaged('Turn', {}, true);
  h.expireFocus();
  assert.deepEqual(h.calls.at(-1), ['release', 'speech-1']);
});

test('disabled, denied, unavailable and iOS speech do not hold Android focus', () => {
  for (const options of [{}, { granted: false }, { available: false }, { platform: 'ios' }]) {
    const h = harness(options);
    h.speakManaged('Turn', {}, options.granted === false || options.available === false || options.platform === 'ios');
    h.spoken[0].options.onDone();
    assert.equal(h.calls.filter(call => call[0] === 'release').length, 0);
    if (!options.granted && options.granted !== undefined) assert.equal(h.calls.length, 1);
    else assert.equal(h.calls.length, 0);
  }
});
