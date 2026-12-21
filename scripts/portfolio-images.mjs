#!/usr/bin/env node
// The pictures for note's portfolio posts (autopilot.yml `note_portfolio: true`), for each design
// in site/designs.yml:
//   notes/portfolio/<id>.jpg         the design itself, for the article body and for Claude to see
//                                    (from your original, 1000×782; else the site's 640×500 WebP)
//   notes/covers/portfolio/<id>.jpg  1280×670 header image made from it: the whole design, 600 px
//                                    high, framed on a blurred copy of itself (nothing cut off)
// --from <dir>: take the originals from <dir> (your Lancers images, any file names): each picture
// is matched to its design by comparing it with site/assets/media/designs/<id>.webp. Run once
// when you add originals; the originals themselves stay out of the repo.
// Only missing files are made; --force makes them all again. Needs ffmpeg.
//   node scripts/portfolio-images.mjs [--from ../lancers-portfolio] [--force]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { designCover, designImageFile, loadDesigns } from "./lib/portfolio.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COVER = [
  "[0]format=rgba,split=2[a][b]",
  "[a]scale=1280:-2,crop=1280:670,gblur=sigma=30,eq=brightness=-0.14:saturation=0.85[bg]",
  "[b]scale=-2:600:flags=lanczos,pad=w=iw+12:h=ih+12:x=6:y=6:color=white,split=2[fg][s]",
  "[s]colorchannelmixer=rr=0:gg=0:bb=0:aa=0.55,pad=w=iw+80:h=ih+80:x=40:y=40:color=black@0,gblur=sigma=14[sh]",
  "[bg][sh]overlay=(W-w)/2+6:(H-h)/2+12[bs]",
  "[bs][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p",
].join(";");

function ffmpeg(args, opts = {}) {
  const r = spawnSync("ffmpeg", ["-loglevel", "error", "-y", ...args], { maxBuffer: 1 << 22, ...opts });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr || r.error}`);
  return r.stdout;
}

// A small grey thumbnail, to tell which original is which design.
const thumb = (file) => ffmpeg(["-i", file, "-vf", "scale=48:38,format=gray", "-f", "rawvideo", "-"]);
const distance = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;

/** id → original file in `dir`, for the originals that clearly match one design. */
function matchOriginals(dir, designs, log) {
  const webp = (id) => path.join(ROOT, "site", "assets", "media", "designs", `${id}.webp`);
  const known = designs.filter((d) => fs.existsSync(webp(d.id))).map((d) => ({ id: d.id, t: thumb(webp(d.id)) }));
  const found = new Map();
  for (const f of fs.readdirSync(dir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort()) {
    const t = thumb(path.join(dir, f));
    const [best, next] = known.map((d) => ({ id: d.id, d: distance(t, d.t) })).sort((a, b) => a.d - b.d);
    // The same picture scores about 1 (scaling noise); a different design 15 or more.
    if (!best || best.d > 5 || (next && next.d - best.d < 5)) {
      log(`  ${f}: not one of the designs in site/designs.yml, skipped`);
      continue;
    }
    if (found.has(best.id)) log(`  ${f}: same design as ${path.basename(found.get(best.id))}, skipped`);
    else found.set(best.id, path.join(dir, f));
  }
  return found;
}

const args = process.argv.slice(2);
const force = args.includes("--force");
const from = args.includes("--from") ? path.resolve(args[args.indexOf("--from") + 1]) : null;
const designs = loadDesigns(ROOT);
const originals = from ? matchOriginals(from, designs, console.log) : new Map();
if (from) console.log(`portfolio-images: ${originals.size} of ${designs.length} designs have an original in ${from}`);
let made = 0;
for (const d of designs) {
  const plain = designImageFile(ROOT, d.id);
  const cover = path.join(ROOT, "notes", designCover(d.id));
  for (const f of [cover, plain]) fs.mkdirSync(path.dirname(f), { recursive: true });
  const original = originals.get(d.id);
  const webp = path.join(ROOT, "site", "assets", "media", "designs", `${d.id}.webp`);
  if (original || force || !fs.existsSync(plain)) {
    const src = original ?? webp;
    if (!fs.existsSync(src)) throw new Error(`${d.id}: no picture (${src})`);
    ffmpeg(["-i", src, "-frames:v", "1", "-q:v", "3", plain]);
    made++;
  }
  if (original || force || !fs.existsSync(cover)) {
    ffmpeg(["-i", plain, "-filter_complex", COVER, "-frames:v", "1", "-q:v", "3", cover]);
    made++;
  }
}
console.log(`portfolio-images: ${made} file(s) made`);
