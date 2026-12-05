/**
 * Metro configuration
 * https://reactnative.dev/docs/metro
 *
 * @type {import('metro-config').MetroConfig}
 */

const { getDefaultConfig } = require('expo/metro-config');
const { MODULE_NAME, resolvePrivateData } = require('./scripts/private-data-resolver.cjs');

const config = getDefaultConfig(__dirname);

// "mapqp-private" resolves to local private indoor data only in opted-in development bundles; everywhere else
// (including every production export) it resolves to an empty committed stub. See scripts/private-data-resolver.cjs.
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
