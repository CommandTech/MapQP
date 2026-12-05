// Node-side copies of the app's indoor modules (src/indoor/*.ts), transpiled on demand, for development scripts.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const APP = path.join(__dirname, '..');

function compile(file, moduleKind) {
  return ts.transpileModule(fs.readFileSync(path.join(APP, file), 'utf8'), {
    compilerOptions: { module: moduleKind, target: ts.ScriptTarget.ES2020 },
  }).outputText;
}

const loaded = new Map();
function loadIndoor(name) {
  if (loaded.has(name)) return loaded.get(name);
  const exports = {};
  loaded.set(name, exports);
  new Function('exports', 'require', compile(`src/indoor/${name}.ts`, ts.ModuleKind.CommonJS))(
    exports, (request) => loadIndoor(request.replace(/^\.\//, '')));
  return exports;
}

module.exports = { compile, loadIndoor };
