// Resolve the same indoor data for debug and release builds. Diagnostics are explicitly opt-in.
const fs = require('node:fs');
const path = require('node:path');

const MODULE_NAME = 'mapqp-private';

function resolvePrivateData(projectRoot, env = process.env) {
  const runtime = path.join(projectRoot, 'private', 'runtime-index.ts');
  const development = path.join(projectRoot, 'private', 'index.ts');
  if (env.MAPQP_PRIVATE_DATA === '1' && fs.existsSync(development)) {
    return { file: development, reason: 'indoor maps and optional diagnostics included' };
  }
  return { file: runtime, reason: 'indoor maps included' };
}

module.exports = { MODULE_NAME, resolvePrivateData };
