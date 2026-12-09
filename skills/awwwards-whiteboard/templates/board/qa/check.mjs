import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import fsSync from "node:fs";
import os from "node:os";
import pathMod from "node:path";
async function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_CORE];
  let cur = pathMod.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    candidates.push(pathMod.join(cur, "node_modules/playwright-core/index.mjs"));
    candidates.push(pathMod.join(cur, "node_modules/playwright/index.mjs"));
    cur = pathMod.dirname(cur);
  }
  const hit = candidates.find((p) => p && fsSync.existsSync(p));
  if (hit) return import(hit);
  try { return await import("playwright-core"); } catch {}
  try { return await import("playwright"); } catch {}
  throw new Error("playwright-core not found; run npm install playwright-core or set PLAYWRIGHT_CORE");
}
const { webkit } = await loadPlaywright();

const url = (process.env.BOARD_URL || "http://127.0.0.1:8787/").replace(/\/?$/, "/");
const boardHtml = await readFile(new URL("../index.html", import.meta.url), "utf8");
const serverResponse = await fetch(url, { signal: AbortSignal.timeout(10_000) });
assert.ok(serverResponse.ok, "Could not fetch the served board: " + serverResponse.status);
assert.equal(await serverResponse.text(), boardHtml, "Server is serving a different index.html");
const data = JSON.parse(await readFile(new URL("../data.json", import.meta.url), "utf8"));
const sections = JSON.parse(await readFile(new URL("../../sections.json", import.meta.url), "utf8"));
const appLabel = data.application_label || "Application";
const appText = (item) => item.application || item.for_brand;
const primarySecId = data.sections.find((s) => s.picks.length)?.id || sections.find((s) => s.id === "H06")?.id || sections[0].id;
const secondarySecId = sections.find((s) => s.id === "P06" && s.id !== primarySecId)?.id || sections.at(-1).id;
const picks = data.sections.flatMap((section) => section.picks);
const clips = [...data.sections.flatMap((section) => section.library), ...data.more];
const boardItems = [...data.sections.flatMap((section) => [...section.picks, ...section.library]), ...data.more];
const pickRow = data.mock ? data.sections.find((section) => section.id === primarySecId)
  : data.sections.find((section) => section.picks.length > 1) || data.sections.find((section) => section.picks.length);
const fixture = data.mock ? "mock" : "real";
assert.deepEqual(data.sections.map((section) => section.id), sections.map((section) => section.id));
assert.deepEqual(data.counts, { picks: picks.length, clips: clips.length, sections: sections.length });
if (data.mock) {
  for (const [index, section] of sections.entries()) {
    const [minimum, maximum = minimum] = section.picks.split("-").map(Number);
    const count = data.sections[index].picks.length;
    assert.ok(count >= minimum && count <= maximum, "Mock pick count for " + section.id);
  }
  assert.equal(clips.length, 60);
  assert.ok(!clips.some((clip) => ["L091", "L092", "L093", "L094", "L095"].includes(clip.id)));
  assert.ok(data.sections.find((section) => section.id === primarySecId).library.some((clip) => clip.id === "L015"));
}
const csp = [
  "default-src 'none'", "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline' https://fonts.googleapis.com", "font-src https://fonts.gstatic.com",
  "img-src 'self'", "media-src 'self'", "connect-src 'self'", "base-uri 'none'", "object-src 'none'",
].join("; ");

let failures = 0;
let loggedBrowser = false;

async function verify(label, check) {
  try {
    await check();
    console.log("PASS " + label);
  } catch (error) {
    failures += 1;
    console.error("FAIL " + label + "\n" + error.stack);
  }
}

async function newTestPage(width, height, options = {}) {
  const browser = await webkit.launch();
  if (!loggedBrowser) {
    console.log("  Playwright WebKit " + browser.version());
    loggedBrowser = true;
  }
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: "light", ...options });
  const errors = [];
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(45000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("request", (request) => {
    const address = request.url();
    const type = request.resourceType();
    // WebKit creates same-origin blob icons for its native video controls.
    if (type === "image" && address.startsWith("blob:" + url)) return;
    if (type === "stylesheet" && address.startsWith("https://fonts.googleapis.com/")) return;
    if (type === "font" && address.startsWith("https://fonts.gstatic.com/")) return;
    if (address !== url && address !== url + "data.json" && !address.startsWith(url + "media/")) errors.push("Unexpected request: " + address);
  });
  await page.exposeFunction("recordBoardCspViolation", (directive, uri) => errors.push("CSP " + directive + ": " + uri));
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (event) => {
    window.recordBoardCspViolation(event.effectiveDirective, event.blockedURI);
  }));
  await page.route(url, (route) => route.fulfill({
    contentType: "text/html; charset=utf-8", body: boardHtml, headers: { "content-security-policy": csp },
  }));
  if (process.env.BOARD_QA_LIVE_FONT !== "1") {
    await page.route("https://fonts.googleapis.com/**", (route) => route.fulfill({ contentType: "text/css", body: "" }));
  }
  return { page, browser, errors };
}

async function ready(page, hash = "", clipCount = clips.length) {
  await page.goto(url + hash, { waitUntil: "domcontentloaded" });
  await page.locator('#viewport[aria-busy="false"]').waitFor({ timeout: 30000 });
  await page.evaluate(() => document.fonts.ready);
  const summary = await page.locator("#summary").innerText();
  assert.ok(summary.startsWith(picks.length + " picks · " + clipCount + " studio clips · " + sections.length + " sections · "), summary);
  assert.equal(summary.endsWith(" · Mock data"), data.mock);
}

async function screenshot(page, name) {
  await page.screenshot({ path: fileURLToPath(new URL(fixture + "-" + name + ".png", import.meta.url)) });
}

function tile(page, id) {
  return page.locator('[data-id="' + id + '"]');
}

