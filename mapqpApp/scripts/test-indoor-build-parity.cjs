const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const { compile } = require('./load-indoor-modules.cjs');

test('an indoor room launch works the same with and without the development global', () => {
  for (const development of [false, true]) {
    const exports = {};
    vm.runInNewContext(compile('src/indoor/indoor-launch.ts', ts.ModuleKind.CommonJS), { exports, __DEV__: development });
    const launch = { mode: 'standard', destination: { kind: 'room', doorwayIds: ['door'] } };
    assert.equal(exports.prepareIndoorLaunch(launch, 'outdoor'), false);
    assert.equal(exports.prepareIndoorLaunch(launch, ''), true);
    assert.equal(exports.readIndoorLaunch(), launch);
    exports.clearIndoorLaunch(launch);
    assert.equal(exports.readIndoorLaunch(), undefined);
  }
});
