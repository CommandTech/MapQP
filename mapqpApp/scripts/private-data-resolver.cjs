// Decides which file the "mapqp-private" import resolves to (used by metro.config.js).
//
// Private building data (real floor plans and mapping packages) is included only when ALL of these hold:
//   1. the developer opted in with MAPQP_PRIVATE_DATA=1 (no inclusion by default),
//   2. the bundle is not a production build (NODE_ENV is not "production"; `expo export` sets it),
//   3. the generated private/index.ts exists (run scripts/sync-private-data.cjs).
// Otherwise the committed empty stub is used, so builds work without private files and production exports never
// contain them. This does not rely on __DEV__ dead-code elimination.
const fs = require('node:fs');
const path = require('node:path');

const MODULE_NAME = 'mapqp-private';

function resolvePrivateData(projectRoot, env = process.env) {
  const stub = path.join(projectRoot, 'src', 'indoor', 'private-data-stub.ts');
  const index = path.join(projectRoot, 'private', 'index.ts');
  if (env.MAPQP_PRIVATE_DATA !== '1') return { file: stub, reason: 'MAPQP_PRIVATE_DATA is not 1' };
  if (env.NODE_ENV === 'production') return { file: stub, reason: 'production build' };
  if (!fs.existsSync(index)) return { file: stub, reason: 'private/index.ts not found (run scripts/sync-private-data.cjs)' };
  return { file: index, reason: 'private data included (development)' };
}

module.exports = { MODULE_NAME, resolvePrivateData };
