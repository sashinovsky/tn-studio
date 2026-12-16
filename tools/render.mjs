import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { withChromium } from './chromium.mjs';

const { values } = parseArgs({
  options: {
    pack: { type: 'string', default: 'tn2209' },
    scene: { type: 'string' },
    output: { type: 'string' },
    settings: { type: 'string' },
    preview: { type: 'boolean', default: false },
    start: { type: 'string', default: '0' },
    frames: { type: 'string' }
  }
});

const extension = extname(values.output ?? '');
if (!['.mp4', '.mov'].includes(extension)) throw Error('Pass --output with an .mp4 or .mov filename');
const alpha = extension === '.mov';
const server = new URL(process.env.TN_STUDIO_URL || 'http://127.0.0.1:4210/');
const root = fileURLToPath(new URL('../', import.meta.url));
const preset = values.settings ? JSON.parse(await readFile(values.settings, 'utf8')) : null;
const rawPack = preset?.pack ?? values.pack;
const packId = String(rawPack).toLowerCase() === 'tn2202' ? 'tn2209' : rawPack;
server.searchParams.set('pack', packId);
if (preset?.scene ?? values.scene) server.searchParams.set('scene', preset?.scene ?? values.scene);
server.searchParams.set('worker', alpha ? '1' : 'opaque');

const output = resolve(values.output);
const staging = await mkdtemp(join(dirname(output), '.tn-studio-render-'));
const run = promisify(execFile);

try {
  await withChromium(server.href, async page => {
    await page.evaluate(`window.tnStudio.setPack(${JSON.stringify(packId)})`);
    if (preset) await page.evaluate(`window.tnStudio.restore(${JSON.stringify(preset)})`);
    else if (values.scene) await page.evaluate(`window.tnStudio.select(${JSON.stringify(values.scene)})`);
    const { scene, sound, settings } = await page.evaluate('({scene:tnStudio.scene,sound:tnStudio.sound,settings:tnStudio.settings()})');
    const start = Number(values.start);
    const count = Number(values.frames ?? scene.frames - start);
    if (!Number.isInteger(start) || !Number.isInteger(count) || count < 1 || start < 0 || start + count > scene.frames) {
      throw Error('Requested frame range is outside the scene');
    }
    if (!values.preview && (start || count !== scene.frames)) throw Error('Full export uses the entire scene. Use --preview for a range.');
    const audio = sound[0];
    const duration = count / scene.fps;
    const timelineStart = start / scene.fps;
    const cmd = ['-nostdin', '-v', 'error', '-y', '-framerate', String(scene.fps), '-start_number', '0', '-i', join(staging, '%06d.png')];
    let hasSound = false;
    if (audio && audio.out > timelineStart && audio.in < timelineStart + duration) {
      let audioFile;
      if (audio.url.startsWith('data:audio/')) {
        audioFile = join(staging, 'audio');
        await writeFile(audioFile, Buffer.from(audio.url.split(',')[1], 'base64'));
      } else {
        const source = new URL(audio.url, server);
        const rel = decodeURIComponent(source.pathname).replace(/^\/+/, '');
        if (!/^packs\/[^/]+\/sources\/audio\/[^/\\]+$/.test(rel)) throw Error('Invalid audio URL: ' + rel);
        audioFile = join(root, rel);
      }
      const trimPoint = Math.max(audio.in, timelineStart);
      const length = Math.min(audio.out, timelineStart + duration) - trimPoint;
      const delay = Math.max(0, (trimPoint - timelineStart) * 1000);
      const offset = Math.max(0, trimPoint - audio.start);
      const [l, r] = audio.gain;
      cmd.push('-ss', String(offset), '-i', audioFile, '-map', '0:v:0', '-map', '1:a:0',
        '-af', `atrim=duration=${length},asetpts=PTS-STARTPTS,aformat=channel_layouts=stereo,pan=stereo|FL=${l}*FL|FR=${r}*FR,adelay=${delay}:all=1,apad=whole_dur=${duration}`,
        ...(alpha ? ['-c:a', 'pcm_f32le'] : ['-c:a', 'aac', '-b:a', '320k']));
      hasSound = true;
    }
    const stagedMovie = join(staging, 'video' + extension);
    const encoding = alpha
      ? ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16']
      : ['-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
    cmd.push('-frames:v', String(count), '-t', String(duration), ...encoding, stagedMovie);
    for (let i = 0; i < count; i++) {
      await writeFile(join(staging, String(i).padStart(6, '0') + '.png'), await page.frame(start + i));
      if (i === 0 || i + 1 === count || (i + 1) % 50 === 0) console.log(`${i + 1}/${count}`);
    }
    console.log('Encoding');
    await run('ffmpeg', cmd);
    const metadata = {
      pack: packId, scene: scene.name, type: values.preview ? 'review' : 'full',
      width: scene.width, height: scene.height, fps: scene.fps, start, frames: count,
      alpha, audio: hasSound ? (alpha ? 'PCM stereo' : 'AAC stereo') : null,
      settings_sha256: createHash('sha256').update(JSON.stringify(settings)).digest('hex')
    };
    await writeFile(join(staging, 'video.json'), JSON.stringify(metadata, null, 2) + '\n');
    await rename(stagedMovie, output);
    await rename(join(staging, 'video.json'), output + '.json');
  });
} finally {
  await rm(staging, { recursive: true, force: true });
}
