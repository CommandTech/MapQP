const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const ts = require('typescript');

const chrome = [process.env.CHROME_PATH, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find(p => p && fs.existsSync(p));

test('Unity Hall editor creates, connects, exports, deletes, and undoes graph changes', { skip: !chrome, timeout: 45000 }, async () => {
  const root = path.resolve(__dirname, '..');
  const tempRoot = path.resolve(os.tmpdir());
  const profile = fs.mkdtempSync(path.join(tempRoot, 'mapqp-editor-test-'));
  const child = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-extensions',
    '--disable-background-networking', '--remote-debugging-pipe', `--user-data-dir=${profile}`, 'about:blank'],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
  let buffer = '', nextId = 0;
  const pending = new Map();
  child.stdio[4].on('data', chunk => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const part = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!part) continue;
      const message = JSON.parse(part), callback = pending.get(message.id);
      if (callback) { pending.delete(message.id); message.error ? callback.reject(new Error(message.error.message)) : callback.resolve(message.result); }
    }
  });
  function send(method, params = {}, sessionId) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  }
  try {
    const target = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    await send('Page.navigate', { url: pathToFileURL(path.join(root, 'tools/unity-hall-editor.html')).href }, sessionId);
    async function evaluate(expression, awaitPromise = false) {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, sessionId);
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    }
    async function until(expression) {
      for (let i = 0; i < 100; i++) { if (await evaluate(expression)) return; await new Promise(resolve => setTimeout(resolve, 50)); }
      throw new Error(`Timed out waiting for ${expression}`);
    }
    await until("document.readyState === 'complete' && !!document.querySelector('#fileInput')");
    const { root: documentNode } = await send('DOM.getDocument', {}, sessionId);
    const { nodeId } = await send('DOM.querySelector', { nodeId: documentNode.nodeId, selector: '#fileInput' }, sessionId);
    await send('DOM.setFileInputFiles', { nodeId, files: [path.join(root, 'src/data/unity-hall-route-points.json')] }, sessionId);
    await until("document.querySelector('#floorTitle').textContent === 'Floor 1'");
    assert.ok(await evaluate("document.querySelectorAll('#map .node').length > 20"));
    assert.ok(await evaluate("document.querySelectorAll('#map .edge').length > 20"));
    if (process.env.MAPQP_EDITOR_SCREENSHOT) {
      const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
      fs.writeFileSync(process.env.MAPQP_EDITOR_SCREENSHOT, Buffer.from(shot.data, 'base64'));
    }
    await evaluate("window.confirm=()=>true; document.querySelector('#addBtn').click()");
    const coords = await evaluate("(()=>{const r=document.querySelector('#map').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()");
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: coords.x, y: coords.y, button: 'left', clickCount: 1 }, sessionId);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: coords.x, y: coords.y, button: 'left', clickCount: 1 }, sessionId);
    assert.equal(await evaluate("document.querySelector('#nodeId').value"), 'floor-1-node-1');
    await evaluate("document.querySelector('#nodeId').value='floor-1-door-test'; document.querySelector('#nodeKind').value='door'; document.querySelector('#nodeRoom').value='999'; document.querySelector('#nodeForm').requestSubmit()");
    assert.equal(await evaluate("document.querySelector('#nodeId').value"), 'floor-1-door-test');
    await evaluate("document.querySelector('#connectBtn').click(); Array.from(document.querySelectorAll('.node-item')).find(x=>x.textContent.includes('floor-1-hall-1')).click()");
    assert.equal(await evaluate("document.querySelector('#inspector h2').textContent"), 'Connection');
    await evaluate("document.querySelector('#edgeKind').value='door'; document.querySelector('#edgeForm').requestSubmit(); document.querySelector('#search').value='floor-1-door-test'; document.querySelector('#search').dispatchEvent(new Event('input')); document.querySelector('.node-item').click()");
    const beforeMove = await evaluate("document.querySelector('#nodeLat').value");
    const nodeCoords = await evaluate("(()=>{const n=Array.from(document.querySelectorAll('#map .node')).find(n=>n.querySelector('title').textContent.includes('floor-1-door-test')); const r=n.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: nodeCoords.x, y: nodeCoords.y, button: 'left', clickCount: 1 }, sessionId);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: nodeCoords.x + 20, y: nodeCoords.y + 15, button: 'left', buttons: 1 }, sessionId);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: nodeCoords.x + 20, y: nodeCoords.y + 15, button: 'left', clickCount: 1 }, sessionId);
    assert.notEqual(await evaluate("document.querySelector('#nodeLat').value"), beforeMove);
    await evaluate("document.querySelector('#connectBtn').click(); Array.from(document.querySelectorAll('.floor')).find(x=>x.textContent.includes('Floor 2')).click(); document.querySelector('#search').value='floor-2-hall-1'; document.querySelector('#search').dispatchEvent(new Event('input')); document.querySelector('.node-item').click(); document.querySelector('#edgeKind').value='elevator'; document.querySelector('#edgeSeconds').value='8'; document.querySelector('#edgeForm').requestSubmit(); const original=URL.createObjectURL; URL.createObjectURL=blob=>{window.exportBlob=blob;return original(blob)}; HTMLAnchorElement.prototype.click=function(){}; document.querySelector('#exportBtn').click()");
    const result = JSON.parse(await evaluate('window.exportBlob.text()', true));
    const original = JSON.parse(fs.readFileSync(path.join(root, 'src/data/unity-hall-route-points.json'), 'utf8'));
    assert.deepEqual(result.mapping, original.mapping);
    assert.deepEqual(result.pressureProfile, original.pressureProfile);
    assert.deepEqual(result.connections['floor-1-stop-e1'], original.connections['floor-1-stop-e1']);
    assert.ok(result.nodes.some(node => node[0] === 'floor-1-door-test'));
    assert.ok(result.rooms.some(room => room.number === '999' && room.doors.includes('floor-1-door-test')));
    assert.ok(result.connections['floor-1-door-test'].some(edge => edge.to === 'floor-1-hall-1' && edge.kind === 'door'));
    assert.ok(result.connections['floor-1-door-test'].some(edge => edge.to === 'floor-2-hall-1' && edge.kind === 'elevator' && edge.seconds === 8));
    const options = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 };
    const compile = file => ts.transpileModule(fs.readFileSync(path.join(root, 'src/utils', file), 'utf8'), { compilerOptions: options }).outputText;
    const directions = { exports: {} }; vm.runInNewContext(compile('navigation-directions.ts'), directions);
    function requireStub(id) { if (id === './navigation-directions') return directions.exports; throw new Error(id); }
    requireStub.context = directory => { const context = () => result; context.keys = () => directory === '../data' ? ['./unity.json'] : []; return context; };
    const indoor = { exports: {}, require: requireStub }; vm.runInNewContext(compile('indoor-routing.ts'), indoor);
    const entrance = result.nodes.find(node => node[0] === result.entrances[0].node);
    const route = indoor.exports.getIndoorRoomRoute('unity-hall', 'floor-1-room-999', { latitude: entrance[1], longitude: entrance[2] }, false, 2);
    assert.equal(route.destination.label, 'Unity Hall 999, Floor 1');
    await evaluate("document.querySelector('#undoBtn').click(); document.querySelector('#redoBtn').click(); Array.from(document.querySelectorAll('.floor')).find(x=>x.textContent.includes('Floor 1')).click(); document.querySelector('#search').value='floor-1-door-test'; document.querySelector('#search').dispatchEvent(new Event('input')); document.querySelector('.node-item').click(); document.querySelector('#deleteNode').click()");
    assert.equal(await evaluate("document.querySelectorAll('.node-item').length"), 0);
    await evaluate("document.querySelector('#exportBtn').click()");
    const deleted = JSON.parse(await evaluate('window.exportBlob.text()', true));
    assert.ok(!deleted.nodes.some(node => node[0] === 'floor-1-door-test'));
    assert.ok(!deleted.rooms.find(room => room.number === '999').doors.includes('floor-1-door-test'));
    await evaluate("document.querySelector('#undoBtn').click()");
    assert.equal(await evaluate("document.querySelectorAll('.node-item').length"), 1);
    await evaluate("document.querySelector('#addBtn').click()");
    const edgeCoords = await evaluate("(()=>{const e=document.querySelector('#map .edge-hit'),r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: edgeCoords.x, y: edgeCoords.y, button: 'left', clickCount: 1 }, sessionId);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: edgeCoords.x, y: edgeCoords.y, button: 'left', clickCount: 1 }, sessionId);
    assert.equal(await evaluate("document.querySelector('#nodeId').value"), 'floor-1-node-1');
  } finally {
    child.kill();
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 3000))]);
    if (path.dirname(profile) === tempRoot && path.basename(profile).startsWith('mapqp-editor-test-')) {
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Chrome may still be releasing its profile. */ }
    }
  }
});
