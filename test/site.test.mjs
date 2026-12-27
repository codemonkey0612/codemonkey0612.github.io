import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadProfile, ROOT } from "../scripts/lib/common.mjs";
import { careerYears, esc, imageSize, listArticles, loadSite, renderGithubReadme, renderSite } from "../scripts/lib/site-core.mjs";
import { buildKnowledge } from "../scripts/lib/kb.mjs";

const today = new Date("2026-11-08T00:00:00+09:00");

test("career years count whole years from the start month", () => {
  assert.equal(careerYears("2015-04", today), 11);
  assert.equal(careerYears("2015-12", today), 10);
  assert.equal(careerYears("TODO", today), null);
});

test("esc escapes HTML", () => {
  assert.equal(esc(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
});

test("the real site builds: every page, link and structured-data block is valid", () => {
  const profile = loadProfile();
  const site = loadSite({ root: ROOT, profile, today });
  const files = renderSite(site);
  const pages = Object.keys(files).filter((f) => f.endsWith(".html"));
  assert.equal(pages.length, profile.services.length + site.works.all.length + 8);
  for (const f of ["services/index.html", "contact/index.html", "prices/index.html", "reviews/index.html", "about/index.html", "works/index.html"]) assert.ok(files[f], f);
  for (const s of profile.services) assert.ok(files[`services/${s.id}/index.html`], s.id);
  for (const w of site.works.all) assert.ok(files[`works/${w.id}/index.html`], w.id);
  for (const c of profile.cases) assert.ok(!files[`works/${c.id}/index.html`], `team project ${c.id} has no page (2026-12-28)`);

  for (const page of pages) {
    const html = files[page];
    assert.doesNotMatch(html, /undefined|\[object Object\]|\bTODO\b|NaN/, page);
    assert.match(html, new RegExp(profile.contact_url.replace(/[.?]/g, "\\$&")), `${page} keeps Lancers as the second route`);
    if (page !== "404.html") assert.match(html, /href="(?:\.\.\/)*(?:\.\/)?contact\/(?:\?[^"]*)?"/, `${page} links to the on-site contact form`);
    // The owner's email address never appears on the site, and there is no mailto link.
    assert.doesNotMatch(html, /mailto:/i, `${page} has a mailto link`);
    assert.doesNotMatch(html, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z.]{2,}/, `${page} shows an email address`);
    for (const [en] of [["Works"], ["Expertise"], ["About"], ["Contact"]]) assert.match(html, new RegExp(`<span lang="en">${en}</span>`), `${page}: header has ${en}`);
    for (const m of html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)) JSON.parse(m[1]);
    if (page === "404.html") continue; // uses absolute links
    // Media is served from this site, never hotlinked from Lancers (its video URLs expire).
    assert.doesNotMatch(html, /(?:src|poster)="https?:\/\/[^"]*lancers\.jp/, `${page} hotlinks Lancers media`);
    // Every relative link, image and video points at a file the build produces.
    for (const [, href] of html.matchAll(/(?:href|src|poster)="([^"#:?]+)(?:\?[^"#]*)?(?:#[^"]*)?"/g)) {
      let target = path.posix.normalize(path.posix.join(path.posix.dirname(page), href));
      if (target === "." || target === "./") target = "";
      const file = target === "" || target.endsWith("/") ? `${target}index.html` : target;
      const exists = files[file] ?? fs.existsSync(path.join(ROOT, "site", file));
      assert.ok(exists, `${page}: broken link ${href}`);
    }
  }
  assert.match(files["index.html"], /開発歴11年/);
  assert.match(files["sitemap.xml"], /<loc>https:\/\/[^<]+\/services\/ai-chatbot\/<\/loc>/);
  assert.match(renderGithubReadme(site), /\n\n## できること\n\n/, "README keeps blank lines between blocks");
  assert.match(renderGithubReadme(site), /\| \[生成AI・ChatGPT業務アプリ開発\]\(https:\/\/.+\/services\/ai-apps\/\) \| 48,000円〜 \|/);
});

test("prices on service pages come from site/packages.yml", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const chatbot = site.services.find((s) => s.id === "ai-chatbot");
  assert.equal(chatbot.priceFrom, 98000);
  assert.equal(chatbot.packages[0].url, "https://www.lancers.jp/menu/detail/1351686");
});

function tmpRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-test-"));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  return dir;
}

