// Mastering for the character voices (used by scripts/tts-voices.mjs), so that voices from
// different ElevenLabs sources sound like one recording session:
//   1. ElevenLabs Voice Isolator removes each source's own room and noise
//      (cached in content/voices/isolated/, called again only when the raw recording changes)
//   2. the same chain for everyone: rumble filter, gentle compression, light de-essing
//   3. the same small synthetic room, mixed in lightly
//   4. two-pass loudness normalization to the narration's level
// Settings: content/voice-master.json. Needs ffmpeg; the isolator needs ELEVENLABS_API_KEY
// with the audio_isolation permission.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const P = (rel) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
export const settings = JSON.parse(readFileSync(P('content/voice-master.json'), 'utf8'));
const sha = (v) => createHash('sha256').update(v).digest('hex').slice(0, 16);
export const rawPath = (key) => P(`content/voices/raw/${key}.mp3`);
const isoPath = (key) => P(`content/voices/isolated/${key}.mp3`);
const isoManifestPath = P('content/voices/isolated/manifest.json');

function ff(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-y', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr.slice(-1200)}`);
  return r.stderr;
}
const duration = (file) => Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout.trim());

export function hasFfmpeg() {
  return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
}

/** Hash of everything that decides a mastered file: the raw recording and the settings. */
export function masterHash(key) {
  return sha(Buffer.concat([readFileSync(rawPath(key)), Buffer.from(JSON.stringify(settings))]));
}

let work;
const tmp = (name) => {
  work ??= mkdtempSync(join(tmpdir(), 'voice-master-'));
  return join(work, name);
};
process.on('exit', () => work && rmSync(work, { recursive: true, force: true }));

async function isolate(key, apiKey) {
  const raw = rawPath(key);
  const out = isoPath(key);
  const hash = sha(readFileSync(raw));
  const manifest = existsSync(isoManifestPath) ? JSON.parse(readFileSync(isoManifestPath, 'utf8')) : {};
  if (existsSync(out) && manifest[key] === hash) return out;
  await isolateFile(raw, out, apiKey);
  manifest[key] = hash;
  writeFileSync(isoManifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return out;
}

/** Voice Isolator on any file (no caching). */
export async function isolateFile(raw, out, apiKey) {
  if (!apiKey) throw new Error(`${raw}: needs ELEVENLABS_API_KEY for the Voice Isolator`);
  const id = sha(raw);
  // The isolator refuses clips under ~4.6 s: pad with silence, trim back afterwards.
  const dur = duration(raw);
  const padded = tmp(`pad-${id}.wav`);
  ff(['-i', raw, '-af', `apad=whole_dur=${Math.max(6, dur + 0.5)}`, '-ac', '1', padded]);
  const form = new FormData();
  form.append('audio', new Blob([readFileSync(padded)], { type: 'audio/wav' }), 'voice.wav');
  const res = await fetch('https://api.elevenlabs.io/v1/audio-isolation', { method: 'POST', headers: { 'xi-api-key': apiKey }, body: form });
  if (!res.ok) throw new Error(`${raw}: audio-isolation ${res.status} ${(await res.text()).slice(0, 300)}`);
  const got = tmp(`iso-${id}.mp3`);
  writeFileSync(got, Buffer.from(await res.arrayBuffer()));
  mkdirSync(dirname(out), { recursive: true });
  ff(['-i', got, '-af', `atrim=0:${dur.toFixed(3)}`, '-ac', '1', '-b:a', '192k', out]);
}

let ir;
function roomIr() {
  if (ir) return ir;
  const r = settings.room;
  ir = tmp('room-ir.wav');
  ff(['-f', 'lavfi', '-i', `anoisesrc=d=${r.seconds}:c=pink:r=44100:a=0.5:seed=${r.seed}`, '-af',
    `afade=t=out:st=0:d=${r.seconds}:curve=exp,lowpass=f=${r.lowpassHz},highpass=f=${r.highpassHz},adelay=${r.predelayMs}`, '-ac', '1', ir]);
  return ir;
}

function loudnorm(input, output) {
  const ln = `loudnorm=I=${settings.targetLufs}:TP=${settings.truePeak}:LRA=7`;
  const s = ff(['-i', input, '-af', `${ln}:print_format=json`, '-f', 'null', '-']);
  const start = s.lastIndexOf('{');
  const j = JSON.parse(s.slice(start, s.indexOf('}', start) + 1));
  const pass2 = `${ln}:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}:measured_thresh=${j.input_thresh}:offset=${j.target_offset}:linear=true`;
  ff(['-i', input, '-af', `${pass2},aresample=44100`, '-ac', '1', '-b:a', '128k', output]);
}

/** Masters content/voices/raw/<key>.mp3 into <outFile>. */
export async function master(key, outFile, apiKey) {
  masterFile(settings.isolate ? await isolate(key, apiKey) : rawPath(key), outFile);
}

/** Chain, room and loudness on an (isolated) file. */
export function masterFile(src, outFile) {
  const roomed = tmp(`room-${sha(src)}.wav`);
  const fmt = 'aformat=channel_layouts=mono:sample_rates=44100';
  ff(['-i', src, '-i', roomIr(), '-filter_complex',
    `[0:a]${settings.chain},${fmt},asplit[d][w];[w][1:a]afir=dry=0:wet=1[r];[d][r]amix=inputs=2:weights=1 ${settings.room.mix}:normalize=0`,
    '-ac', '1', roomed]);
  mkdirSync(dirname(outFile), { recursive: true });
  const part = `${outFile}.tmp.mp3`;
  loudnorm(roomed, part);
  renameSync(part, outFile);
}