async function rowsMatch(page) {
  const actual = await page.locator(".board-row").evaluateAll((rows) => rows.map((row) => ({
    id: row.dataset.section,
    picks: row.querySelectorAll(".picks .tile").length,
    clips: row.querySelectorAll(".studio-tiles .tile").length,
  })));
  assert.deepEqual(actual, data.sections.map((row) => ({ id: row.id, picks: row.picks.length, clips: row.library.length })));
  assert.deepEqual(actual.map((row) => row.id), sections.map((row) => row.id));
  const counts = actual.map((row) => row.picks + " + " + row.clips);
  const titles = ["Home page", "Site-wide systems", "Inner pages"];
  if (data.more.length) {
    counts.push("0 + " + data.more.length);
    titles.push("More motion from Awwwards");
  }
  assert.deepEqual(await page.locator(".index-count").allTextContents(), counts);
  assert.deepEqual(await page.locator(".zone-title").allTextContents(), titles);
  assert.equal(await page.locator('[data-section="MORE"] .tile').count(), data.more.length);
  assert.equal(await page.locator(".coming").count(), data.sections.filter((row) => !row.picks.length).length);
}

async function camera(page) {
  return page.locator("#world").evaluate((world) => {
    const { m11, m41, m42 } = new DOMMatrixReadOnly(getComputedStyle(world).transform);
    return { scale: m11, x: m41, y: m42 };
  });
}

async function waitCamera(page, expected) {
  await page.waitForFunction((target) => {
    const world = document.getElementById("world");
    const { m11, m41, m42 } = new DOMMatrixReadOnly(getComputedStyle(world).transform);
    return (target.scale === undefined || Math.abs(m11 - target.scale) < .0001)
      && (target.x === undefined || Math.abs(m41 - target.x) < .1)
      && (target.y === undefined || Math.abs(m42 - target.y) < .1);
  }, expected);
}

async function atRow(page, id, mobile = false) {
  await page.waitForFunction(({ id, mobile }) => {
    const row = document.querySelector('[data-section="' + id + '"] .row-heading').getBoundingClientRect();
    const view = document.getElementById("viewport").getBoundingClientRect();
    const top = mobile ? 12 : 32;
    return Math.abs(row.top - view.top - top) < .9 && Math.abs(row.left - view.left - (mobile ? 16 : 34)) < .9;
  }, { id, mobile });
  assert.equal(await page.locator(".index-link[aria-current]").getAttribute("href"), "#" + id);
}

async function tileCentered(page, id, mobile) {
  await page.waitForFunction(({ id, mobile }) => {
    const card = document.querySelector('[data-id="' + id + '"]').getBoundingClientRect();
    const view = document.getElementById("viewport").getBoundingClientRect();
    if (mobile) {
      const snapped = Math.abs(card.left - view.left - 16) < 1 || Math.abs(card.right - view.right + 16) < 1;
      return snapped && card.top >= view.top && card.bottom <= view.bottom;
    }
    return Math.abs(card.left + card.width / 2 - view.left - view.width / 2) < 1
      && Math.abs(card.top + card.height / 2 - view.top - view.height / 2) < 1;
  }, { id, mobile });
}

function matchesSearch(item, value) {
  const haystack = [item.site, item.studio, item.element_title, item.tags, item.what,
    item.why, item.how, appText(item), item.stack].flat().filter(Boolean).join(" ").toLowerCase();
  return value.toLowerCase().trim().split(/\s+/).every((term) => haystack.includes(term));
}

async function checkSearch(page, mobile) {
  await page.keyboard.press("/");
  const search = page.locator("#search");
  assert.equal(await search.evaluate((input) => input === document.activeElement), true);
  const sample = pickRow?.picks[0] || clips[0];
  const queries = data.mock ? ["Contour Room", "Common Geometry", "h06", "behind a fixed grid"]
    : [sample?.site, sample?.studio, sample?.tags?.[0], sample?.what].filter(Boolean);
  for (const query of queries) {
    const expected = boardItems.filter((item) => matchesSearch(item, query)).length;
    await search.fill(query);
    assert.equal(await page.locator("#match-count").innerText(), expected + (expected === 1 ? " match" : " matches"));
    assert.equal(await page.locator(".tile.dimmed").count(), boardItems.length - expected);
  }
  await search.fill("a query with no matches");
  assert.equal(await page.locator("#match-count").innerText(), "0 matches");
  if (sample) {
    const key = data.mock ? "h06" : queries.find((query) => boardItems.filter((item) => matchesSearch(item, query)).length > 1) || sample.site;
    await search.fill(key);
    for (const item of boardItems.filter((item) => matchesSearch(item, key)).slice(0, 2)) {
      await search.press("Enter");
      await tileCentered(page, item.id, mobile);
    }
  }
  await search.fill("");
  assert.equal(await page.locator(".tile.dimmed").count(), 0);
  assert.equal(await page.locator("#match-count").isHidden(), true);
}