test("only published articles with a public URL are listed, newest first", () => {
  const dir = tmpRepo({
    "articles/live-article-01.md": "---\ntitle: 公開済み\npublished: true\npublished_at: 2026-11-01 09:00\n---\n",
    "articles/draft-article-1.md": "---\ntitle: 下書き\npublished: false\n---\n",
    "public/q.md": "---\ntitle: Qiita\nignorePublish: false\nprivate: false\nid: abc123\npublished_at: 2026-11-05\n---\n",
    "public/q2.md": "---\ntitle: まだIDなし\nignorePublish: false\nprivate: false\nid: null\n---\n",
    "notes/n.md": "---\ntitle: note\nstatus: ready\nurl: https://note.com/me/n/n1\npublished_at: 2026-10-01\n---\n",
    "notes/n2.md": "---\ntitle: 未投稿\nstatus: ready\nurl: null\n---\n",
  });
  const list = listArticles(dir, { platforms: { zenn: "me", qiita: "me", note: "me" } });
  assert.deepEqual(
    list.map((a) => [a.platform, a.url]),
    [
      ["qiita", "https://qiita.com/me/items/abc123"],
      ["zenn", "https://zenn.dev/me/articles/live-article-01"],
      ["note", "https://note.com/me/n/n1"],
    ],
  );
  const noZenn = listArticles(dir, { platforms: { zenn: "TODO", qiita: "me" } });
  assert.ok(!noZenn.some((a) => a.platform === "zenn"), "no Zenn links without a Zenn username");
});

test("a service page that references a missing case or package fails the build", () => {
  const base = { "site/packages.yml": '"1":\n  title: P\n  plans: []\n' };
  const profile = { site_url: "https://x.example/", services: [{ id: "a", name: "A" }], cases: [] };
  const bad = tmpRepo({ ...base, "site/services/a.md": "---\ncases: [nope]\n---\n" });
  assert.throws(() => loadSite({ root: bad, profile, today }), /unknown case "nope"/);
  const badPkg = tmpRepo({ ...base, "site/services/a.md": "---\npackages: [2]\n---\n" });
  assert.throws(() => loadSite({ root: badPkg, profile, today }), /package 2/);
  const missing = tmpRepo(base);
  assert.throws(() => loadSite({ root: missing, profile, today }), /site\/services\/a\.md is missing/);
  const noVideo = tmpRepo({
    "site/packages.yml": '"1":\n  title: P\n  video: media/packages/1.mp4\n  plans: []\n',
    "site/services/a.md": "---\npackages: [1]\n---\n",
  });
  assert.throws(() => loadSite({ root: noVideo, profile, today }), /site\/assets\/media\/packages\/1\.mp4 does not exist/);
});

test("the site shows no videos and none of the AI-drawn portfolio or package covers", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  for (const [f, html] of Object.entries(files)) {
    if (!f.endsWith(".html")) continue;
    assert.doesNotMatch(html, /<video|data-video|\.mp4|class="vmodal"/, `${f} has a video`);
    assert.doesNotMatch(html, /media\/(portfolio|packages)\//, `${f} shows a portfolio or package cover`);
  }
  for (const s of site.services) assert.ok(files["index.html"].includes(`href="./services/${s.id}/"`), `home links to ${s.id}`);
});

test("the site lists every Lancers review and package profile.yml counts", () => {
  const profile = loadProfile();
  const site = loadSite({ root: ROOT, profile, today });
  const count = (s) => Number(/^(\d+)/.exec(s)?.[1]);
  // The list may trail Lancers' count by a review whose text isn't copied yet, never exceed it.
  const reviews = count(profile.lancers.reviews);
  assert.ok(profile.testimonials.length <= reviews && profile.testimonials.length >= reviews - 1, `testimonials (${profile.testimonials.length}) vs lancers.reviews (${reviews})`);
  assert.equal(site.lancersPackages.length, count(profile.lancers.packages), "site/packages.yml vs lancers.packages");
  const files = renderSite(site);
  for (const t of profile.testimonials) assert.match(files["reviews/index.html"], new RegExp(`id="${t.id}"`));
  if (profile.testimonials.length < reviews)
    assert.match(files["reviews/index.html"], new RegExp(`評価${reviews}件は、すべて「満足」です。そのうち${profile.testimonials.length}件を`), "the reviews page says how many of the total it shows");
  for (const p of site.packages) assert.match(files["prices/index.html"], new RegExp(`menu/detail/${p.id}"`));
  // Lancers-only packages (site: false) appear nowhere on the site.
  const hidden = site.lancersPackages.filter((p) => !p.onSite);
  assert.deepEqual(hidden.map((p) => p.id).sort(), ["1319001", "1319015", "1319679", "1319682"]);
  for (const [f, html] of Object.entries(files)) for (const p of hidden) assert.ok(!html.includes(`menu/detail/${p.id}"`) && !html.includes(p.title), `${f} shows Lancers-only package ${p.id}`);
  const ids = new Set(profile.testimonials.map((t) => t.id));
  assert.equal(ids.size, profile.testimonials.length, "testimonial ids are unique");
});

