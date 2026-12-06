const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

function reader(moduleUri, resourceUri = 'file:///cache/floor.png') {
  const requests = [];
  const asset = uri => ({ downloadAsync: async () => ({ localUri: uri }) });
  const Asset = {
    fromModule(id) { requests.push(['module', id]); return asset(moduleUri); },
    fromURI(uri) { requests.push(['resource', uri]); return asset(resourceUri); },
  };
  class File {
    constructor(uri) { requests.push(['read', uri]); }
    async base64() { return 'Zm9v'; }
  }
  const file = path.join(__dirname, '../src/indoor/floor-plan-image.ts');
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, name => {
    if (name === 'expo-asset') return { Asset };
    if (name === 'expo-file-system') return { File };
    throw new Error(`Unexpected import: ${name}`);
  });
  return { read: exports.readFloorPlanImage, requests };
}

test('reads a downloaded floor image on development and iOS', async () => {
  const { read, requests } = reader('file:///cache/floor.png');
  assert.equal(await read(42), 'data:image/png;base64,Zm9v');
  assert.deepEqual(requests, [['module', 42], ['read', 'file:///cache/floor.png']]);
});

test('copies an Android release drawable before reading it', async () => {
  const { read, requests } = reader('assets_floorplans_unityhall_floor1');
  assert.equal(await read(42), 'data:image/png;base64,Zm9v');
  assert.deepEqual(requests, [['module', 42],
    ['resource', 'file:///android_res/drawable/assets_floorplans_unityhall_floor1.png'],
    ['read', 'file:///cache/floor.png']]);
});

test('reports missing assets rather than displaying an empty image', async () => {
  const { read } = reader(null);
  await assert.rejects(read(42), /no local file/);
});