async function checkDrawer(page, mobile) {
  const row = pickRow.picks;
  const index = Math.min(1, row.length - 1);
  const pick = row[index];
  await positionTile(page, pick.id, mobile);
  const opener = tile(page, pick.id).getByRole("button");
  if (mobile) {
    const media = await tile(page, pick.id).locator(".tile-media").boundingBox();
    await page.touchscreen.tap(media.x + media.width / 2, media.y + media.height / 2);
  } else {
    await opener.focus();
    await opener.press("Enter");
  }
  const drawer = page.locator("#drawer");
  await drawer.waitFor();
  const bounds = await drawer.boundingBox();
  assert.ok(Math.abs(bounds.width - (mobile ? 390 : 560)) < .5);
  assert.equal(bounds.x, mobile ? 0 : 880);
  assert.equal(await drawer.getByRole("heading").innerText(), pick.site);
  const details = [["What", pick.what], ["Why", pick.why], ["How", pick.how], [appLabel, appText(pick)],
    ["Stack", pick.stack?.length], ["Tags", pick.tags?.length], ["Effort", pick.effort], ["Source", pick.source || pick.clip_source]];
  assert.deepEqual(await drawer.locator("dt").allTextContents(), details.filter(([, value]) => value).map(([label]) => label));
  if (Number.isFinite(pick.source?.t0) && Number.isFinite(pick.source?.t1)) {
    assert.ok((await drawer.locator("#drawer-details").innerText()).includes(pick.source.t0 + " s–" + pick.source.t1 + " s"));
  }
  assert.equal(await drawer.locator("#drawer-video").getAttribute("src"), "./" + pick.clip);
  assert.equal(await drawer.locator("#drawer-video").evaluate((video) => video.controls && video.muted), true);
  assert.equal(await drawer.getByRole("link", { name: "Live site" }).getAttribute("target"), "_blank");
  if (pick.awwwards_url) assert.equal(await drawer.getByRole("link", { name: "Awwwards" }).getAttribute("rel"), "noopener");
  assert.equal(await page.locator(".tile video[src]").count(), 0);
  await playDrawerVideo(page);
  const position = drawer.locator("#drawer-position");
  assert.equal(await position.innerText(), (index + 1) + " of " + row.length);
  if (row.length > 1) {
    const forward = index + 1 < row.length;
    const adjacent = index + (forward ? 1 : -1);
    await page.keyboard.press(forward ? "ArrowRight" : "ArrowLeft");
    assert.equal(await position.innerText(), (adjacent + 1) + " of " + row.length);
    assert.equal(await drawer.locator("#drawer-video").getAttribute("src"), "./" + row[adjacent].clip);
    await drawer.getByRole("button", { name: forward ? "Previous" : "Next", exact: true }).click();
    assert.equal(await position.innerText(), (index + 1) + " of " + row.length);
  }
  await screenshot(page, mobile ? "mobile-drawer" : "desktop-drawer");
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  await page.waitForFunction(() => !document.getElementById("drawer-video").hasAttribute("src"));
  assert.equal(await opener.evaluate((button) => button === document.activeElement), true);
}

async function playbackReady(page, selector = ".tile") {
  await page.waitForFunction((selector) => [...document.querySelectorAll(selector + " video[src]")].some(
    (video) => !video.paused && video.currentTime > .12 && video.videoWidth > 0,
  ), selector);
}

async function playDrawerVideo(page) {
  await page.locator("#drawer-video").evaluate((video) => {
    video.play().catch((error) => { video.dataset.qaPlaybackError = error.message; });
  });
  await page.waitForFunction(() => {
    const video = document.getElementById("drawer-video");
    if (video.dataset.qaPlaybackError) throw new Error(video.dataset.qaPlaybackError);
    return video.currentTime > .12 && video.videoWidth > 0;
  }, undefined, { timeout: 30000 });
}

async function startPlaybackTrace(page) {
  await page.evaluate(() => {
    const totals = { playing: 0, assigned: 0, samples: 0 };
    const sample = () => {
      const videos = [...document.querySelectorAll(".tile video[src]")];
      totals.playing = Math.max(totals.playing, videos.filter((video) => !video.paused).length);
      totals.assigned = Math.max(totals.assigned, videos.length);
      totals.samples += 1;
    };
    const timer = setInterval(sample, 16);
    const observer = new MutationObserver(sample);
    observer.observe(document.getElementById("world"), { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });
    sample();
    window.finishTrace = () => { clearInterval(timer); observer.disconnect(); return totals; };
  });
}

async function assertNearest(page) {
  const counts = await page.evaluate(() => {
    const view = document.getElementById("viewport").getBoundingClientRect();
    const candidates = [];
    const active = [];
    for (const card of document.querySelectorAll(".tile:not([hidden])")) {
      const video = card.querySelector("video[src]");
      const box = card.querySelector(".tile-media").getBoundingClientRect();
      if (video) {
        assertVideoPolicy(video);
        active.push(card.dataset.id);
      }
      if (box.width < 200 || box.left >= view.right || box.right <= view.left || box.top >= view.bottom || box.bottom <= view.top) continue;
      const dx = box.left + box.width / 2 - (view.left + view.width / 2);
      const dy = box.top + box.height / 2 - (view.top + view.height / 2);
      candidates.push({ id: card.dataset.id, distance: dx * dx + dy * dy });
    }
    function assertVideoPolicy(video) {
      if (!(video.muted && video.loop && video.playsInline && video.getAttribute("src").startsWith("./media/"))) {
        throw new Error("Preview is missing its muted, loop, inline or local-source setting.");
      }
    }
    candidates.sort((a, b) => a.distance - b.distance);
    return { active: active.sort(), nearest: candidates.slice(0, 10).map((item) => item.id).sort(), eligible: candidates.length };
  });
  assert.deepEqual(counts.active, counts.nearest);
  return counts.eligible;
}

async function checkPublishBatches() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const manifest = JSON.parse(await readFile(root + "publish/batches.json", "utf8"));
  const locations = new Map();
  const sizes = [];
  assert.deepEqual(manifest[0].files.slice(0, 2).map((file) => file.as), ["index.html", "data.json"]);
  for (const [index, batch] of manifest.entries()) {
    assert.equal(batch.n, index + 1);
    assert.ok(batch.files.length <= 250);
    let bytes = 0;
    for (const file of batch.files) {
      assert.equal(file.path, root + file.as);
      assert.ok(!locations.has(file.as));
      locations.set(file.as, batch.n);
      bytes += (await stat(file.path)).size;
    }
    assert.ok(bytes <= 60 * 1024 ** 2);
    assert.ok(Math.abs(batch.mb - bytes / 1024 ** 2) <= .0005);
    sizes.push({ files: batch.files.length, miB: Math.round(bytes / 1024 ** 2 * 1000) / 1000 });
  }
  for (const item of [...picks, ...clips]) {
    assert.ok(locations.has(item.clip));
    assert.equal(locations.get(item.clip), locations.get(item.poster));
  }
  assert.equal(locations.size, 2 + 2 * (picks.length + clips.length));
  console.log("  Publish batches " + JSON.stringify(sizes));
}

