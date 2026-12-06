const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { compile, loadIndoor } = require('./load-indoor-modules.cjs');

for (const development of [false, true]) test(`outdoor approach feeds indoor calibration without entry prompts (__DEV__=${development})`, async () => {
  const calibration = loadIndoor('outdoor-calibration');
  calibration.clearOutdoorEvidence();
  const slots = [];
  let cursor = 0, effects = [], rawFix, steps;
  const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const memo = (fn, deps) => {
    const i = cursor++, prev = slots[i];
    if (!prev || !same(prev.deps, deps)) slots[i] = { deps, value: fn() };
    return slots[i].value;
  };
  const react = {
    useMemo: memo,
    useCallback: (fn, deps) => memo(() => fn, deps),
    useRef: value => memo(() => ({ current: value }), []),
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { value: typeof initial === 'function' ? initial() : initial };
      return [slots[i].value, value => { slots[i].value = typeof value === 'function' ? value(slots[i].value) : value; }];
    },
    useEffect(fn, deps) {
      const i = cursor++, prev = slots[i];
      if (!prev || !same(prev.deps, deps)) effects.push(() => {
        prev?.cleanup?.();
        slots[i] = { deps, cleanup: fn() };
      });
    },
    useSyncExternalStore(_subscribe, get) { cursor++; return get(); },
  };
  const state = () => ({ key: '', tracks: {}, suppressed: {}, readings: { received: 0, accepted: 0, rejected: 0 } });
  const detector = {
    DETECTION_THRESHOLDS: {}, doorwayGates: () => [], emptyTrace: {}, initialDetector: state,
    traceEntry: () => ({}), appendTrace: t => t,
    updateDetector: (prev, event) => event.type === 'reset' ? { ...state(), key: event.key } :
      event.type === 'fix' ? { ...prev, lastFix: event.fix, proposal: { id: 1, entranceId: 'door', strength: 'auto' } } :
      event.type === 'steps' ? { ...prev, steps: { total: event.total, at: event.at } } : prev,
  };
  const output = [];
  const dependencies = {
    react,
    'expo-sensors': { Pedometer: { isAvailableAsync: async () => true, getPermissionsAsync: async () => ({ granted: true }) } },
    'react-native': { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) }, Share: {} },
    '../indoor/combined-journey': { entranceProximity: () => ({ proximity: 'near', poorAccuracy: false }) },
    '../indoor/entrance-detection': detector,
    '../indoor/automation-session': { automationSession: { subscribe() {}, get: () => false }, recordAutomation() {} },
    '../indoor/private-data': { loadPrivateIndoorData: () => ({ packages: [{ buildingId: 'unity' }] }) },
    '../indoor/raw-location': { subscribeRawFixes: callback => { rawFix = callback; return () => {}; } },
    '../indoor/outdoor-calibration': calibration,
    '../indoor/step-session': { observeStepSession() {}, joinStepSession: callback => { steps = callback; return { session: 1, leave() {} }; } },
  };
  const exports = {};
  vm.runInNewContext(compile('src/hooks/use-entrance-detection.ts', ts.ModuleKind.CommonJS), {
    exports, __DEV__: development, Date, setInterval: () => 1, clearInterval() {},
    require(name) { if (!(name in dependencies)) throw new Error(`Unexpected import: ${name}`); return dependencies[name]; },
  });
  const input = { journey: { id: 1, phase: 'outdoor', entrance: { id: 'door' }, destination: { buildingId: 'unity' } },
    owns: true, focused: true, readerEnabled: false, readerKnown: true, speak: text => output.push(text),
    confirmEntry: () => output.push('entry'), confirmAutomaticEntry: () => output.push('automatic entry'), switchEntrance: async () => ({ ok: true }) };
  function render() {
    cursor = 0; effects = [];
    const result = exports.useEntranceDetection(input);
    const pending = effects; effects = []; pending.forEach(fn => fn());
    return result;
  }
  render();
  await new Promise(resolve => setImmediate(resolve));
  const now = Date.now();
  const fix = { latitude: 42, longitude: -71, accuracy: 3, timestamp: now, receivedAt: now };
  rawFix(fix);
  steps({ total: 5, session: 1 });
  const result = render();
  assert.equal(result.prompt, undefined);
  assert.deepEqual(output, []);
  assert.equal(calibration.outdoorEvidence().fixes.length, 1);
  assert.equal(calibration.outdoorEvidence().steps.length, 1);

  // Evaluate the actual indoor panel initializer with the evidence gathered by the hook.
  const file = path.join(__dirname, '../src/components/indoor-navigation-panel.tsx');
  const source = fs.readFileSync(file, 'utf8');
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let initializer;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(parsed) === '[outdoor]') initializer = node.initializer.getText(parsed);
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  assert.ok(initializer);
  const expression = ts.transpileModule(`result = ${initializer}`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  const context = { result: undefined, __DEV__: development, combined: { entrance: { latitude: 42, longitude: -71 } },
    approachCalibration: calibration.approachCalibration, POSITIONING: { stepMeters: .7 }, useState: init => [init()], Date };
  vm.runInNewContext(expression, context);
  assert.equal(context.result[0].fixes, 1);
  assert.equal(context.result[0].steps, 1);
  calibration.clearOutdoorEvidence();
});