test("every work page is backed by something a visitor can check", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  assert.ok(site.works.lancers.length >= 1);
  for (const w of site.works.sites) {
    const html = files[`works/${w.id}/index.html`];
    assert.ok(html.includes(`href="${w.url}" target="_blank" rel="noopener"`), `${w.id} links to the live site`);
    assert.ok(w.role && html.includes(esc(w.role)), `${w.id} states the role`);
  }
  for (const w of site.works.lancers) {
    assert.ok(w.reviews.length > 0, `${w.id} has at least one review`);
    const html = files[`works/${w.id}/index.html`];
    for (const t of w.reviews) {
      assert.ok(html.includes(`reviews/#${t.id}`), `${w.id} links to review ${t.id}`);
      if (t.comment) assert.ok(html.includes(esc(t.comment)), `${w.id} quotes review ${t.id} in full`);
      assert.match(files["reviews/index.html"], new RegExp(`works/${w.id}/`), `review page links back to ${w.id}`);
    }
    if (w.job) assert.ok(html.includes(`https://www.lancers.jp/work/detail/${w.job}`), `${w.id} links to its public job post`);
    assert.doesNotMatch(html, /【クライアント様のご評価より】|【掲載画像】/, `${w.id}: Lancers-only blocks are dropped`);
  }
  const featured = site.works.lancers.filter((w) => w.featured);
  // The home page shows the live sites' real screens in device frames;
  // every featured work is on the works index.
  for (const w of site.works.sites) assert.ok(files["index.html"].includes(`works/${w.id}/`), `home shows the live site ${w.id}`);
  assert.ok(files["index.html"].includes('href="./works/"'), "home links to the works index");
  for (const w of featured) assert.ok(files["works/index.html"].includes(`works/${w.id}/`), `works index shows featured ${w.id}`);
  for (const page of Object.keys(files).filter((f) => f.endsWith(".html"))) {
    assert.match(files[page], /<meta property="og:image" content="https:\/\/[^"]+\.(png|jpg|webp)">/, `${page} has a share image`);
  }
});

test("works.yml typos fail the build", () => {
  const base = {
    "site/packages.yml": "{}\n",
    "site/assets/media/w.webp": "x",
  };
  const profile = { site_url: "https://x.example/", services: [], cases: [], testimonials: [{ id: "t1", comment: "c" }] };
  const badReview = tmpRepo({ ...base, "site/works.yml": "lancers:\n  - id: a\n    cover: media/w.webp\n    reviews: [t2]\n" });
  assert.throws(() => loadSite({ root: badReview, profile, today }), /unknown testimonial "t2"/);
  const badImage = tmpRepo({ ...base, "site/works.yml": "lancers:\n  - id: a\n    cover: media/missing.webp\n    reviews: [t1]\n" });
  assert.throws(() => loadSite({ root: badImage, profile, today }), /site\/assets\/media\/missing\.webp does not exist/);
  const dup = tmpRepo({ ...base, "site/works.yml": "lancers:\n  - { id: a, cover: media/w.webp, reviews: [t1] }\n  - { id: a, cover: media/w.webp, reviews: [t1] }\n" });
  assert.throws(() => loadSite({ root: dup, profile, today }), /duplicate id "a"/);
});

test("the works index says the Lancers works are shown as illustrations; no page carries an AI-character line (your choice, 2026-11-10)", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  for (const page of Object.keys(files).filter((f) => f.endsWith(".html"))) {
    assert.doesNotMatch(files[page], /AIで生成した(イメージ)?キャラクター/, page);
  }
  assert.match(files["works/index.html"], /案件ごとのイラストで紹介しています/, "works index says why the Lancers works are illustrations");
});

