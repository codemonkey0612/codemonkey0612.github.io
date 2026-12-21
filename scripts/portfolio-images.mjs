#!/usr/bin/env node
// The pictures for note's portfolio posts (autopilot.yml `note_portfolio: true`), made from your
// Lancers designs (site/designs.yml, site/assets/media/designs/<id>.webp, 640×500):
//   notes/covers/portfolio/<id>.jpg  1280×670 header image: the whole design, at its own size,
//                                    framed on a blurred copy of itself (nothing cut off)
//   notes/portfolio/<id>.jpg         the design as is, for the article body (note takes no WebP)
// Only missing files are made; --force makes them all again. Needs ffmpeg.
//   node scripts/portfolio-images.mjs [--force]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDesigns } from "./lib/portfolio.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COVER = [
  "[0]format=rgba,split=2[a][b]",
  "[a]scale=1280:1000,crop=1280:670,gblur=sigma=30,eq=brightness=-0.14:saturation=0.85[bg]",
  "[b]pad=w=iw+12:h=ih+12:x=6:y=6:color=white[fg]",
  "color=c=black:s=652x512,format=rgba,colorchannelmixer=aa=0.55,pad=w=732:h=592:x=40:y=40:color=black@0,gblur=sigma=14[sh]",
  "[bg][sh]overlay=(W-w)/2+6:(H-h)/2+12[bs]",
  "[bs][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p",
].join(";");

function ffmpeg(args) {
  const r = spawnSync("ffmpeg", ["-loglevel", "error", "-y", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr || r.error}`);
}

const force = process.argv.includes("--force");
let made = 0;
for (const d of loadDesigns(ROOT)) {
  const src = path.join(ROOT, "site", "assets", "media", "designs", `${d.id}.webp`);
  if (!fs.existsSync(src)) throw new Error(`${src} is missing`);
  const cover = path.join(ROOT, "notes", "covers", "portfolio", `${d.id}.jpg`);
  const plain = path.join(ROOT, "notes", "portfolio", `${d.id}.jpg`);
  for (const f of [cover, plain]) fs.mkdirSync(path.dirname(f), { recursive: true });
  if (force || !fs.existsSync(cover)) (ffmpeg(["-i", src, "-filter_complex", COVER, "-frames:v", "1", "-q:v", "3", cover]), made++);
  if (force || !fs.existsSync(plain)) (ffmpeg(["-i", src, "-frames:v", "1", "-q:v", "2", plain]), made++);
}
console.log(`portfolio-images: ${made} file(s) made`);
