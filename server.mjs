import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJobs } from './tools/export-jobs.mjs';
import { handleAudioImport } from './tools/import-audio.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const packsManifest = JSON.parse(await readFile(path.join(root, 'packs.json'), 'utf8'));
const packsMap = new Map();
for (const entry of packsManifest.packs) {
  const scenesData = JSON.parse(await readFile(path.join(root, entry.manifest), 'utf8'));
  packsMap.set(entry.id, { ...entry, scenes: scenesData.scenes });
}

const args = process.argv.slice(2);
const lan = args.includes('--lan');
const shouldOpen = args.includes('--open');
let port = 4210;
const portFlag = args.indexOf('--port');
if (portFlag >= 0 && args[portFlag + 1]) port = Number(args[portFlag + 1]);
else {
  const positional = args.find(a => /^\d+$/.test(a));
  if (positional) port = Number(positional);
}

const handleExport = exportJobs(root, packsMap, { lan });

const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4'
};

const allowed = /^\/(?:index\.html|packs\.json|web\/[^/]+|packs\/(?:tn2109|tn2209)\/(?:scenes\.json|sources_manifest\.json|qa\/summary\.json|ir\/project\.json|scene\/[^/]+|posters\/[^/]+|media\/[^/]+|sources\/(?:audio|image|fonts|browser\/(?:1473\/)?[^/]+)\/[^/]+|sources\/browser\/[^/]+))$/;

function getLanUrls(listenPort) {
  if (!lan) return [];
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${listenPort}/`);
      }
    }
  }
  return urls;
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url], () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else {
    execFile('termux-open-url', [url], err => {
      if (err) execFile('xdg-open', [url], () => {});
    });
  }
}

const server = http.createServer(async (request, response) => {
  try {
    const parsed = new URL(request.url, 'http://localhost');
    let pathname = decodeURIComponent(parsed.pathname);
    if (pathname === '/api/info' && request.method === 'GET') {
      const actualPort = server.address()?.port ?? port;
      const body = JSON.stringify({
        mode: 'local',
        lan,
        port: actualPort,
        lanUrls: getLanUrls(actualPort)
      });
      return response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(body);
    }
    if (pathname === '/api/audio') return await handleAudioImport(request, response, parsed.searchParams.get('duration'), lan);
    if (pathname === '/api/export' || pathname.startsWith('/api/export/')) {
      return await handleExport(request, response, pathname);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    }
    if (pathname === '/') pathname = '/index.html';
    if (!allowed.test(pathname) || /[\\\0]|\/\.{1,2}(?:\/|$)/.test(pathname)) {
      return response.writeHead(404).end();
    }
    const file = path.join(root, pathname);
    const info = await stat(file);
    if (!info.isFile()) return response.writeHead(404).end();

    const isStaticAsset = pathname.includes('/sources/') || pathname.includes('/posters/') || pathname.includes('/media/');
    const headers = {
      'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': isStaticAsset ? 'private, max-age=3600' : 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    };
    let start = 0, end = info.size - 1, code = 200;
    if (request.headers.range) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
      const unsatisfied = { 'Content-Range': 'bytes */' + info.size };
      if (!range || (!range[1] && !range[2])) return response.writeHead(416, unsatisfied).end();
      start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
      if (range[1] && range[2]) end = Math.min(end, Number(range[2]));
      if (start > end) return response.writeHead(416, unsatisfied).end();
      headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
      code = 206;
    }
    response.writeHead(code, { ...headers, 'Content-Length': Math.max(0, end - start + 1) });
    if (request.method === 'HEAD' || end < 0) return response.end();
    const stream = createReadStream(file, { start, end });
    response.once('close', () => stream.destroy());
    stream.on('error', () => response.destroy());
    stream.pipe(response);
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof URIError)) console.error(error.message);
    if (!response.headersSent) response.writeHead(error instanceof URIError ? 400 : error.code === 'ENOENT' ? 404 : 500).end();
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(0));
server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
  const actualPort = server.address().port;
  const localUrl = `http://127.0.0.1:${actualPort}/`;
  console.log(`TN Studio running at ${localUrl}`);
  for (const u of getLanUrls(actualPort)) console.log(`LAN / Android URL: ${u}`);
  if (shouldOpen) openBrowser(localUrl);
});