test("your emblem is on every page, and every service and work has its own picture", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  const home = files["index.html"];
  const { art } = site;
  assert.ok(art.emblem && art.emblemSmall);
  for (const page of Object.keys(files).filter((f) => f.endsWith(".html") && f !== "404.html")) {
    assert.match(files[page], /class="mark" src="[./]*assets\/brand\/emblem-160\.webp"/, `${page} shows the emblem in the header`);
  }
  for (const s of site.services) {
    const plate = site.art.stage(`svc-${s.id}`);
    assert.ok(plate.plate, `${s.id} has its artwork`);
    assert.ok(files["services/index.html"].includes(`src="../${plate.wide}"`), `services index shows the picture of ${s.id}`);
    const html = files[`services/${s.id}/index.html`];
    assert.ok(html.includes(`<meta property="og:image" content="${new URL(plate.wide, site.profile.site_url).href}">`), `${s.id} share image`);
  }
  for (const w of site.works.lancers) {
    const plate = site.art.stage(`work-${w.id}`);
    assert.ok(files["works/index.html"].includes(`src="../${plate.wide}"`), `works index shows the scene of ${w.id}`);
  }
  for (const w of site.works.sites) assert.ok(home.includes(`src="./${w.top}"`), `home shows the real screen of ${w.id}`);
});

test("media.yml typos fail the build", () => {
  const profile = { site_url: "https://x.example/", services: [], cases: [], testimonials: [] };
  const bad = tmpRepo({ "site/packages.yml": "{}\n", "site/media.yml": "emblem: brand/missing.webp\n" });
  assert.throws(() => loadSite({ root: bad, profile, today }), /site\/assets\/brand\/missing\.webp does not exist/);
});

test("images carry their real size, so nothing jumps while they load", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  assert.deepEqual(imageSize(path.join(ROOT, "site", "assets", "media", "designs", "775308.webp")), [640, 500]);
  assert.deepEqual(imageSize(path.join(ROOT, "site", "assets", "brand", "apple-touch-icon.png")), [180, 180]);
  for (const page of Object.keys(files).filter((f) => f.endsWith(".html"))) {
    for (const [tag] of files[page].matchAll(/<img\b[^>]*>/g)) assert.match(tag, /width="\d+" height="\d+"/, `${page}: ${tag}`);
  }
});

test("Lancers works use your own portfolio images, and assets carry a version", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  for (const w of site.works.lancers) assert.match(w.cover, /^assets\/media\/portfolio\//, `${w.id} uses an image from your portfolio`);
  assert.match(site.assetVersion, /^[0-9a-f]{8}$/);
  assert.ok(files["index.html"].includes(`assets/style.css?v=${site.assetVersion}`));
  assert.ok(files["works/index.html"].includes(`assets/app.js?v=${site.assetVersion}`));
});

test("the contact page has the inquiry form and no address; no shipped script contains one", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  const html = files["contact/index.html"];
  assert.match(html, /<form[^>]+id="inquiry"/);
  assert.match(html, /assets\/contact\.js/);
  for (const f of ["app.js", "contact.js", "celestial.js"]) {
    const file = path.join(ROOT, "site", "assets", f);
    if (!fs.existsSync(file)) continue;
    const js = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(js, /mailto:/i, `${f} has a mailto link`);
    assert.doesNotMatch(js, /[A-Za-z0-9._%+-]+@(?:gmail|yahoo|outlook|icloud|hotmail)\.[a-z.]+/i, `${f} contains a mailbox address`);
  }
});

test("every service and work page has its own hero scene, and each page's chapters are in reading order", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  for (const s of site.services) assert.match(files[`services/${s.id}/index.html`], new RegExp(`data-scene="svc-${s.id}"`));
  for (const w of site.works.all) assert.match(files[`works/${w.id}/index.html`], new RegExp(`data-scene="work-${w.id}"`));
  const svc = files["services/ai-chatbot/index.html"];
  const order = ["intro-title", "scope-title", "process-title", "faq-title", "price-title"].map((id) => svc.indexOf(`id="${id}"`));
  assert.ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), `service chapters in order: ${order}`);
  const scenes = new Set();
  for (const page of Object.keys(files).filter((f) => f.endsWith(".html"))) for (const [, n] of files[page].matchAll(/data-scene="([^"]+)"/g)) scenes.add(n);
  assert.equal(scenes.size, 7 + site.services.length + site.works.all.length, "one scene per page (404 has none)");
  assert.match(files["contact/index.html"], /<div class="inq-window">\s*<img class="inq-bg"/, "the contact form window has its picture inside");
});

