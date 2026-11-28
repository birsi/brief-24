// Puts a downloaded video (e.g. from ElevenLabs Image & Video) in place as a day's resolution video:
// public/media/day-NN/resolution.mp4, H.264, 1080p at most, no audio (the app plays it muted),
// "faststart" so it starts playing before it is fully loaded.
//
//   npm run video -- 24 ~/Downloads/clip.mp4          compress and replace day 24's video
//   npm run video -- 24 ~/Downloads/clip.mp4 --dry-run  only show what would happen
//
// The old video is copied to media-backup/day-NN/ first (gitignored). Needs ffmpeg.
import { copyFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [dayArg, input] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const dryRun = process.argv.includes('--dry-run');
const day = Number(dayArg);
if (!day || day < 1 || day > 24 || !input) {
  console.error('Usage: npm run video -- <day 1-24> <file> [--dry-run]');
  process.exit(1);
}
if (!existsSync(input)) { console.error(`${input} not found`); process.exit(1); }
const dd = String(day).padStart(2, '0');
const P = (rel) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const target = P(`public/media/day-${dd}/resolution.mp4`);

const probe = (file) => {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', file], { encoding: 'utf8' });
  const j = JSON.parse(r.stdout);
  return `${j.streams[0].width}×${j.streams[0].height}, ${Number(j.format.duration).toFixed(1)} s, ${(statSync(file).size / 1048576).toFixed(1)} MB`;
};
console.log(`in:  ${input}  (${probe(input)})`);
if (dryRun) { console.log(`out: ${target}`); process.exit(0); }

const tmp = `${target}.tmp.mp4`;
const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', input,
  '-an', '-vf', "scale='min(1920,iw)':-2", '-c:v', 'libx264', '-preset', 'slow', '-crf', '24',
  '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmp], { encoding: 'utf8' });
if (r.status !== 0) { console.error(r.stderr); process.exit(1); }
if (existsSync(target)) {
  const backup = P(`media-backup/day-${dd}`);
  mkdirSync(backup, { recursive: true });
  copyFileSync(target, `${backup}/resolution.${new Date().toISOString().replace(/\.\d+Z$/, '').replace(/:/g, '-')}.mp4`);
}
renameSync(tmp, target);
console.log(`out: public/media/day-${dd}/resolution.mp4  (${probe(target)})`);