async function checkLibraryLayout(page, mobile) {
  await rowsMatch(page);
  const blocks = [
    ...data.sections.filter((row) => row.library.length).map((row) => [row.id, row.library]),
    ...(data.more.length ? [["MORE", data.more]] : []),
  ];
  const actual = await page.locator(".studio-block").evaluateAll((nodes) => nodes.map((block) => {
    const strip = block.querySelector(".studio-tiles");
    const style = getComputedStyle(strip);
    return {
      id: block.closest("[data-section]").dataset.section,
      title: block.querySelector(".studio-title").textContent,
      items: [...strip.children].map((tile) => tile.dataset.id),
      display: style.display,
      snap: style.scrollSnapType,
      width: Math.round(strip.firstElementChild.getBoundingClientRect().width / (style.display === "grid"
        ? new DOMMatrixReadOnly(getComputedStyle(document.getElementById("world")).transform).m11 : 1)),
      columns: style.gridTemplateColumns,
    };
  }));
  assert.equal(actual.length, blocks.length);
  for (const [index, [id, items]] of blocks.entries()) {
    const block = actual[index];
    assert.equal(block.id, id);
    assert.equal(block.title, "Studio clips from Awwwards (" + items.length + ")");
    assert.deepEqual(block.items, items.map((item) => item.id));
    assert.equal(block.width, 260);
    assert.equal(block.display, mobile ? "flex" : "grid");
    if (mobile) assert.equal(block.snap, "x mandatory");
    else assert.equal(block.columns.split(" ").length, 8);
  }
  if (data.mock) {
    assert.deepEqual(actual[0].items, ["L005", "L004", "L010", "L003", "L002", "L001", "L007", "L006", "L011", "L009", "L008"]);
  }
  for (const item of clips.filter((clip) => !clip.site)) {
    const card = tile(page, item.id);
    assert.equal(await card.getByRole("button").textContent(), item.element_title);
    assert.equal(await card.getByRole("link").count(), [item.page_url, item.awwwards_url].filter(Boolean).length);
  }
}

async function positionTile(page, id, mobile) {
  await tile(page, id).evaluate((card, mobile) => {
    const view = document.getElementById("viewport");
    if (mobile) {
      card.scrollIntoView({ block: "center", inline: "start", behavior: "instant" });
    } else {
      const area = view.getBoundingClientRect();
      const box = card.getBoundingClientRect();
      view.dispatchEvent(new WheelEvent("wheel", {
        deltaX: box.left + box.width / 2 - area.left - area.width / 2,
        deltaY: box.top + box.height / 2 - area.top - area.height / 2,
        bubbles: true, cancelable: true,
      }));
    }
  }, mobile);
  await tileCentered(page, id, mobile);
}

async function checkStudioDrawer(page, mobile) {
  const lists = [...data.sections.map((row) => row.library), data.more];
  const block = data.mock ? data.sections.find((row) => row.id === primarySecId).library
    : lists.find((items) => items.length > 1 && items[0].what) || lists.find((items) => items.length > 1) || lists.find((items) => items.length);
  assert.ok(block, "No studio clips are ready for the library drawer check.");
  const clip = block[0];
  const card = tile(page, clip.id);
  await positionTile(page, clip.id, mobile);
  if (clip.site) assert.equal(await card.locator(".element-title").textContent(), clip.element_title);
  assert.equal(await card.locator(".tile-open").textContent(), clip.site || clip.element_title);
  assert.equal(await card.locator(".tile-note").last().textContent(), clip.what || "Notes coming");
  await page.waitForFunction((id) => document.querySelector('[data-id="' + id + '"] img').naturalWidth > 0, clip.id);
  await playbackReady(page, '[data-id="' + clip.id + '"]');
  await screenshot(page, mobile ? "mobile-library" : "desktop-library");
  if (!mobile) {
    await page.getByRole("button", { name: "Zoom out" }).click();
    await page.waitForFunction(() => !document.querySelector(".studio-tiles video[src]"));
    await page.getByRole("button", { name: "Zoom in" }).click();
    await playbackReady(page, '[data-id="' + clip.id + '"]');
  }
  if (mobile) {
    const media = await card.locator(".tile-media").boundingBox();
    await page.touchscreen.tap(media.x + media.width / 2, media.y + media.height / 2);
  } else {
    const media = await card.locator(".tile-media").boundingBox();
    await page.mouse.click(media.x + media.width / 2, media.y + media.height / 2);
  }
  const drawer = page.locator("#drawer");
  await drawer.waitFor();
  assert.equal(await drawer.locator("#drawer-title").textContent(), clip.element_title);
  assert.equal(await drawer.locator("#drawer-meta").textContent(), [clip.site, clip.studio, clip.year].filter(Boolean).join(" · "));
  const detailLabels = ["What", ...[["Why", clip.why], [appLabel, appText(clip)], ["Tags", clip.tags?.length], ["Quality", clip.quality]]
    .filter(([, value]) => value).map(([label]) => label)];
  assert.deepEqual(await drawer.locator("dt").allTextContents(), detailLabels);
  assert.equal(await drawer.locator("#drawer-video").getAttribute("src"), "./" + clip.clip);
  assert.equal(await drawer.locator("#drawer-video").getAttribute("poster"), "./" + clip.poster);
  if (clip.page_url) assert.equal(await drawer.getByRole("link", { name: "Live site" }).getAttribute("target"), "_blank");
  if (clip.awwwards_url) assert.equal(await drawer.getByRole("link", { name: "Awwwards" }).getAttribute("rel"), "noopener");
  assert.equal(await page.locator(".tile video[src]").count(), 0);
  await playDrawerVideo(page);
  assert.equal(await drawer.locator("#drawer-position").innerText(), "1 of " + block.length);
  assert.ok(await drawer.getByRole("button", { name: "Previous" }).isDisabled());
  if (block.length > 1) {
    await page.keyboard.press("ArrowRight");
    assert.equal(await drawer.locator("#drawer-video").getAttribute("src"), "./" + block[1].clip);
    assert.equal(await drawer.locator("#drawer-position").innerText(), "2 of " + block.length);
    await drawer.getByRole("button", { name: "Previous" }).click();
    assert.equal(await drawer.locator("#drawer-position").innerText(), "1 of " + block.length);
  }
  await screenshot(page, mobile ? "mobile-library-drawer" : "desktop-library-drawer");
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  await page.waitForFunction(() => !document.getElementById("drawer-video").hasAttribute("src"));
}