test("the pages carry the mockups' elements", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  const works = files["works/index.html"];
  assert.equal((works.match(/class="gdev"/g) ?? []).length, site.works.sites.length, "live sites show their screens in a device frame");
  assert.equal((works.match(/class="gcard-media gcard-scene"/g) ?? []).length, site.works.lancers.length, "other works show their scene");
  const svc = files["services/index.html"];
  if (site.art.stage("services").plate) assert.equal((svc.match(/class="svc-label"/g) ?? []).length, 8, "the eight symbols are labelled");
  for (const s of site.services) assert.ok(svc.includes(s.card[0]), `${s.id} card has its two-line description`);
  assert.equal((svc.match(/お問い合わせ<svg/g) ?? []).length, 8, "each service card has an inquiry button");
  const about = files["about/index.html"];
  assert.doesNotMatch(about, /Experience|これまでの歩み|class="timeline"/, "no Experience section on the about page (you, 2026-12-28)");
  for (const t of ["深く考える", "丁寧につくる", "そして、磨き続ける"]) assert.ok(about.includes(t), `manifesto: ${t}`);
  for (const v of loadProfile().values) assert.ok(about.includes(esc(v)), `manifesto keeps the value: ${v}`);
  assert.match(about, /class="hero-caption"/);
  assert.equal((files["prices/index.html"].match(/class="step-glass"/g) ?? []).length, 4, "pricing steps stand on glass blocks");
  const rv = files["reviews/index.html"];
  assert.ok((rv.match(/class="qc-head"/g) ?? []).length >= 20, "review cards have a title row");
  // The communication section: three glass bubbles with titles, carrying your first three values.
  assert.equal((rv.match(/class="dlg-b-title"/g) ?? []).length, 3, "three titled bubbles");
  for (const v of (loadProfile().values ?? []).slice(0, 3)) assert.ok(rv.includes(esc(v)), `bubble keeps the value: ${v}`);
});

test("the home page uses the pilot plates when they exist, and its links survive", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const home = renderSite(site)["index.html"];
  if (site.art.section("sec-home-hero")) {
    assert.match(home, /class="stage stage-dark stage-home stage-pilot"/);
    assert.match(home, /<source media="\(max-width: 760px\)" srcset="\.\/assets\/plates\/sec-home-hero-m\.webp"/, "phones get the portrait hero");
  }
  // Selected Work: real screens in a laptop and a tablet: live sites (their case pages), then your
  // own product (in a new tab), then a featured Lancers work's cover (its case page).
  assert.doesNotMatch(home, /sec-home-sel\.webp/, "the baked picture (with a portfolio cover) is not used");
  const dev = (cls) => new RegExp(`class="${cls}(?: dev-art)?" href="(\\.\\/works\\/[^"]*"|https:\\/\\/[^"]+" target="_blank" rel="noopener") aria-label="[^"]+"><span class="dev-screen"><img[^>]+alt="[^"]+"`);
  assert.match(home, dev("dev-laptop"));
  assert.match(home, dev("dev-tablet"));
  if (!site.works.sites.length && site.works.products.length) {
    const p = site.works.products[0];
    assert.ok(home.includes(`class="dev-laptop" href="${esc(p.url)}" target="_blank" rel="noopener"`), "with no live sites, the laptop opens your product");
    assert.ok(home.includes(`src="./${p.shot}"`), "and shows its real screen");
  }
  if (!site.works.sites.length && !site.works.products.length) {
    // Then your featured portfolio items, linked to the works page's portfolio.
    const [laptop, tablet] = site.works.designs.filter((w) => w.featured);
    for (const [cls, w] of [["dev-laptop", laptop], ["dev-tablet", tablet]]) {
      assert.ok(w, `a featured portfolio item for the ${cls}`);
      assert.ok(home.includes(`class="${cls}" href="./works/#designs"`) && home.includes(`src="./${w.shot}"`), `the ${cls} shows ${w.name}`);
    }
    assert.match(home, /ランサーズで評価をいただいた案件\d+件と、<br>ポートフォリオ\d+件。/);
  }
  // Upscaled copies go to large and high-density screens only, through srcset (phones keep the 1× files).
  for (const name of ["sec-home-hero", "sec-home-exp", "sec-home-reel", "sec-home-cta"]) {
    const a = site.art.section(name);
    if (a?.src2x) assert.ok(home.includes(`${a.src} ${a.w}w, ./${a.src2x} ${a.w2}w`), `${name} offers its 2× copy`);
  }
  assert.doesNotMatch(home, /sec-home-hero-m[^"]*-2x/, "the phone hero has no 2× copy");
  // Cut-outs are decoration only.
  for (const m of home.matchAll(/<div class="seam [^"]+"([^>]*)>/g)) assert.match(m[1], /aria-hidden="true"/);
  for (const m of home.matchAll(/<img class="deco [^"]+"[^>]*>/g)) assert.match(m[0], /alt=""/);
});


test("the other pages use their pilot plates where they exist, keeping their text", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  const prices = files["prices/index.html"];
  if (site.art.section("sec-prices-steps")) {
    assert.match(prices, /class="ch ch-mist plan[^"]* plan-pilot"/);
    assert.match(prices, /class="plan-art"/);
    // the four steps stay real text over the picture
    for (const t of ["課題の整理", "スコープ設計", "実行・検証", "展開・拡張"]) assert.ok(prices.includes(`<h3 class="step-title">${t}</h3>`), t);
  }
  if (site.art.section("sec-works-next")) assert.match(files["works/index.html"], /sec-works-next\.webp/);
  if (site.art.section("sec-reviews-cta")) assert.match(files["reviews/index.html"], /sec-reviews-cta\.webp/);
  if (site.art.section("sec-about-bio")) assert.match(files["about/index.html"], /class="ch ch-pearl bio has-sec"/);
  // the service labels still link to all eight services
  const svc = files["services/index.html"];
  for (const s of site.services) assert.ok(svc.includes(`class="svc-label" href="../services/${s.id}/"`), s.id);
});

test("classes the body carries (hero-*, route-*, page-*) are never reused to style an element", () => {
  // 2026-11-11: a spotlight element named .hero-light made every light page invisible.
  const css = fs.readFileSync(path.join(ROOT, "site", "assets", "style.css"), "utf8");
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const sel of m[1].split(",").map((x) => x.trim())) {
      if (/^\.(hero-(light|dark)|page-[a-z]+)$/.test(sel)) assert.fail(`"${sel}" styles the <body> itself: ${m[2].trim().slice(0, 60)}`);
    }
  }
});

