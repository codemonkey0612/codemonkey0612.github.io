// Your Lancers designs (site/designs.yml) as note posts (autopilot.yml `note_portfolio: true`):
// each morning's note post features the next design not shown yet, in Lancers' order, with its
// picture (scripts/portfolio-images.mjs makes them) and an article about it.
import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import YAML from "yaml";

export const GROUPS = { web: "Webサイト・LP", app: "アプリ・業務システムの画面", ec: "ECサイト" };

/** The designs in site/designs.yml, in Lancers' order; [] if there's no list. */
export function loadDesigns(root) {
  const file = path.join(root, "site", "designs.yml");
  if (!fs.existsSync(file)) return [];
  return (YAML.parse(fs.readFileSync(file, "utf8"))?.designs ?? []).map((d) => ({ ...d, id: String(d.id) }));
}

// Paths as notes/<slug>.md refers to them (note-draft.mjs reads them next to the post).
export const designCover = (id) => `covers/portfolio/${id}.jpg`;
export const designHref = (id) => `portfolio/${id}.jpg`;
export const designImageFile = (root, id) => path.join(root, "notes", designHref(id));

/** The picture Claude looks at while writing and checking: { type, data }. */
export function designImage(root, id) {
  return { type: "image/jpeg", data: fs.readFileSync(designImageFile(root, id)) };
}

/** Which of your services the closing paragraph offers for a design. */
export function designService(design) {
  if (design.group === "ec") return "shopify";
  if (design.group === "web") return "wordpress";
  return /AI|ＡＩ|チャット|ナレッジ|生成/.test(`${design.title} ${design.line}`) ? "ai-apps" : "system";
}

/** Ids already featured: in a note post the writer prepared (note-src/) that didn't fail. */
export function featuredDesigns(root, noteDir = "note-src") {
  const dir = path.join(root, noteDir);
  const ids = new Set();
  if (!fs.existsSync(dir)) return ids;
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md"))) {
    const { data } = matter(fs.readFileSync(path.join(dir, f), "utf8"));
    if (data.portfolio != null && data.status !== "failed") ids.add(String(data.portfolio));
  }
  return ids;
}

/**
 * The next design to feature: the first in Lancers' order that hasn't been featured, has its
 * pictures, and hasn't failed its checks twice (`history`: autopilot/note.json). null when
 * every design has been shown.
 */
export function nextDesign(root, history = [], tries = 2) {
  const featured = featuredDesigns(root);
  const failed = (id) => history.filter((e) => e.status === "failed" && String(e.portfolio ?? "") === id).length;
  return (
    loadDesigns(root).find(
      (d) => !featured.has(d.id) && failed(d.id) < tries && fs.existsSync(designImageFile(root, d.id)) && fs.existsSync(path.join(root, "notes", designCover(d.id))),
    ) ?? null
  );
}

/** The body with the design's picture after the opening paragraph (the hook note shows in its feed). */
export function placeDesign(body, design) {
  const href = designHref(design.id);
  if (body.includes(`](${href})`)) return body;
  const image = `![${design.title.replace(/[[\]]/g, "")}](${href})`;
  const parts = body.trim().split(/\n\s*\n/);
  const at = parts.findIndex((p) => p.trim() && !/^(#|>|[-*+] |\d+\. |!\[|---)/.test(p.trim()));
  parts.splice(at < 0 ? 0 : at + 1, 0, image);
  return parts.join("\n\n");
}
