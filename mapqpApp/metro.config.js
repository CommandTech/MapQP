/**
 * Metro configuration
 * https://reactnative.dev/docs/metro
 *
 * @type {import('metro-config').MetroConfig}
 */

const { getDefaultConfig } = require('expo/metro-config');
const { MODULE_NAME, resolvePrivateData } = require('./scripts/private-data-resolver.cjs');
const { syncPrivateData } = require('./scripts/sync-private-data.cjs');
const path = require('node:path');

const config = getDefaultConfig(__dirname);

// Refresh the static asset manifest before bundling. All builds include the same indoor maps; field
// diagnostics require an explicit opt-in.
syncPrivateData(path.join(__dirname, "private"));
const privateData = resolvePrivateData(__dirname);
if (process.env.MAPQP_PRIVATE_DATA === '1') console.log(`[mapqp-private] ${privateData.reason}`);
const defaultResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === MODULE_NAME) return { type: 'sourceFile', filePath: privateData.file };
  return defaultResolveRequest
    ? defaultResolveRequest(context, moduleName, platform)
    : context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
