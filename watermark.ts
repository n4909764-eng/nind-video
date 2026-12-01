// Moving nind watermark for free users and the $12.99 intro Starter (t119).
// The logo is burned into the delivered MP4: it blurs+fades in, stays ~4.8 s, blurs+fades out, and every 6 s it
// moves: top-right (near the corner) -> middle-left -> bottom-right (near the corner) -> again from the top.
// Frames come from assets/watermark (tools/make-watermark.py); the 6 s slot clip is assembled once per process.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { ffmpeg, run, withCleanOutput } from './videoPipeline';

const ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'assets', 'watermark');
const SLOT = 6;                 // seconds per position
const FPS = 30;
const SRC_LOGO_W = 480;         // logo width inside the frames (tools/make-watermark.py)
const SRC_PAD = 36;             // transparent padding around it (room for the blur)

let slotPromise: Promise<string> | null = null;
/** One 6-second slot with alpha: fade_00..17 (in), hold.png for 4.8 s, the fade reversed (out). */
function slotClip(): Promise<string> {
  if (slotPromise) return slotPromise;
  slotPromise = (async () => {
    const stamp = fs.statSync(path.join(ASSETS, 'hold.png')).mtimeMs.toFixed(0);
    const out = path.join(os.tmpdir(), `nind_wm_slot_${stamp}.mov`);
    if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
    const fadeFrames = fs.readdirSync(ASSETS).filter((f) => /^fade_\d+\.png$/.test(f)).length;
    const hold = SLOT - (2 * fadeFrames) / FPS;
    const tmp = `${out}.${process.pid}.mov`;
    const r = await ffmpeg([
      '-framerate', String(FPS), '-i', path.join(ASSETS, 'fade_%02d.png'),
      '-loop', '1', '-framerate', String(FPS), '-t', hold.toFixed(3), '-i', path.join(ASSETS, 'hold.png'),
      '-filter_complex', '[0:v]format=rgba,split[a][b];[b]reverse[c];[1:v]format=rgba[h];[a][h][c]concat=n=3:v=1:a=0,fps=30[v]',
      '-map', '[v]', '-c:v', 'qtrle', '-pix_fmt', 'argb', tmp,
    ], 120_000);
    if (r.code !== 0 || !fs.existsSync(tmp)) { slotPromise = null; throw new Error(`watermark slot: ${r.err.slice(-300)}`); }
    fs.renameSync(tmp, out);
    return out;
  })();
  return slotPromise;
}

async function probeSize(file: string): Promise<{ w: number; h: number }> {
  const r = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file], { timeoutMs: 30_000 });
  const [w, h] = r.out.trim().split('x').map(Number);
  if (!w || !h) throw new Error('watermark: cannot read video size');
  return { w, h };
}

/** Writes `output` = `input` with the moving watermark. Audio is copied untouched. */
export async function burnWatermark(input: string, output: string): Promise<void> {
  const clip = await slotClip();
  const { w, h } = await probeSize(input);
  const short = Math.min(w, h);
  const logoW = Math.max(80, Math.round(short * 0.2));        // ~216 px on 1080-wide video
  const scale = logoW / SRC_LOGO_W;
  const clipW = Math.round(((SRC_LOGO_W + 2 * SRC_PAD) * scale) / 2) * 2;
  const pad = Math.round(SRC_PAD * scale);
  const m = Math.round(short * 0.045);                        // distance of the visible logo from the edges
  const i = `mod(floor(t/${SLOT}),3)`;
  const x = `if(eq(${i},1),${m}-${pad},W-w-${m}+${pad})`;
  const y = `if(eq(${i},0),${m}-${pad},if(eq(${i},1),(H-h)/2,H-h-${m}+${pad}))`;
  const r = await ffmpeg(withCleanOutput([
    '-i', input, '-stream_loop', '-1', '-i', clip,
    '-filter_complex', `[1:v]scale=${clipW}:-2,format=rgba[wm];[0:v][wm]overlay=x='${x}':y='${y}':eval=frame:shortest=1:format=auto,format=yuv420p[v]`,
    '-map', '[v]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-c:a', 'copy', '-movflags', '+faststart',
    output,
  ]), 20 * 60_000);
  if (r.code !== 0 || !fs.existsSync(output) || fs.statSync(output).size < 1000) throw new Error(`watermark: ${r.err.slice(-400)}`);
}
