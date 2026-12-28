/**
 * Trains a whole workout with the connection failing in every way a gym's does,
 * and fails if a single set is lost, doubled or changed.
 *
 * The app runs as a production build behind a small proxy this script owns, and
 * it is the *proxy* that misbehaves. Playwright's own offline switch would be
 * too kind: it flips `navigator.onLine`, and the cases that hurt are the ones
 * where the phone still says it is online.
 *
 *   down    the connection is refused
 *   hang    the request is accepted and never answered (one bar of signal)
 *   drop    the server does the work and the reply is lost
 *   portal  the gym wifi's login page answers 200 to everything
 *
 * After each spell the database is compared with the screen, set by set.
 *
 * Needs `pnpm build` first, and DATABASE_URL + BETTER_AUTH_SECRET from
 * `.env.local`. It makes one throwaway user and deletes them at the end.
 *   node --env-file=.env.local scripts/offline-sim.mjs
 *   SHOTS=/some/dir node --env-file=.env.local scripts/offline-sim.mjs
 */
import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import pg from "pg";
import { chromium } from "playwright";

const APP_PORT = 3111;
const PORT = 3110;
const BASE = `http://localhost:${PORT}`;
const { DATABASE_URL, BETTER_AUTH_SECRET, SHOTS } = process.env;
if (!DATABASE_URL || !BETTER_AUTH_SECRET) {
  console.error("Run with: node --env-file=.env.local scripts/offline-sim.mjs");
  process.exit(1);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${ok || !detail ? "" : `\n         ${detail}`}`);
};
const same = (name, got, want) =>
  check(name, JSON.stringify(got) === JSON.stringify(want), `got  ${JSON.stringify(got)}\n         want ${JSON.stringify(want)}`);

/* -------------------------------------------------------------------------- */
/* The connection                                                              */
/* -------------------------------------------------------------------------- */

let mode = "up";
let syncs = 0;
const hung = new Set();
const proxy = http.createServer((req, res) => {
  if (req.url === "/api/workout/sync") syncs++;
  if (mode === "down") return req.socket.destroy();
  if (mode === "hang") {
    hung.add(req.socket);
    return;
  }
  if (mode === "portal") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end("<html><body>Welcome to GymWiFi. Please log in.</body></html>");
  }
  const lose = mode === "drop";
  const up = http.request(
    { port: APP_PORT, path: req.url, method: req.method, headers: req.headers },
    (r) => {
      if (lose) {
        r.resume();
        r.on("end", () => req.socket.destroy());
        return;
      }
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    },
  );
  up.on("error", () => req.socket.destroy());
  req.pipe(up);
});
const connection = (next) => {
  mode = next;
  // A radio that comes back doesn't resume what was hanging on it.
  for (const s of hung) s.destroy();
  hung.clear();
};

/* -------------------------------------------------------------------------- */
/* The lifter                                                                  */
/* -------------------------------------------------------------------------- */

const db = new pg.Client({ connectionString: DATABASE_URL });
const q = async (text, values) => (await db.query(text, values)).rows;
const userId = `offline-sim-${randomUUID()}`;

async function lifter() {
  await q(`INSERT INTO "user" (id, name, email, username, onboarded_at) VALUES ($1, 'Offline Sim', $2, $3, now())`, [
    userId,
    `${userId}@example.test`,
    `sim${randomBytes(5).toString("hex")}`,
  ]);
  const token = randomBytes(24).toString("hex");
  await q(
    `INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, now() + interval '1 day', now(), now())`,
    [randomUUID(), token, userId],
  );
  const signature = createHmac("sha256", BETTER_AUTH_SECRET).update(token).digest("base64");
  return encodeURIComponent(`${token}.${signature}`);
}

async function workout(names) {
  const [{ id }] = await q(
    `INSERT INTO workout (user_id, name, started_at) VALUES ($1, 'Offline day', now() - interval '20 minutes') RETURNING id`,
    [userId],
  );
  for (const [i, name] of names.entries()) {
    const [ex] = await q(`SELECT id FROM exercise WHERE owner_id IS NULL AND name = $1`, [name]);
    if (!ex) throw new Error(`No built-in called ${name}. Run pnpm db:seed.`);
    const [we] = await q(
      `INSERT INTO workout_exercise (workout_id, exercise_id, position) VALUES ($1, $2, $3) RETURNING id`,
      [id, ex.id, i],
    );
    for (let p = 0; p < 3; p++)
      await q(`INSERT INTO workout_set (workout_exercise_id, position) VALUES ($1, $2)`, [we.id, p]);
  }
  return id;
}

const saved = async (id) =>
  (
    await q(
      `SELECT e.name, s.weight_kg::float8 AS kg, s.reps, s.completed_at IS NOT NULL AS done
         FROM workout_set s
         JOIN workout_exercise we ON we.id = s.workout_exercise_id
         JOIN exercise e ON e.id = we.exercise_id
        WHERE we.workout_id = $1 ORDER BY we.position, s.position`,
      [id],
    )
  ).map((r) => `${r.name} ${r.kg ?? "-"}x${r.reps ?? "-"}${r.done ? " done" : ""}`);

const shown = (page) =>
  page.$$eval("[data-block-id]", (blocks) =>
    blocks.flatMap((b) => {
      const name = b.querySelector("[data-block-title] a").textContent;
      return [...b.querySelectorAll("[data-set-id]")].map((s) => {
        const [kg, reps] = [...s.querySelectorAll("input")].map((i) => i.value || "-");
        const done = s.querySelector('[aria-label="Mark set incomplete"]') != null;
        return `${name} ${kg}x${reps}${done ? " done" : ""}`;
      });
    }),
  );

const pending = (page, id) =>
  page.evaluate((k) => {
    const r = JSON.parse(localStorage.getItem(k) ?? "null");
    return r ? r.pending.length : null;
  }, `pump.live.${id}`);

async function until(what, fn, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn().catch(() => false)) return true;
    if (Date.now() > end) {
      check(what, false, "timed out");
      return false;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}
const synced = (page, id) =>
  until("everything syncs", async () => (await pending(page, id)) === 0, 30_000);

const agree = async (name, page, id) => same(`${name}: database matches the screen`, await saved(id), await shown(page));

/* -------------------------------------------------------------------------- */

const server = spawn("node_modules/.bin/next", ["start", "-p", String(APP_PORT)], {
  stdio: ["ignore", "ignore", "inherit"],
});
let browser;
try {
  await db.connect();
  await new Promise((r) => proxy.listen(PORT, r));
  await until("the server starts", async () => (await fetch(`${BASE}/sign-in`)).ok, 30_000);

  const cookie = await lifter();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium" });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
  });
  await context.addCookies([
    { name: "better-auth.session_token", value: cookie, domain: "localhost", path: "/", httpOnly: true },
  ]);
  // Neither nudge is what is being tested.
  await context.addInitScript(() => {
    localStorage.setItem("pump.install-nudge", "never");
    localStorage.setItem("pump.notify-nudge", String(Date.now()));
  });
  const errors = [];
  const open = async () => {
    const p = await context.newPage();
    p.on("pageerror", (e) => errors.push(e.message));
    return p;
  };
  let page = await open();
  const shot = (name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);
  const cell = (row, col) => page.locator("[data-set-id]").nth(row).locator("input").nth(col);
  const fill = async (row, kg, reps) => {
    await cell(row, 0).fill(String(kg));
    await cell(row, 1).fill(String(reps));
    await cell(row, 1).blur();
  };
  const tick = (row) =>
    page.locator("[data-set-id]").nth(row).locator('[aria-label="Complete set"]').click();

  const id = await workout(["Bench Press (Barbell)", "Lat Pulldown (Cable)"]);
  const url = `${BASE}/workout/${id}`;

  console.log("\nWith signal");
  await page.goto(url);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await fill(0, 100, 5);
  await tick(0);
  await synced(page, id);
  await agree("one set", page, id);
  await until("the page is kept for later", () =>
    page.evaluate(
      async (path) =>
        (await (await caches.open("pump-workout-page-v1")).match(path)) != null &&
        localStorage.getItem("pump.library") != null,
      `/workout/${id}`,
    ),
  );

  // Not about signal, but it cost a set its reps: with frames arriving late, a
  // cell that had been left took focus back from the field being typed into.
  const typedInto = await page.evaluate(async () => {
    const [a, b] = document.querySelectorAll("[data-set-id] input");
    a.focus();
    b.focus();
    await new Promise((r) => setTimeout(r, 200));
    return document.activeElement === b;
  });
  check("a cell doesn't take focus back", typedInto);
  await page.evaluate(() => document.activeElement.blur());

  console.log("\nConnection refused");
  connection("down");
  await fill(1, 102.5, 4);
  await tick(1);
  // Ticked from inside the cell, with the number never blurred.
  await cell(2, 1).fill("3");
  await tick(2);
  same("the set stays ticked", (await shown(page))[1], "Bench Press (Barbell) 102.5x4 done");
  check("a number still being typed counts", (await shown(page))[2].endsWith("x3 done"), (await shown(page))[2]);
  await page.locator('button:has-text("Add set")').first().click();
  await page.locator('button[aria-label*="not synced yet"]').waitFor({ timeout: 8000 });
  await shot("offline-log");
  await page.locator('button[aria-label*="not synced yet"]').click();
  await page.getByText("saved on this phone").first().waitFor();
  await page.waitForTimeout(400);
  await shot("offline-sheet");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);

  await page.locator('button[aria-label="Back"]').click();
  await page.waitForTimeout(300);
  check("Back doesn't leave for a page that can't load", page.url() === url, page.url());

  await page.getByRole("button", { name: "Add exercise" }).click();
  await page.getByPlaceholder("Search exercises").fill("squat barbell");
  await page.getByRole("button", { name: /^Squat \(Barbell\)/ }).first().click({ timeout: 8000 });
  await page.getByPlaceholder("Search exercises").fill("plank");
  await page.getByText("Plank", { exact: false }).first().waitFor();
  await page.waitForTimeout(400);
  await shot("offline-picker");
  await page.getByRole("button", { name: "Add 1 exercise" }).click();
  await page.waitForTimeout(500);
  const before = await shown(page);
  check("an exercise is added", before.some((s) => /Squat/.test(s)), before.join(" | "));

  await page.locator('[aria-label="Exercise options"]').nth(1).click();
  await page.getByRole("button", { name: "Replace exercise" }).click();
  await page.getByText("Similar exercises").waitFor({ timeout: 8000 });
  await page.getByPlaceholder("Search exercises").fill("single-arm cable row");
  await page.locator("button", { hasText: "Single-Arm Cable Row" }).first().click();
  await page.getByRole("button", { name: "Replace exercise" }).last().click();
  await page.waitForTimeout(500);
  await page.locator('[aria-label="Exercise options"]').nth(1).click();
  await page.getByRole("button", { name: "Move up" }).click();
  await page.waitForTimeout(400);

  const offline = await shown(page);
  check("a replacement moves up", /Row/.test(offline[0]), offline.join(" | "));

  console.log("\nForce-quit and reopened, still refused");
  await page.close();
  page = await open();
  await page.goto(url);
  await page.locator("[data-set-id]").first().waitFor();
  await page.waitForTimeout(300);
  same("everything is still there", await shown(page), offline);
  const elsewhere = await open();
  await elsewhere.goto(`${BASE}/feed`);
  check(
    "another page says why, and leads back",
    (await elsewhere.locator("#back").getAttribute("href")) === `/workout/${id}`,
  );
  if (SHOTS) await elsewhere.screenshot({ path: `${SHOTS}/offline-page.png` });
  await elsewhere.close();

  connection("up");
  await synced(page, id);
  same("the screen didn't change as it synced", await shown(page), offline);
  await agree("after reconnecting", page, id);

  for (const [bad, title] of [
    ["drop", "Saved, but the reply is lost"],
    ["hang", "One bar: requests never answered"],
    ["portal", "Gym wifi login page"],
  ]) {
    console.log(`\n${title}`);
    connection(bad);
    const n = (await shown(page)).length;
    await page.locator('button:has-text("Add set")').first().click();
    await fill(3, 60, bad.length);
    await page.waitForTimeout(bad === "hang" ? 1500 : 800);
    check("nothing is thrown away", (await pending(page, id)) > 0);
    connection("up");
    await synced(page, id);
    check("one set is one set", (await saved(id)).length === n + 1, `${(await saved(id)).length} rows`);
    await agree("after reconnecting", page, id);
  }

  console.log("\nFinished with no signal");
  connection("down");
  const at = Date.now();
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await page.getByRole("button", { name: /Finish and save|Complete all/ }).click();
  await page.getByText("Workout complete").waitFor({ timeout: 10_000 });
  await page.getByText("Saved on this phone").waitFor();
  await page.waitForTimeout(2400);
  await shot("offline-finished");
  await page.close();
  page = await open();
  await page.goto(url);
  await page.getByText("Workout complete").waitFor({ timeout: 10_000 });
  check("reopening shows the summary, not a live workout", (await page.locator("[data-set-id]").count()) === 0);
  const [live] = await q(`SELECT ended_at FROM workout WHERE id = $1`, [id]);
  check("the server hasn't heard", live.ended_at == null);
  await page.waitForTimeout(3000);
  connection("up");
  await page.getByRole("button", { name: "Done" }).waitFor({ timeout: 40_000 });
  await shot("synced-finished");
  const [w] = await q(
    `SELECT extract(epoch FROM ended_at AT TIME ZONE 'UTC') * 1000 AS at, total_sets, total_volume_kg::float8 AS volume,
            (SELECT count(*)::int FROM post p WHERE p.workout_id = workout.id) AS posts
       FROM workout WHERE id = $1`,
    [id],
  );
  check("it ended when Finish was tapped", Math.abs(w.at - at) < 5000, `${Math.round((w.at - at) / 1000)} s apart`);
  same("sets, volume and one feed post", [w.total_sets, w.volume, w.posts], [3, 500 + 410 + 300, 1]);
  await page.getByText(/new record/).waitFor({ timeout: 5000 }).catch(() => {});
  check("records arrive with the sync", (await page.getByText(/new record/).count()) > 0);
  await page.getByRole("button", { name: "Done" }).click();
  await page.waitForURL(`**/history/${id}`);
  await page.waitForTimeout(800);
  same(
    "nothing is left on the phone",
    await page.evaluate(async () => [
      Object.keys(localStorage).filter((k) => k.startsWith("pump.live.")).length,
      (await caches.keys()).filter((k) => k.startsWith("pump-workout-page")).length,
    ]),
    [0, 0],
  );

  console.log("\nDiscarded with no signal");
  const second = await workout(["Bench Press (Barbell)"]);
  await page.goto(`${BASE}/workout/${second}`);
  await fill(0, 80, 5);
  await synced(page, second);
  connection("down");
  await tick(0);
  await page.getByRole("button", { name: "Discard workout" }).first().click();
  await page.getByRole("button", { name: "Discard workout" }).last().click();
  await page.getByText("Workout discarded").waitFor({ timeout: 10_000 });
  await shot("offline-discarded");
  connection("up");
  await page.getByRole("button", { name: "Try now" }).click({ timeout: 10_000 }).catch(() => {});
  await page.waitForURL("**/feed", { timeout: 30_000 });
  check("the workout is gone", (await q(`SELECT 1 FROM workout WHERE id = $1`, [second])).length === 0);

  console.log("\nQuiet when there is nothing to do");
  const third = await workout(["Bench Press (Barbell)"]);
  await page.goto(`${BASE}/workout/${third}`);
  await synced(page, third);
  await page.waitForTimeout(500);
  const from = syncs;
  await page.waitForTimeout(5000);
  check("no polling", syncs === from, `${syncs - from} requests in 5 s`);
  same("no page errors", errors, []);
} catch (e) {
  failures++;
  console.error(e);
} finally {
  await browser?.close();
  await q(`DELETE FROM "user" WHERE id = $1`, [userId]).catch(() => {});
  await db.end();
  proxy.closeAllConnections();
  proxy.close();
  server.kill();
}
console.log(failures ? `\n${failures} failed` : "\nAll good");
process.exit(failures ? 1 : 0);