test("search verification and analytics tags come from profile.yml, and the contact page has no beacon", () => {
  const profile = loadProfile();
  const off = renderSite(loadSite({ root: ROOT, profile: { ...profile, site_verification: {}, analytics: {} }, today }));
  for (const [f, html] of Object.entries(off)) if (f.endsWith(".html")) assert.doesNotMatch(html, /cloudflareinsights|google-site-verification/, f);
  const on = renderSite(loadSite({ root: ROOT, profile: { ...profile, site_verification: { google: "abcDEF_123-xyz" }, analytics: { cloudflare: "0123456789abcdef0123456789abcdef" } }, today }));
  assert.match(on["index.html"], /<meta name="google-site-verification" content="abcDEF_123-xyz">/);
  assert.doesNotMatch(on["about/index.html"], /google-site-verification/);
  assert.match(on["about/index.html"], /data-cf-beacon='\{"token": "0123456789abcdef0123456789abcdef"\}'/);
  assert.doesNotMatch(on["contact/index.html"], /cloudflareinsights/);
});

test("the IndexNow key file is published at the site root, and only when profile.yml has a key", () => {
  const profile = loadProfile();
  const off = renderSite(loadSite({ root: ROOT, profile: { ...profile, indexnow: "" }, today }));
  assert.deepEqual(Object.keys(off).filter((f) => f.endsWith(".txt")).sort(), ["llms.txt", "robots.txt"]);
  const on = renderSite(loadSite({ root: ROOT, profile: { ...profile, indexnow: "abcdef0123456789" }, today }));
  assert.equal(on["abcdef0123456789.txt"], "abcdef0123456789");
  assert.throws(() => renderSite(loadSite({ root: ROOT, profile: { ...profile, indexnow: "../x" }, today })), /indexnow/);
});

