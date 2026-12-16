import { execFile } from 'node:child_process';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const limit = 144 * 1024 * 1024;
const formats = [
  'aac', 'ac3', 'aiff', 'amr', 'ape', 'asf', 'avi', 'caf', 'dts', 'eac3', 'flac',
  'flv', 'gxf', 'matroska', 'mj2', 'mov', 'mp2', 'mp3', 'mp4', 'm4a', '3gp', '3g2',
  'mpeg', 'mpegts', 'mxf', 'nut', 'ogg', 'oma', 'rm', 'swf', 'tak', 'tta',
  'wav', 'webm', 'w64', 'wv'
].join(',');

export async function extractSoundtrack(input, seconds) {
  const { stdout } = await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe',
    '-format_whitelist', formats, '-i', input, '-map', '0:a:0', '-vn', '-sn', '-dn',
    '-t', String(seconds), '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1'
  ], { encoding: 'buffer', maxBuffer: 12 * 1024 * 1024, timeout: 45_000 });
  if (stdout.length < 128) throw Error('В файле нет подходящей аудиодорожки');
  stdout.writeUInt32LE(stdout.length - 8, 4);
  for (let offset = 12; offset + 8 <= stdout.length;) {
    if (stdout.toString('ascii', offset, offset + 4) === 'data') {
      stdout.writeUInt32LE(stdout.length - offset - 8, offset + 4);
      return stdout;
    }
    const bytes = stdout.readUInt32LE(offset + 4);
    offset += 8 + bytes + bytes % 2;
  }
  throw Error('Извлечённое аудио повреждено');
}

export function allowedOrigin(request, lan) {
  const host = request.headers.host;
  const origin = request.headers.origin;
  const port = request.socket.localPort;
  if (!host) return false;
  if (!lan && ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return false;
  if (origin && origin !== 'http://' + host && origin !== 'https://' + host) return false;
  if (request.headers['sec-fetch-site'] === 'cross-site') return false;
  return true;
}

export async function handleAudioImport(request, response, duration, lan = false) {
  const reply = (status, error) => response.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store'
  }).end(JSON.stringify({ error }));
  if (request.method !== 'POST') return reply(405, 'Use POST to import a soundtrack');
  if (!allowedOrigin(request, lan)) return reply(403, 'Import from the local editor');
  const seconds = Number(duration);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 30) return reply(400, 'Некорректная длительность сцены');
  if (Number(request.headers['content-length']) > limit) return reply(413, 'Выберите файл меньше 144 МБ');

  const folder = await mkdtemp(join(tmpdir(), 'tn-studio-audio-'));
  try {
    const input = join(folder, 'upload');
    const file = await open(input, 'wx', 0o600);
    let received = 0;
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        received += chunk.length;
        if (received > limit) {
          request.resume();
          return reply(413, 'Выберите файл меньше 144 МБ');
        }
        await file.writeFile(chunk);
      }
    } finally {
      await file.close();
    }
    if (!received) return reply(400, 'Файл пустой');
    try {
      const wav = await extractSoundtrack(input, seconds);
      response.writeHead(200, {
        'Content-Type': 'audio/wav', 'Content-Length': wav.length, 'Cache-Control': 'no-store'
      }).end(wav);
    } catch (error) {
      if (error.code === 'ENOENT') return reply(503, 'Установите FFmpeg для извлечения аудио');
      const failure = error.stderr?.toString() ?? '';
      const message = /matches no streams|does not contain any stream/.test(failure)
        ? 'В файле нет аудиодорожки'
        : 'FFmpeg не смог извлечь аудио из этого файла';
      return reply(422, message);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