async function checkLibraryFilter(page) {
  const filters = page.locator("#library-filter");
  const input = page.locator("#search");
  const query = clips.find((clip) => clip.what)?.what || clips[0]?.element_title || "opening sequence";
  const matches = (item) => matchesSearch(item, query);
  const pickMatches = picks.filter((item) => matches(item)).length;
  const showable = page.locator(".studio-tiles .tile:visible");
  const top = clips.filter((clip) => clip.quality >= 4);
  const assertMatches = async (count) => assert.equal(await page.locator("#match-count").innerText(), count + (count === 1 ? " match" : " matches"));
  if (clips.length) {
    const { site, element_title: title } = clips.find((clip) => clip.site) || clips[0];
    const combined = site ? site + " " + title : title;
    for (const text of site ? [site, title, combined] : [title]) {
      const results = boardItems.filter((item) => matchesSearch(item, text));
      await input.fill(text);
      await assertMatches(results.length);
    }
    await input.press("Enter");
    await tileCentered(page, boardItems.find((item) => matchesSearch(item, combined)).id, false);
  }
  await input.fill(query);
  await assertMatches(pickMatches + clips.filter((item) => matches(item)).length);
  await filters.getByRole("button", { name: "4★+" }).click();
  await assertMatches(pickMatches + top.filter((item) => matches(item)).length);
  assert.equal(await showable.count(), top.length);
  assert.equal(await filters.locator('[aria-pressed="true"]').textContent(), "4★+");
  assert.ok((await page.locator("#summary").innerText()).startsWith(picks.length + " picks · " + top.length + " studio clips"));
  await filters.getByRole("button", { name: "Off" }).click();
  assert.equal(await showable.count(), 0);
  assert.equal(await page.locator(".picks .tile:visible").count(), picks.length);
  await assertMatches(pickMatches);
  await page.reload({ waitUntil: "domcontentloaded" });
  await ready(page, "#" + primarySecId, 0);
  assert.equal(await filters.locator('[aria-pressed="true"]').textContent(), "Off");
  assert.equal(await showable.count(), 0);
  await filters.getByRole("button", { name: "All", exact: true }).click();
  assert.equal(await showable.count(), clips.length);
  await rowsMatch(page);
  console.log("  Library filter counts " + JSON.stringify({ all: clips.length, top: top.length, off: 0 }));
}

async function measureFullPan(page) {
  await page.getByRole("button", { name: "Reset zoom to 100%" }).click();
  await waitCamera(page, { scale: 1 });
  await startPlaybackTrace(page);
  const timing = await page.evaluate(() => new Promise((resolve) => {
    const view = document.getElementById("viewport");
    const world = document.getElementById("world");
    const matrix = new DOMMatrixReadOnly(getComputedStyle(world).transform);
    const origin = world.getBoundingClientRect();
    const { width, height } = view.getBoundingClientRect();
    const stops = [[-matrix.m41, -matrix.m42]];
    const areas = [...world.querySelectorAll('.board-row, [data-section="MORE"]')];
    for (const [index, row] of areas.entries()) {
      const rect = row.getBoundingClientRect();
      const left = rect.left - origin.left - 32;
      const right = Math.max(left, rect.right - origin.left - width + 32);
      const top = rect.top - origin.top - 32;
      const bottom = Math.max(top, rect.bottom - origin.top - height + 32);
      stops.push([index % 2 ? right : left, top], [index % 2 ? left : right, bottom]);
    }

    const deltas = [];
    let start, previous;
    let [x, y] = stops[0];
    const duration = 5000;
    let layoutReads = 0;
    const readRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      layoutReads += 1;
      return readRect.call(this);
    };
    function frame(now) {
      if (start === undefined) start = now;
      if (previous !== undefined) deltas.push(now - previous);
      previous = now;
      const elapsed = now - start;
      const phase = Math.min(1, elapsed / duration) * (stops.length - 1);
      const current = Math.min(stops.length - 2, Math.floor(phase));
      const progress = phase - current;
      const [fromX, fromY] = stops[current];
      const [toX, toY] = stops[current + 1];
      const nextX = fromX + (toX - fromX) * progress;
      const nextY = fromY + (toY - fromY) * progress;
      view.dispatchEvent(new WheelEvent("wheel", { deltaX: nextX - x, deltaY: nextY - y, bubbles: true, cancelable: true }));
      [x, y] = [nextX, nextY];
      if (elapsed < duration) requestAnimationFrame(frame);
      else {
        Element.prototype.getBoundingClientRect = readRect;
        resolve({ deltas, layoutReads, elapsed, areas: areas.length, x, y });
      }
    }
    requestAnimationFrame(frame);
  }));
  await waitCamera(page, { x: -timing.x, y: -timing.y });
  const trace = await page.evaluate(() => window.finishTrace());
  const deltas = timing.deltas.sort((a, b) => a - b);
  const round = (ms) => Math.round(ms * 100) / 100;
  const percentile = (p) => round(deltas[Math.ceil(deltas.length * p) - 1]);
  console.log("  Full pan " + JSON.stringify({
    areas: timing.areas, tiles: picks.length + clips.length, elapsedMs: round(timing.elapsed), frames: deltas.length,
    p50: percentile(.50), p95: percentile(.95), max: round(deltas.at(-1)), layoutReads: timing.layoutReads, ...trace,
  }));
  assert.ok(deltas.length > 30, "Too few animation frames to measure a five-second pan.");
  assert.equal(timing.layoutReads, 0);
  assert.ok(trace.assigned > 0 && trace.assigned <= 10);
  assert.ok(trace.playing > 0 && trace.playing <= 10);
}