test("team projects: not on the works page and no pages of their own (2026-12-28); still on the service pages", () => {
  const profile = loadProfile();
  const site = loadSite({ root: ROOT, profile, today });
  const files = renderSite(site);
  const works = files["works/index.html"];
  assert.doesNotMatch(works, /id="confidential"|Confidential Projects|名前を伏せた|チーム開発|チームでの開発プロジェクト/, "no team projects on the works page");
  assert.match(works, /id="nda"/, "the works page still says how confidentiality is kept");
  assert.match(works, new RegExp(`<dt>ランサーズのポートフォリオ</dt><dd><b class="tale-count" data-to="${site.works.designs.length}">`), "the portfolio takes the team projects' place in the track record");
  assert.match(files["index.html"], /<dt>チームでの開発プロジェクト<\/dt>/, "the home page's track record keeps them");
  assert.doesNotMatch(files["sitemap.xml"], new RegExp(profile.cases.map((c) => `works/${c.id}/`).join("|")), "no case page in the sitemap");
  const kb = buildKnowledge(site, { root: ROOT });
  for (const c of profile.cases) {
    const svc = site.services.find((s) => s.cases.some((x) => x.id === c.id));
    assert.ok(svc, `${c.id} is on a service page`);
    assert.ok(files[`services/${svc.id}/index.html`].includes(esc(c.result)), `${c.id} states its result on ${svc.id}`);
    assert.equal(kb.find((d) => d.id === `case-${c.id}`)?.url, `services/${svc.id}/`, `the assistant cites ${svc.id} for ${c.id}`);
  }
  for (const [f, html] of Object.entries(files)) if (f.endsWith(".html")) assert.doesNotMatch(html, new RegExp(`href="(?:\\.\\./)*works/(?:${profile.cases.map((c) => c.id).join("|")})/"`), `${f} links to a removed case page`);
});

test("live sites: each listed site has its screen and opens in a new tab; the counts add up", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  const works = files["works/index.html"];
  const show = site.works.showcase;
  if (!show.length) {
    // Emptied on 2026-11-12: no section, no count, nothing for the assistant.
    assert.doesNotMatch(works, /id="live-sites"|class="show-card"/);
    assert.doesNotMatch(works, /<dt[^>]*>制作に携わった公開中のサイト/, "no live-sites figure in the track record");
    assert.doesNotMatch(files["index.html"], /公開中のサイト\d+件/);
    assert.match(works, /24時間以内の返信率/, "the track record keeps eight figures");
    assert.doesNotMatch(files["index.html"] + works, /公開中のサイトとして紹介している/, "no exception to the 'no client screens' promise");
    return;
  }
  for (const x of show) {
    assert.ok(works.includes(`href="${esc(x.url)}" target="_blank" rel="noopener"`), `${x.name} links out`);
    assert.ok(works.includes(`src="../${x.shot}"`), `${x.name} shows its screen`);
  }
  assert.equal(new Set(show.map((x) => x.url)).size, show.length, "no site listed twice");
  // One block per kind of site, every site in exactly one block, each headed with its count.
  const groups = site.works.showcaseGroups;
  assert.equal(groups.reduce((t, g) => t + g.items.length, 0), show.length, "every site is in a group");
  for (const g of groups) assert.ok(works.includes(`${esc(g.ja)}<small>${g.items.length}件</small></h3>`), `${g.ja} has its heading and count`);
  const n = site.works.sites.length + show.length;
  assert.match(files["index.html"], new RegExp(`公開中のサイト${n}件`), "home says how many");
  assert.match(works, new RegExp(`data-to="${n}"`), "the track record counts them");
});

test("your Lancers portfolio: every item, linked to Lancers, with no heading or intro", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  const works = files["works/index.html"];
  const { designs, designGroups } = site.works;
  assert.equal(designs.length, Number(/^(\d+)/.exec(loadProfile().lancers.portfolio)[1]), "site/designs.yml vs profile.yml lancers.portfolio");
  const sec = /<section [^>]*id="designs"[\s\S]*?<\/section>/.exec(works)?.[0] ?? "";
  assert.ok(sec, "the portfolio section is on the works page");
  assert.doesNotMatch(sec, /Design Works|デザイン作品|架空|新しいタブで開きます。<\/p>/, "no heading or intro (you, 2026-12-21)");
  assert.doesNotMatch(works + files["llms.txt"], /架空のサービス|デザイン作品/, "called your portfolio everywhere");
  for (const w of designs) {
    assert.ok(works.includes(`<li class="dz-card"><a href="https://www.lancers.jp/profile/navi_work/portfolio_popup/${w.id}" target="_blank" rel="noopener">`), `${w.id} links to its Lancers page`);
    assert.ok(works.includes(`src="../${w.shot}"`), `${w.id} shows its picture`);
    assert.ok(!/しました$/.test(w.name) && w.title.startsWith(w.name), `${w.id}: card name "${w.name}"`);
  }
  assert.equal(designGroups.reduce((t, g) => t + g.items.length, 0), designs.length, "every item is in a group");
  for (const g of designGroups) assert.ok(works.includes(`${esc(g.ja)}<small>${g.items.length}件</small></h2>`), `${g.ja} has its heading and count`);
  assert.doesNotMatch(works, /dz-more|残りの\d+件を見る/, "every item shown, no button (you, 2026-12-21)");
  assert.equal((works.match(/<li class="dz-card">/g) ?? []).length, designs.length, "all of them on the page");
  // The assistant and llms.txt list them as your portfolio, never as client work.
  assert.match(files["llms.txt"], /ポートフォリオ（\d+件）.*匠が制作した作品/);
  const kb = buildKnowledge(site, { root: ROOT }).find((d) => d.id === "designs");
  assert.ok(kb && /匠が制作した作品を\d+件/.test(kb.blocks[0]), "the assistant knows your portfolio");
  assert.ok(kb.blocks.every((b) => !/ご依頼|お客さま|架空/.test(b)), "neither client work nor fictional");
  for (const w of designs) assert.ok(kb.blocks.some((b) => b.includes(w.name)), `the assistant knows ${w.name}`);
});

