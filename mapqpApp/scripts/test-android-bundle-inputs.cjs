// Run with MAPQP_GRADLE_BIN pointing to a Gradle executable to exercise incremental task caching.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { addBundleInputs } = require('../plugins/with-indoor-bundle-inputs');

test('the Android config plugin adds bundle inputs once', () => {
  const source = 'apply plugin: "com.android.application"\n';
  const once = addBundleInputs(source);
  assert.equal(addBundleInputs(once), once);
  assert.ok(once.startsWith(source));
});

test('Gradle rebuilds bundled assets after indoor maps are added, changed or removed',
  { skip: !process.env.MAPQP_GRADLE_BIN }, () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mapqp-gradle-inputs-'));
    const write = (relative, contents) => {
      const file = path.join(temp, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
    };
    const map = 'src/data/test.json';
    const floor = 'assets/floor-plans/test/floor-1.png';
    const pressure = 'private/pressure-profiles/test.json';
    const gradle = process.env.MAPQP_GRADLE_BIN;
    try {
      write('android/settings.gradle', "rootProject.name = 'mapqp-bundle-test'\ninclude ':app'\n");
      write('android/app/build.gradle', addBundleInputs(`
['Release', 'Debug'].each { variant ->
    tasks.register("createBundle\${variant}JsAndAssets") {
        outputs.file(layout.buildDirectory.file("bundles/\${variant}.txt"))
        doLast {
            def output = layout.buildDirectory.file("bundles/\${variant}.txt").get().asFile
            output.parentFile.mkdirs()
            output.text = 'bundled'
        }
    }
}
`));
      write(map, '{"revision":1}');
      write(pressure, '{"revision":1}');
      const run = (upToDate) => {
        const result = spawnSync(gradle, [':app:createBundleReleaseJsAndAssets', ':app:createBundleDebugJsAndAssets',
          '--offline', '--console=plain', '--no-watch-fs', '--gradle-user-home', path.join(temp, 'gradle-home')],
        { cwd: path.join(temp, 'android'), encoding: 'utf8', shell: process.platform === 'win32', timeout: 120000 });
        assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
        for (const variant of ['Release', 'Debug']) {
          const line = result.stdout.split(/\r?\n/).find((entry) => entry.trimStart().startsWith(`> Task :app:createBundle${variant}JsAndAssets`));
          assert.ok(line, result.stdout);
          assert.equal(line.includes('UP-TO-DATE'), upToDate, line);
        }
      };
      run(false);
      run(true);
      write(map, '{"revision":2}');
      run(false);
      write(floor, 'floor image');
      run(false);
      write(floor, 'updated floor image');
      run(false);
      fs.unlinkSync(path.join(temp, floor));
      run(false);
      write(pressure, '{"revision":2}');
      run(false);
      run(true);
    } finally {
      spawnSync(gradle, ['--stop', '--gradle-user-home', path.join(temp, 'gradle-home')],
        { cwd: path.join(temp, 'android'), shell: process.platform === 'win32', timeout: 30000, stdio: 'ignore' });
      // Windows may briefly keep a Gradle file locked after it exits; do not hide a test failure with a cleanup error.
      if (path.dirname(path.resolve(temp)) === path.resolve(os.tmpdir())) {
        try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temporary files */ }
      }
    }
  });
