import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, rmSync } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { allowedOrigin } from './import-audio.mjs';

const run = promisify(execFile);

async function readBody(request, maxBytes) {
  if (Number(request.headers['content-length']) > maxBytes) {
    const err = Error('Payload too large');
    err.statusCode = 413;
    throw err;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      request.resume();
      const err = Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function exportJobs(root, packsMap, { lan = false } = {}) {
  const types = { mp4: 'video/mp4', mov: 'video/quicktime', json: 'application/json' };
  const sessions = new Map();
  let cliCurrent = null;
  let cliDir = null;
  let cliChild = null;

  process.once('exit', () => {
    cliChild?.kill();
    if (cliDir) rmSync(cliDir, { recursive: true, force: true });
    for (const s of sessions.values()) {
      s.ffmpeg?.kill();
      if (s.dir) rmSync(s.dir, { recursive: true, force: true });
    }
  });

  const json = (response, status, data) => response.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store'
  }).end(JSON.stringify(data));

  async function resolveAudioInput(dir, packId, sound) {
    if (!sound) return null;
    if (typeof sound.data === 'string' && sound.data.startsWith('data:audio/')) {
      const file = join(dir, 'soundtrack');
      await writeFile(file, Buffer.from(sound.data.split(',')[1], 'base64'));
      return file;
    }
    if (typeof sound.url === 'string') {
      let rel = sound.url.replace(/^\/+/, '');
      try {
        if (rel.startsWith('http://') || rel.startsWith('https://')) {
          rel = new URL(rel).pathname.replace(/^\/+/, '');
        }
      } catch {}
      rel = decodeURIComponent(rel);
      const prefix = `packs/${packId}/`;
      if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);
      if (!/^sources\/audio\/[^/\\]+$/.test(rel)) return null;
      return join(root, 'packs', packId, rel);
    }
    return null;
  }

  async function startSession(request, response) {
    let payload;
    try {
      const buf = await readBody(request, 256 * 1024 * 1024);
      payload = JSON.parse(buf.toString('utf8'));
    } catch (e) {
      return json(response, e.statusCode || 400, { error: 'Некорректные параметры экспорта' });
    }
    const { format, width, height, fps, frames, sceneName, packId, sound, settingsHash, raw } = payload ?? {};
    if (!['mp4', 'mov'].includes(format) || !Number.isInteger(width) || !Number.isInteger(height)
        || width < 16 || height < 16 || !Number.isFinite(fps) || fps <= 0
        || !Number.isInteger(frames) || frames < 1 || !packsMap.has(packId)) {
      return json(response, 400, { error: 'Недопустимые параметры видео' });
    }

    // Clean up older finished/aborted sessions to avoid disk buildup
    for (const [oldId, old] of sessions) {
      if (old.state !== 'uploading' && old.state !== 'running') {
        if (sessions.size > 3) {
          sessions.delete(oldId);
          rm(old.dir, { recursive: true, force: true }).catch(() => {});
        }
      }
    }

    const id = randomUUID();
    const dir = await mkdtemp(join(tmpdir(), 'tn-studio-exp-'));
    const alpha = format === 'mov';
    const outFile = join(dir, 'scene.' + format);
    const metaFile = join(dir, 'scene.' + format + '.json');
    const duration = frames / fps;

    const isRaw = raw === true;
    const args = isRaw
      ? ['-nostdin', '-v', 'error', '-y', '-framerate', String(fps), '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-i', 'pipe:0']
      : ['-nostdin', '-v', 'error', '-y', '-framerate', String(fps), '-f', 'image2pipe', '-c:v', 'png', '-i', 'pipe:0'];
    let hasSound = false;
    if (sound && sound.out > 0 && sound.in < duration) {
      const audioFile = await resolveAudioInput(dir, packId, sound);
      if (audioFile) {
        const trimPoint = Math.max(0, sound.in || 0);
        const length = Math.min(sound.out, duration) - trimPoint;
        const delay = Math.max(0, trimPoint * 1000);
        const offset = Math.max(0, trimPoint - (sound.start || 0));
        const [l, r] = Array.isArray(sound.gain) ? sound.gain : [1, 1];
        args.push(
          '-ss', String(offset), '-i', audioFile, '-map', '0:v:0', '-map', '1:a:0',
          '-af', `atrim=duration=${length},asetpts=PTS-STARTPTS,aformat=channel_layouts=stereo,pan=stereo|FL=${l}*FL|FR=${r}*FR,adelay=${delay}:all=1,apad=whole_dur=${duration}`,
          ...(alpha ? ['-c:a', 'pcm_f32le'] : ['-c:a', 'aac', '-b:a', '320k'])
        );
        hasSound = true;
      }
    }

    const encoding = alpha
      ? ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16']
      : ['-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
    args.push('-frames:v', String(frames), '-t', String(duration), ...encoding, outFile);

    const ff = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
    const session = {
      id, dir, format, alpha, raw: isRaw, width, height, fps, frames, sceneName: sceneName || 'scene',
      packId, hasSound, settingsHash: settingsHash || '', outFile, metaFile,
      ffmpeg: ff, state: 'uploading', received: 0, message: 'Подготовка кодировщика…',
      stderr: '', closedPromise: null, stdinFailed: false
    };

    ff.stdin.on('error', err => {
      session.stdinFailed = true;
      if (session.state === 'uploading') {
        session.state = 'failed';
        session.message = err.code === 'EPIPE' ? 'FFmpeg завершил работу раньше времени' : err.message;
      }
    });
    ff.stderr.on('data', chunk => { session.stderr = (session.stderr + chunk).slice(-4000); });
    session.closedPromise = new Promise(resolve => {
      ff.once('error', err => {
        session.state = 'failed';
        session.message = err.code === 'ENOENT' ? 'FFmpeg не найден в PATH' : err.message;
        resolve();
      });
      ff.once('close', async code => {
        session.ffmpeg = null;
        if (code === 0) {
          try {
            const { stdout } = await run('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', outFile]);
            const streams = JSON.parse(stdout).streams;
            const video = streams.find(s => s.codec_type === 'video');
            const metadata = {
              pack: session.packId, scene: session.sceneName,
              width: video.width, height: video.height, fps: video.r_frame_rate,
              frames: Number(video.nb_read_frames), codec: video.codec_name, alpha: session.alpha,
              audio: session.hasSound ? (session.alpha ? 'PCM stereo' : 'AAC stereo') : null,
              settings_sha256: session.settingsHash
            };
            await writeFile(metaFile, JSON.stringify(metadata, null, 2) + '\n');
            session.state = 'done';
            session.message = 'Экспорт готов';
            session.download = `/api/export/${id}/video`;
            session.metadata = `/api/export/${id}/metadata`;
          } catch (err) {
            session.state = 'failed';
            session.message = err.message;
          }
        } else if (session.state !== 'failed') {
          session.state = 'failed';
          session.message = session.stderr.split('\n').find(Boolean)?.trim() || 'Ошибка FFmpeg при кодировании';
        }
        resolve();
      });
    });

    sessions.set(id, session);
    return json(response, 201, { id, raw: isRaw, state: session.state, message: session.message });
  }

  async function pushFrame(request, response, id) {
    const session = sessions.get(id);
    if (!session) return json(response, 404, { error: 'Сессия экспорта не найдена' });
    const ff = session.ffmpeg;
    if (session.state !== 'uploading' || session.stdinFailed || !ff || ff.stdin.destroyed || ff.stdin.writableEnded) {
      return json(response, 409, { error: session.message || 'Сессия уже завершена' });
    }
    const frameBuf = await readBody(request, 64 * 1024 * 1024);
    const expectedRaw = session.raw ? session.width * session.height * 4 : 8;
    if (frameBuf.length < expectedRaw || (session.raw && frameBuf.length !== expectedRaw)) {
      return json(response, 400, { error: 'Некорректный размер кадра' });
    }
    if (session.stdinFailed || !session.ffmpeg || ff.stdin.destroyed) {
      return json(response, 409, { error: session.message || 'FFmpeg завершил работу' });
    }
    const ok = ff.stdin.write(frameBuf);
    if (!ok) {
      await new Promise(resolve => {
        const done = () => {
          ff.stdin.off('drain', done);
          ff.stdin.off('error', done);
          ff.off('close', done);
          resolve();
        };
        ff.stdin.once('drain', done);
        ff.stdin.once('error', done);
        ff.once('close', done);
      });
    }
    if (session.stdinFailed || session.state === 'failed') {
      return json(response, 409, { error: session.message || 'Ошибка кодирования' });
    }
    session.received++;
    session.message = `Кодирование кадра ${session.received} из ${session.frames}`;
    return json(response, 200, { received: session.received });
  }

  async function finishSession(request, response, id) {
    const session = sessions.get(id);
    if (!session) return json(response, 404, { error: 'Сессия экспорта не найдена' });
    if (session.state === 'uploading') {
      session.state = 'running';
      session.message = 'Финализация видео…';
      session.ffmpeg?.stdin.end();
    }
    return json(response, 200, publicJob(session));
  }

  function publicJob(s) {
    return {
      id: s.id, state: s.state, message: s.message, format: s.format,
      received: s.received, frames: s.frames,
      download: s.download, metadata: s.metadata
    };
  }

  async function startCliExport(request, response) {
    let payload;
    try {
      const buf = await readBody(request, 256 * 1024 * 1024);
      payload = JSON.parse(buf.toString('utf8'));
    } catch (e) {
      return json(response, e.statusCode || 400, { error: 'Invalid JSON settings' });
    }
    const { format, packId = 'tn2209', settings } = payload ?? {};
    const pack = packsMap.get(packId);
    if (!pack || !['mp4', 'mov'].includes(format) || !settings?.scene) {
      return json(response, 400, { error: 'Invalid scene settings or format' });
    }
    if (cliCurrent?.state === 'running') return json(response, 409, { error: 'Экспорт уже выполняется' });

    const id = randomUUID();
    const job = { id, state: 'running', message: 'Запуск рендера…', format };
    cliCurrent = job;
    try {
      if (cliDir) await rm(cliDir, { recursive: true, force: true });
      cliDir = await mkdtemp(join(tmpdir(), 'tn-studio-cli-'));
      const settingsFile = join(cliDir, 'settings.json');
      const output = join(cliDir, 'scene.' + format);
      await writeFile(settingsFile, JSON.stringify(settings), { mode: 0o600 });
      cliChild = spawn(process.execPath, [join(root, 'tools/render.mjs'), '--pack', packId, '--settings', settingsFile, '--output', output], {
        env: { ...process.env, TN_STUDIO_URL: `http://127.0.0.1:${request.socket.localPort}/` },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      cliChild.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
      createInterface({ input: cliChild.stdout }).on('line', line => {
        if (line === 'Encoding') job.message = 'Кодирование видео…';
        else if (/^\d+\/\d+$/.test(line)) job.message = 'Рендер кадра ' + line.replace('/', ' из ');
      });
      cliChild.once('close', async code => {
        cliChild = null;
        await rm(settingsFile, { force: true }).catch(() => {});
        if (code === 0) {
          job.state = 'done';
          job.message = 'Экспорт готов';
          job.download = `/api/export/cli-${id}/video`;
          job.metadata = `/api/export/cli-${id}/metadata`;
        } else {
          job.state = 'failed';
          job.message = stderr.split('\n').find(line => /Error:/.test(line))?.trim() || 'Ошибка рендера';
        }
      });
      return json(response, 202, job);
    } catch (error) {
      job.state = 'failed';
      job.message = error.message;
      return json(response, 500, { error: job.message });
    }
  }

  return async (request, response, pathname) => {
    if (request.method === 'POST' && !allowedOrigin(request, lan)) {
      return json(response, 403, { error: 'Exports must originate from the studio UI' });
    }
    if (pathname === '/api/export/session' && request.method === 'POST') return startSession(request, response);
    const sessMatch = pathname.match(/^\/api\/export\/([\da-f-]+)(?:\/(frame|finish|video|metadata))?$/);
    if (sessMatch) {
      const [, id, sub] = sessMatch;
      if (sub === 'frame' && request.method === 'POST') return pushFrame(request, response, id);
      if (sub === 'finish' && request.method === 'POST') return finishSession(request, response, id);
      const session = sessions.get(id);
      if (!sub && request.method === 'GET' && session) return json(response, 200, publicJob(session));
      if ((sub === 'video' || sub === 'metadata') && request.method === 'GET' && session?.state === 'done') {
        const isMeta = sub === 'metadata';
        const file = isMeta ? session.metaFile : session.outFile;
        const filename = `${session.sceneName}.${session.format}${isMeta ? '.json' : ''}`;
        const info = await stat(file);
        const stream = createReadStream(file);
        response.writeHead(200, {
          'Content-Type': isMeta ? types.json : types[session.format],
          'Content-Length': info.size,
          'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
          'Cache-Control': 'no-store'
        });
        response.once('close', () => stream.destroy());
        stream.on('error', () => response.destroy());
        return stream.pipe(response);
      }
      return json(response, 404, { error: 'Export unavailable' });
    }

    if (pathname === '/api/export') {
      if (request.method === 'GET') return json(response, 200, cliCurrent ?? null);
      if (request.method === 'POST') return startCliExport(request, response);
    }
    const cliMatch = pathname.match(/^\/api\/export\/cli-([\da-f-]+)\/(video|metadata)$/);
    if (request.method === 'GET' && cliMatch && cliCurrent?.id === cliMatch[1] && cliCurrent.state === 'done') {
      const isMeta = cliMatch[2] === 'metadata';
      const filename = 'scene.' + cliCurrent.format + (isMeta ? '.json' : '');
      const file = join(cliDir, filename);
      const info = await stat(file);
      const stream = createReadStream(file);
      response.writeHead(200, {
        'Content-Type': isMeta ? types.json : types[cliCurrent.format],
        'Content-Length': info.size,
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store'
      });
      response.once('close', () => stream.destroy());
      stream.on('error', () => response.destroy());
      return stream.pipe(response);
    }
    return json(response, 404, { error: 'Export unavailable' });
  };
}