async function checkLibraryBoard(mobile) {
  const { page, browser, errors } = mobile ? await newTestPage(390, 844, { isMobile: true, hasTouch: true })
    : await newTestPage(1440, 900);
  try {
    await ready(page);
    const label = mobile ? "390×844" : "1440×900";
    await verify(label + " studio layout, tile order, rail totals and More zone", () => checkLibraryLayout(page, mobile));
    if (clips.length) await verify(label + " studio posters, video threshold and library drawer", () => checkStudioDrawer(page, mobile));
    if (!mobile) {
      await verify(label + " library search, filter, counts and reload persistence", () => checkLibraryFilter(page));
      if (boardItems.length) await verify(label + " full-board playback cap and five-second pan frame times", () => measureFullPan(page));
    }
    await verify(label + " library coverage with zero console and page errors under CSP", () => assert.deepEqual(errors, []));
  } finally {
    await browser.close();
  }
}

async function checkDesktop() {
  const { page, browser, errors } = await newTestPage(1440, 900);
  try {
    await ready(page);
    await verify("1440×900 tile counts, group layout, posters and playback", async () => {
      await rowsMatch(page);
      if (boardItems.length) {
        const item = boardItems[0];
        if (!data.mock) await positionTile(page, item.id, false);
        await page.waitForFunction((id) => document.querySelector('[data-id="' + id + '"] img').naturalWidth > 0, item.id);
        await playbackReady(page, '[data-id="' + item.id + '"]');
      }
      await screenshot(page, "desktop-home");
    });
    await verify("1440×900 Fit, zoom buttons and keyboard", async () => {
      await page.getByRole("button", { name: "Fit all" }).click();
      await page.waitForFunction(() => {
        const world = document.getElementById("world").getBoundingClientRect();
        const area = document.getElementById("viewport").getBoundingClientRect();
        return world.left >= area.left + 31 && world.top >= area.top + 31
          && world.right <= area.right - 31 && world.bottom <= area.bottom - 31;
      });
      // Wait for the Fit all flight easing to settle before reading fit.scale.
      await page.evaluate(() => new Promise((resolve) => {
        let last = "";
        let stable = 0;
        const step = () => {
          const t = getComputedStyle(document.getElementById("world")).transform;
          stable = t === last ? stable + 1 : 0;
          last = t;
          if (stable >= 3) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }));
      const fit = await camera(page);
      assert.equal(await page.locator(".tile video[src]").count(), 0);
      await screenshot(page, "desktop-fit");
      await page.getByRole("button", { name: "Zoom in" }).click();
      await waitCamera(page, { scale: fit.scale * 1.25 });
      await page.getByRole("button", { name: "Zoom out" }).click();
      await waitCamera(page, { scale: fit.scale });
      await page.getByRole("button", { name: "Reset zoom to 100%" }).click();
      await waitCamera(page, { scale: 1 });
      await page.keyboard.press("Minus");
      await waitCamera(page, { scale: .8 });
      await page.keyboard.press("Equal");
      await waitCamera(page, { scale: 1 });
      const beforePan = await camera(page);
      await page.keyboard.press("ArrowLeft");
      await waitCamera(page, { x: beforePan.x + 84 });
      await page.keyboard.press("0");
      await waitCamera(page, { scale: fit.scale });
    });
    await verify("1440×900 wheel and drag pan, pointer-centered zoom, pinch and limits", async () => {
      await page.getByRole("button", { name: "Reset zoom to 100%" }).click();
      await waitCamera(page, { scale: 1 });
      const view = await page.locator("#viewport").boundingBox();
      const point = { x: view.x + 315, y: view.y + 210 };
      const start = await camera(page);
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await page.mouse.move(point.x + 120, point.y + 70, { steps: 5 });
      await page.mouse.up();
      await waitCamera(page, { x: start.x + 120, y: start.y + 70 });
      assert.equal(await page.locator("#drawer").isHidden(), true);
      const afterDrag = await camera(page);
      await page.mouse.wheel(105, 159);
      await waitCamera(page, { x: afterDrag.x - 105, y: afterDrag.y - 159 });

      const wheelZoom = async (deltaY, modifier) => {
        await page.locator("#viewport").dispatchEvent("wheel", {
          clientX: point.x, clientY: point.y, deltaY, [modifier]: true, bubbles: true, cancelable: true,
        });
      };
      const beforeZoom = await camera(page);
      const scale = Math.exp(.25);
      await wheelZoom(-100, "ctrlKey");
      await waitCamera(page, {
        scale, x: 315 - (315 - beforeZoom.x) * scale, y: 210 - (210 - beforeZoom.y) * scale,
      });
      await wheelZoom(-4000, "metaKey");
      await waitCamera(page, { scale: 2 });
      await wheelZoom(4000, "ctrlKey");
      await waitCamera(page, { scale: .05 });

      await page.getByRole("button", { name: "Reset zoom to 100%" }).click();
      await waitCamera(page, { scale: 1 });
      const beforePinch = await camera(page);
      await page.locator("#viewport").evaluate((area, { x, y }) => {
        for (const [name, scale] of [["gesturestart", 1], ["gesturechange", 1.25], ["gestureend", 1.25]]) {
          const event = new Event(name, { cancelable: true });
          Object.assign(event, { scale, clientX: x, clientY: y });
          area.dispatchEvent(event);
        }
      }, point);
      await waitCamera(page, {
        scale: 1.25, x: 315 - (315 - beforePinch.x) * 1.25, y: 210 - (210 - beforePinch.y) * 1.25,
      });
    });
    await verify("1440×900 #H06 hash fly and collapsible grouped index", async () => {
      await page.evaluate((id) => { location.hash = id; }, primarySecId);
      await atRow(page, primarySecId);
      await screenshot(page, "desktop-section");
      await page.locator("#index-toggle").click();
      assert.equal(await page.locator("#index").isHidden(), true);
      await page.locator("#index-toggle").click();
      await page.locator(`.index-link[href="#${secondarySecId}"]`).click();
      await atRow(page, secondarySecId);
      assert.equal(new URL(page.url()).hash, "#" + secondarySecId);
      await page.locator(`.index-link[href="#${primarySecId}"]`).click();
      await atRow(page, primarySecId);
    });
    await verify("1440×900 search and next-match camera flights", () => checkSearch(page, false));
    if (pickRow) await verify("1440×900 drawer, video, metadata, row navigation and Escape", () => checkDrawer(page, false));
    if (boardItems.length) await verify("1440×900 nearest-ten playback and source removal during pan", async () => {
      if (data.mock) {
        await page.locator('.index-link[href="#H07"]').click();
        await atRow(page, "H07");
        await page.getByRole("button", { name: "Zoom out" }).click();
        await page.getByRole("button", { name: "Zoom out" }).click();
        await waitCamera(page, { scale: .5376 });
        await page.waitForFunction(() => document.querySelectorAll(".tile video[src]").length === 10);
      } else {
        const blocks = [...data.sections.map((section) => section.library), data.more];
        const denseBlock = blocks.reduce((longest, block) => block.length > longest.length ? block : longest, []);
        const sample = denseBlock[11] || denseBlock[0] || pickRow.picks[0];
        await page.getByRole("button", { name: "Reset zoom to 100%" }).click();
        await page.getByRole("button", { name: "Zoom out" }).click();
        await waitCamera(page, { scale: .8 });
        await positionTile(page, sample.id, false);
      }
      await playbackReady(page);
      const eligible = await assertNearest(page);
      if (data.mock) assert.ok(eligible > 10, "Stress check needs more than ten eligible tiles.");
      await startPlaybackTrace(page);
      const view = await page.locator("#viewport").boundingBox();
      await page.mouse.move(view.x + 320, view.y + 300);
      for (const [x, y] of [[200, 190], [240, 200], [-170, -120], [3200, -150], [-3200, 120], [-160, -300]]) {
        const previous = await camera(page);
        await page.mouse.wheel(x, y);
        await waitCamera(page, { x: previous.x - x, y: previous.y - y });
      }
      const prior = await camera(page);
      await page.mouse.wheel(-15000, 0);
      await waitCamera(page, { x: prior.x + 15000 });
      await page.waitForFunction(() => !document.querySelector(".tile video[src]"));
      const trace = await page.evaluate(() => window.finishTrace());
      assert.ok(trace.assigned >= Math.min(eligible, 10) && trace.assigned <= 10);
      assert.ok(trace.playing > 0 && trace.playing <= 10);
      console.log("  Eligible at stress point " + eligible + ". Trace " + JSON.stringify(trace));
    });
    await verify("1440×900 viewer theme overrides and system theme", async () => {
      await page.locator(`.index-link[href="#${primarySecId}"]`).click();
      await atRow(page, primarySecId);
      const read = () => page.locator("#viewport").evaluate((view) => getComputedStyle(view).backgroundColor);
      const theme = (mode) => page.evaluate((value) => { document.documentElement.dataset.theme = value; }, mode);
      assert.equal(await read(), "rgb(245, 246, 247)");
      await page.emulateMedia({ colorScheme: "dark" });
      assert.equal(await read(), "rgb(22, 24, 27)");
      await theme("light");
      assert.equal(await read(), "rgb(245, 246, 247)");
      await page.emulateMedia({ colorScheme: "light" });
      await theme("dark");
      assert.equal(await read(), "rgb(22, 24, 27)");
      await screenshot(page, "desktop-dark");
    });
    await verify("1440×900 zero console and page errors under CSP", async () => assert.deepEqual(errors, []));
  } finally {
    await browser.close();
  }
}

async function checkMobile() {
  const { page, browser, errors } = await newTestPage(390, 844, { isMobile: true, hasTouch: true });
  try {
    await ready(page, "#" + primarySecId);
    const h06 = data.sections.find((section) => section.id === primarySecId);
    const scrollRow = pickRow?.picks.length > 1 ? pickRow : data.sections.find((section) => section.library.length > 1);
    const scrollItems = scrollRow?.picks.length > 1 ? scrollRow.picks : scrollRow?.library;
    const stripClass = scrollItems === scrollRow?.picks ? ".picks" : ".studio-tiles";
    const strip = scrollRow && page.locator('[data-section="' + scrollRow.id + '"] ' + stripClass);
    await verify("390×844 full tile count, list width, #H06 on load, posters and playback", async () => {
      await rowsMatch(page);
      await atRow(page, primarySecId, true);
      assert.equal(await page.locator("#world").evaluate((world) => getComputedStyle(world).transform), "none");
      assert.equal(await page.locator(".camera-controls").isHidden(), true);
      assert.equal(await page.locator("#viewport").evaluate((view) => view.clientWidth), 390);
      assert.equal(await page.locator("body").evaluate((body) => body.scrollWidth), 390);
      if (boardItems.length) {
        const sample = h06.picks[0] || h06.library[0] || boardItems[0];
        if (sample !== h06.picks[0]) await positionTile(page, sample.id, true);
        await page.waitForFunction((id) => document.querySelector('[data-id="' + id + '"] img').naturalWidth > 0, sample.id);
        await playbackReady(page, '[data-id="' + sample.id + '"]');
      }
      await screenshot(page, "mobile-section");
    });
    await verify("390×844 native vertical scroll, horizontal snap and index hash routing", async () => {
      assert.equal(await page.locator("#index").isHidden(), true);
      await page.locator("#index-toggle").tap();
      await page.locator(`.index-link[href="#${secondarySecId}"]`).tap();
      await atRow(page, secondarySecId, true);
      assert.equal(await page.locator("#index").isHidden(), true);
      await page.evaluate((id) => { location.hash = id; }, primarySecId);
      await atRow(page, primarySecId, true);
      if (strip) {
        await positionTile(page, scrollItems[0].id, true);
        assert.equal(await strip.evaluate((node) => getComputedStyle(node).scrollSnapType), "x mandatory");
        assert.ok(await strip.evaluate((node) => node.scrollWidth > node.clientWidth));
        await strip.evaluate((node) => {
          const [first, second] = node.children;
          node.scrollTo({ left: second.offsetLeft - first.offsetLeft - 5, behavior: "instant" });
        });
        await tileCentered(page, scrollItems[1].id, true);
      }
      const top = await page.locator("#viewport").evaluate((view) => view.scrollTop);
      await page.locator("#viewport").evaluate((view) => view.scrollBy(0, 120));
      await page.waitForFunction((top) => document.getElementById("viewport").scrollTop >= top + 119, top);
    });
    await verify("390×844 search and next-match list navigation", () => checkSearch(page, true));
    if (pickRow) await verify("390×844 full-screen drawer, metadata, video and navigation", () => checkDrawer(page, true));
    if (boardItems.length) await verify("390×844 playback cap and source removal during list scroll", async () => {
      const start = scrollItems?.[0] || boardItems[0];
      await positionTile(page, start.id, true);
      await playbackReady(page);
      const startRow = await tile(page, start.id).evaluate((card) => card.closest("[data-section]").dataset.section);
      await startPlaybackTrace(page);
      await page.locator("#viewport").evaluate((view) => view.scrollBy(0, 310));
      if (strip) await strip.evaluate((node) => node.scrollTo({ left: node.scrollWidth, behavior: "instant" }));
      const destination = /^(P|MORE)/.test(startRow) ? sections[0].id : sections.at(-1).id;
      await page.evaluate((id) => { location.hash = id; }, destination);
      await page.waitForFunction(({ destination, startRow }) => {
        const row = document.querySelector('[data-section="' + destination + '"] .row-heading').getBoundingClientRect();
        const view = document.getElementById("viewport").getBoundingClientRect();
        return row.top >= view.top && row.bottom < view.bottom && !document.querySelector('[data-section="' + startRow + '"] video[src]');
      }, { destination, startRow });
      assert.equal(await page.locator(".index-link[aria-current]").getAttribute("href"), "#" + destination);
      const trace = await page.evaluate(() => window.finishTrace());
      assert.ok(trace.assigned > 0 && trace.assigned <= 10);
      assert.ok(trace.playing > 0 && trace.playing <= 10);
      console.log("  Trace " + JSON.stringify(trace));
    });
    await verify("390×844 zero console and page errors under CSP", async () => assert.deepEqual(errors, []));
  } finally {
    await browser.close();
  }
}

async function checkReducedMotionAndData() {
  const { page, browser, errors } = await newTestPage(1440, 900, { reducedMotion: "reduce" });
  try {
    await ready(page, "#" + primarySecId);
    if (boardItems.length) await verify("Reduced motion direct hash and hover/focus-only previews", async () => {
      await atRow(page, primarySecId);
      assert.equal(await page.locator(".tile video[src]").count(), 0);
      const sample = pickRow?.picks[0] || clips[0];
      await positionTile(page, sample.id, false);
      const first = tile(page, sample.id);
      await first.getByRole("button").hover();
      await playbackReady(page);
      assert.equal(await page.locator(".tile video[src]").count(), 1);
      await page.mouse.move(5, 5);
      await page.waitForFunction(() => !document.querySelector(".tile video[src]"));
      await first.getByRole("button").focus();
      await playbackReady(page);
      assert.equal(await first.locator("video[src]").count(), 1);
      await page.locator("#search").focus();
      await page.waitForFunction(() => !document.querySelector(".tile video[src]"));
    });
    await verify("Untrusted strings, optional fields and relative media under CSP", async () => {
      const marker = '<img src=x onerror="window.injected = true">';
      const section = pickRow?.id || sections[0].id;
      const id = "QA-escaped";
      await page.route(url + "data.json", async (route) => {
        const changed = structuredClone(data);
        const row = changed.sections.find((item) => item.id === section);
        if (!row.picks.length) changed.counts.picks += 1;
        row.picks[0] = {
          id, site: marker, what: marker, page_url: "javascript:window.injected = true", awwwards_url: "data:text/html,no",
          clip: "https://example.invalid/clip.mp4", poster: "https://example.invalid/poster.webp",
        };
        await route.fulfill({ json: changed });
      });
      await page.evaluate((section) => { location.hash = section; }, section);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator('#viewport[aria-busy="false"]').waitFor();
      await atRow(page, section);
      const sparse = tile(page, id);
      assert.equal(await sparse.getByRole("button").textContent(), marker);
      assert.equal(await sparse.locator("img").count(), 1);
      assert.equal(await sparse.locator("img").getAttribute("src"), null);
      assert.equal(await sparse.getByRole("link").count(), 0);
      await sparse.getByRole("button").focus();
      await sparse.getByRole("button").press("Enter");
      assert.equal(await page.locator("#drawer-title").textContent(), marker);
      assert.deepEqual(await page.locator("#drawer dt").allTextContents(), ["What"]);
      assert.equal(await page.locator("#drawer-video").getAttribute("src"), null);
      assert.equal(await page.locator("#drawer-video").getAttribute("poster"), null);
      assert.equal(await page.evaluate(() => window.injected), undefined);
      assert.deepEqual(errors, []);
    });
  } finally {
    await browser.close();
  }
}

console.log(fixture + " build " + JSON.stringify(data.counts)
  + (process.env.BOARD_QA_LIVE_FONT === "1" ? " · live font" : " · system font fallback"));
await verify("Publish paths, byte and file limits, paired media", checkPublishBatches);
const groups = [
  ["desktop", "Desktop setup", checkDesktop],
  ["phone", "Phone setup", checkMobile],
  ["reduced", "Reduced-motion and untrusted-data setup", checkReducedMotionAndData],
  ["library-desktop", "Desktop studio library setup", () => checkLibraryBoard(false)],
  ["library-phone", "Phone studio library setup", () => checkLibraryBoard(true)],
];
const selectedGroups = process.argv.slice(2);
assert.ok(selectedGroups.every((key) => groups.some(([name]) => name === key)), "Unknown QA group");
for (const [name, label, check] of groups) {
  if (!selectedGroups.length || selectedGroups.includes(name)) await verify(label, check);
}
if (failures) process.exitCode = 1;
