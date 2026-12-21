import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { designCover, designHref, designService, loadDesigns, placeDesign } from "../scripts/lib/portfolio.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("every design in site/designs.yml has its note cover and body picture", () => {
  const designs = loadDesigns(ROOT);
  assert.equal(designs.length, 99);
  for (const d of designs) {
    assert.ok(fs.existsSync(path.join(ROOT, "notes", designCover(d.id))), `${d.id}: run node scripts/portfolio-images.mjs`);
    assert.ok(fs.existsSync(path.join(ROOT, "notes", designHref(d.id))), `${d.id}: run node scripts/portfolio-images.mjs`);
  }
});

test("the closing paragraph offers the service that fits the design", () => {
  assert.equal(designService({ group: "web", title: "歯科医院のサイト", line: "" }), "wordpress");
  assert.equal(designService({ group: "ec", title: "果物のECサイト", line: "" }), "shopify");
  assert.equal(designService({ group: "app", title: "社内ナレッジAI「TORI AI」", line: "" }), "ai-apps");
  assert.equal(designService({ group: "app", title: "配車管理システム", line: "配送状況が分かる画面" }), "system");
});

test("the picture goes after the opening paragraph, once", () => {
  const design = { id: "9", title: "サイト[試作]をデザインしました" };
  const body = "## 見出し\n\nつかみの段落です。\n\n二段落目。\n\n---\n\n締め。";
  const placed = placeDesign(body, design);
  assert.equal(placed, "## 見出し\n\nつかみの段落です。\n\n![サイト試作をデザインしました](portfolio/9.jpg)\n\n二段落目。\n\n---\n\n締め。");
  assert.equal(placeDesign(placed, design), placed, "already there: unchanged");
});