test("your own products: none listed since 2026-12-21, and faq.shanaiai.com is nowhere", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const files = renderSite(site);
  const works = files["works/index.html"];
  for (const [f, html] of Object.entries(files)) assert.ok(!String(html).includes("faq.shanaiai.com") && !String(html).includes("社内FAQ AI"), `${f} mentions 社内FAQ AI`);
  for (const x of site.works.products) {
    assert.ok(!works.includes(x.shot) && !/id="products"|prod-card/.test(works), `${x.name} has no section on the works page (you, 2026-12-21)`);
    assert.ok(files["index.html"].includes(`class="sel-product-link" href="${esc(x.url)}" target="_blank" rel="noopener"`), `${x.name} is linked from the home page`);
    assert.ok(files["index.html"].includes(esc(x.product)), `${x.name}'s one-line description is shown`);
    assert.ok(files["llms.txt"].includes(`[${x.name}](${x.url})`), `${x.name} is in llms.txt`);
  }
  assert.equal(new Set(site.works.products.map((x) => x.url)).size, site.works.products.length, "no product listed twice");
});

test("consultations on Lancers only: the contact page says why, links to Lancers, and the form is switched off", async () => {
  const { LANCERS_ONLY } = await import("../scripts/lib/site-core.mjs");
  const profile = loadProfile();
  const site = loadSite({ root: ROOT, profile, today });
  assert.equal(site.lancersOnly, LANCERS_ONLY, "profile.yml contact_form.accepting: false");
  const files = renderSite(site);
  const c = files["contact/index.html"];
  assert.match(c, /お客さまの安全と、より確実なお取引のため、<br>現在ご相談は<strong>ランサーズでのみ<\/strong>受け付けています。/);
  assert.ok(c.includes(`class="btn btn-gold btn-lg inq-lancers" href="${esc(profile.contact_url)}" target="_blank" rel="noopener"`), "a Lancers button");
  assert.match(c, /<fieldset class="inq-off" disabled>[\s\S]*<button class="btn btn-gold btn-lg inq-submit" type="submit" disabled>[\s\S]*<\/fieldset>\s*<\/form>/, "every field and the button are disabled");
  assert.doesNotMatch(c, /<form[^>]*\baction=/, "nothing is posted");
  assert.doesNotMatch(c, /id="privacy"|同意して送信する/, "no consent step for a form that takes nothing");
  // Every page's FAQ and the assistant say the same.
  assert.match(files["prices/index.html"], /どこから相談・依頼できますか？[\s\S]*ランサーズでのみ受け付けています/);
  assert.match(files["llms.txt"], /ご相談: ランサーズのみ/);
});

test("works: the note about illustrations comes first, under the headline", () => {
  const site = loadSite({ root: ROOT, profile: loadProfile(), today });
  const works = renderSite(site)["works/index.html"];
  const note = "ランサーズの案件は、お客さまの画面を載せられないため、案件ごとのイラストで紹介しています";
  assert.equal(works.split(note).length - 1, 1, "shown once");
  assert.ok(works.indexOf(note) < works.indexOf('class="ggrid'), "before the gallery");
  assert.ok(works.indexOf(note) > works.indexOf("<h1"), "after the headline");
});

test("no GitHub link anywhere on the site", () => {
  const files = renderSite(loadSite({ root: ROOT, profile: loadProfile(), today }));
  for (const [name, body] of Object.entries(files)) if (/\.(html|txt|xml|json)$/.test(name)) assert.doesNotMatch(body, /github\.com|>GitHub</i, name);
});
