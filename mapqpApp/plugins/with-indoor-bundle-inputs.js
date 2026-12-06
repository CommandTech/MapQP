const { withAppBuildGradle } = require('expo/config-plugins');

const marker = '// mapqp-indoor-bundle-inputs';
const gradle = `
${marker}
// React Native's bundle task tracks JavaScript and TypeScript, but not imported data and assets.
// Track these paths so incremental APK and app-bundle builds pick up added or changed resources.
tasks.configureEach { task ->
    if (task.name.startsWith("createBundle") && task.name.endsWith("JsAndAssets")) {
        task.inputs.files(fileTree(dir: rootProject.file(".."), includes: [
            "src/**/*.json", "src/**/*.html", "assets/**/*", "private/pressure-profiles/**/*.json"
        ])).withPropertyName("mapqpIndoorBundleInputs")
            .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
    }
}
`;

function addBundleInputs(contents) {
  return contents.includes(marker) ? contents : `${contents.trimEnd()}\n${gradle}`;
}

module.exports = function withIndoorBundleInputs(config) {
  return withAppBuildGradle(config, (mod) => {
    if (mod.modResults.language !== 'groovy') throw new Error('Indoor bundle inputs require Groovy app/build.gradle');
    mod.modResults.contents = addBundleInputs(mod.modResults.contents);
    return mod;
  });
};
module.exports.addBundleInputs = addBundleInputs;
