import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

function exists(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    try {
      accessSync(file, constants.F_OK);
      return process.platform === 'win32';
    } catch {
      return false;
    }
  }
}

export function findBrowserExecutable() {
  if (process.env.CHROME) return process.env.CHROME;
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    const candidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      local && join(local, 'Google\\Chrome\\Application\\chrome.exe'),
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      local && join(local, 'Microsoft\\Edge\\Application\\msedge.exe')
    ].filter(Boolean);
    return candidates.find(exists) || 'chrome';
  }
  if (process.platform === 'darwin') {
    const mac = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    ];
    return mac.find(exists) || mac[0];
  }
  for (const bin of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (exists(bin)) return bin;
  }
  return 'chromium';
}

export async function withChromium(url, callback, { waitFor = 'Boolean(window.tnStudio)' } = {}) {
  const executable = findBrowserExecutable();
  const profile = await mkdtemp(join(tmpdir(), 'tn-studio-chromium-'));
  const browser = spawn(executable, [
    '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--window-size=1500,1030', '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  let sequence = 0, buffered = '';
  function fail(error) {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  }
  browser.on('error', fail);
  browser.on('exit', code => fail(Error('Chromium exited (' + code + ')')));
  browser.stdio[3].on('error', fail);
  browser.stdio[4].setEncoding('utf8');
  browser.stdio[4].on('data', chunk => {
    buffered += chunk;
    let stop;
    while ((stop = buffered.indexOf('\0')) >= 0) {
      const message = JSON.parse(buffered.slice(0, stop));
      buffered = buffered.slice(stop + 1);
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      if (message.error) request.reject(Error(message.error.message));
      else request.resolve(message.result);
    }
  });
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error(method + ' timed out'));
      }, 45_000);
      pending.set(id, {
        resolve(result) { clearTimeout(timer); resolve(result); },
        reject(error) { clearTimeout(timer); reject(error); }
      });
      browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  try {
    const { targetInfos } = await send('Target.getTargets');
    const blank = targetInfos.find(target => target.type === 'page' && target.url === 'about:blank');
    const { targetId } = blank || await send('Target.createTarget', { url: 'about:blank' });
    await send('Target.activateTarget', { targetId });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const command = (method, params) => send(method, params, sessionId);
    const evaluate = async expression => {
      const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    await command('Page.navigate', { url });
    const deadline = Date.now() + 25_000;
    while (true) {
      const ready = await evaluate(waitFor).catch(() => false);
      if (ready) break;
      if (Date.now() > deadline) {
        throw Error(await evaluate("document.querySelector('#status')?.textContent || 'Editor failed to load'").catch(() => 'Editor failed to load'));
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return await callback({
      evaluate, command,
      async frame(index) {
        const data = await evaluate(`window.tnStudio.renderFrame(${index})`);
        return Buffer.from(data.split(',')[1], 'base64');
      }
    });
  } finally {
    if (browser.exitCode === null && browser.signalCode === null && browser.pid) {
      browser.kill('SIGTERM');
      await once(browser, 'exit').catch(() => {});
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
