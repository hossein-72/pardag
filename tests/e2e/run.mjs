/**
 * آزمون سرتاسری پردگ روی یک صفحه شبیه‌سازی‌شده بله.
 *
 * دو پروفایل مرورگر جدا (آلیس و باب) افزونه را بارگذاری می‌کنند. پیام‌هایی که هر طرف ارسال می‌کند
 * توسط همین اسکریپت به صفحه هر دو طرف تحویل داده می‌شود (نقش سرور بله).
 *
 * اجرا: npm run test:e2e   (نیازمند Playwright و Chromium)
 * متغیرها: PLAYWRIGHT_MODULE (مسیر ماژول playwright)، CHROMIUM_PATH، HEADED=1
 */
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const mockHtml = readFileSync(path.join(here, "mock-bale.html"), "utf8");

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [process.env.PLAYWRIGHT_MODULE, "playwright", "/opt/node-tools/node_modules/playwright"].filter(Boolean);
  for (const c of candidates) {
    try {
      return require(c);
    } catch {}
  }
  console.error("Playwright پیدا نشد. با npm i -D playwright نصب کنید یا PLAYWRIGHT_MODULE را تنظیم کنید.");
  process.exit(2);
}

const { chromium } = loadPlaywright();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 20000, interval = 200, label = "condition" } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(interval);
  }
  throw new Error(`timeout waiting for ${label} (last: ${last})`);
}

async function launchUser(name, peerUid, peerName) {
  const dir = mkdtempSync(path.join(tmpdir(), `pardag-e2e-${name}-`));
  const options = {
    headless: !process.env.HEADED,
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, "--no-sandbox"]
  };
  if (process.env.CHROMIUM_PATH) options.executablePath = process.env.CHROMIUM_PATH;
  else options.channel = "chromium";
  const ctx = await chromium.launchPersistentContext(dir, options);

  await ctx.route("https://web.bale.ai/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: mockHtml.replace("__PEER__", peerName) })
  );

  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker");
  const extensionId = new URL(sw.url()).host;

  // ویزارد خوش‌آمد و یادآوری‌ها در این آزمون لازم نیستند
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.warn(`[${name} pageerror]`, e.message));
  await page.goto(`https://web.bale.ai/chat?uid=${peerUid}`);
  return { name, ctx, page, dir, extensionId, peerUid };
}

/** تحویل پیام‌های ارسال‌شده از صفحه «from» به هر دو طرف. */
async function deliver(from, to) {
  const out = await from.page.evaluate(() => window.__outbox.splice(0));
  for (const text of out) {
    await from.page.evaluate((t) => window.__addMessage(t, true), text);
    await to.page.evaluate((t) => window.__addMessage(t, false), text);
  }
  return out;
}

async function pump(a, b, rounds = 1) {
  const all = [];
  for (let i = 0; i < rounds; i++) {
    all.push(...(await deliver(a, b)), ...(await deliver(b, a)));
  }
  return all;
}

const composeFrame = (u) => u.page.frameLocator("#pardag-compose-host iframe");

async function readerTexts(u) {
  const texts = [];
  for (const frame of u.page.frames()) {
    if (!frame.url().includes("/src/frames/reader.html")) continue;
    try {
      texts.push((await frame.locator("#root").innerText()).trim());
    } catch {}
  }
  return texts;
}

const results = [];
async function step(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`✔ ${name} (${Date.now() - started}ms)`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`✘ ${name}\n  ${err.stack || err}`);
    throw err;
  }
}

const alice = await launchUser("alice", "200", "Bob");
const bob = await launchUser("bob", "100", "Alice");

try {
  await step("extension loads on the mock Bale page", async () => {
    await waitFor(() => alice.page.locator("#bale-enc-floating-lock-btn").count(), { label: "alice badge" });
    await waitFor(() => bob.page.locator("#bale-enc-floating-lock-btn").count(), { label: "bob badge" });
    if (process.env.E2E_SCREENSHOTS) {
      await alice.page.screenshot({
        path: path.join(process.env.E2E_SCREENSHOTS, "bale-bar.png"),
        clip: { x: 0, y: 620, width: 1280, height: 100 }
      });
    }
  });

  await step("key exchange: request, approve, active on both sides", async () => {
    await alice.page.locator("#bale-enc-floating-lock-btn").click();
    const syn = await waitFor(async () => (await deliver(alice, bob)).find((t) => t.includes("PARDAG-KEY")), {
      label: "SYN sent"
    });
    assert.ok(syn);

    await waitFor(() => bob.page.locator(".bale-enc-modal-btn.accept").count(), { label: "approval modal" });
    // کد امنیتی باید در پنجره تأیید نمایش داده شود
    await waitFor(async () => {
      const t = await bob.page.locator(".bale-enc-safety-val").innerText();
      return /^[0-9A-F]{4}( [0-9A-F]{4}){7}$/.test(t.trim());
    }, { label: "safety number in modal" });
    await bob.page.locator(".bale-enc-modal-btn.accept").click();

    await waitFor(async () => (await deliver(bob, alice)).some((t) => t.includes("PARDAG-KEY")), { label: "ACK sent" });
    await waitFor(async () => {
      await pump(alice, bob);
      return (await alice.page.locator("#bale-enc-floating-lock-btn").innerText()).includes("رمزنگاری فعال");
    }, { label: "alice active" });
    await waitFor(async () => {
      await pump(alice, bob);
      return (await bob.page.locator("#bale-enc-floating-lock-btn").innerText()).includes("رمزنگاری فعال");
    }, { label: "bob active" });
  });

  const secret = "سلام باب، این متن نباید در صفحه بله دیده شود 42";
  let sentCiphertext = "";

  await step("protected compose: plaintext never enters Bale's DOM", async () => {
    await waitFor(() => alice.page.locator("#pardag-compose-host iframe").count(), { label: "compose frame" });
    const input = composeFrame(alice).locator("#input");
    await waitFor(() => input.isEditable(), { label: "compose editable" });
    await input.fill(secret);
    // مثل بله: با نوشتن متن، آیکون میکروفون به دکمه ارسال تبدیل می‌شود
    await waitFor(() => composeFrame(alice).locator("#btn-send").isVisible(), { label: "send icon replaces mic" });
    if (process.env.E2E_SCREENSHOTS) {
      await alice.page.screenshot({
        path: path.join(process.env.E2E_SCREENSHOTS, "compose-typing.png"),
        clip: { x: 0, y: 620, width: 1280, height: 100 }
      });
    }
    await input.press("Enter");

    const sent = await waitFor(async () => (await deliver(alice, bob)).find((t) => t.startsWith("PARDAG")), {
      label: "ciphertext sent"
    });
    assert.ok(!sent.includes("سلام"), "sent text must be ciphertext");
    sentCiphertext = sent;
    if (process.env.E2E_SCREENSHOTS) {
      await sleep(3500);
      await alice.page.screenshot({
        path: path.join(process.env.E2E_SCREENSHOTS, "compose.png"),
        clip: { x: 0, y: 620, width: 1280, height: 100 }
      });
    }

    const typed = await alice.page.evaluate(() => window.__typed.join("\n"));
    assert.ok(!typed.includes("سلام"), "Bale's input must never see the plaintext");
  });

  await step("protected reader: recipient reads it inside an extension frame", async () => {
    await waitFor(async () => (await readerTexts(bob)).some((t) => t.includes(secret)), { label: "bob reader shows text" });
    const pageText = await bob.page.evaluate(() => document.body.innerText);
    assert.ok(!pageText.includes(secret), "decrypted text must not be in Bale's DOM");
    await waitFor(async () => (await readerTexts(alice)).some((t) => t.includes(secret)), { label: "alice reads own" });
  });

  await step("compose box hides while Bale shows something over its input (call screen)", async () => {
    const host = alice.page.locator("#pardag-compose-host");
    const shown = async () => (await host.evaluate((el) => getComputedStyle(el).display)) !== "none";
    await waitFor(shown, { label: "compose visible before call" });
    await alice.page.evaluate(() => window.__startCall());
    await waitFor(async () => !(await shown()), { label: "compose hidden during call" });
    await alice.page.evaluate(() => window.__endCall());
    await waitFor(shown, { label: "compose back after call" });
  });

  await step("a forged/unknown message is not shown as trusted", async () => {
    // یک نسخه دست‌کاری‌شده از پیام واقعی (یک نویسه از وسط متن رمزشده عوض می‌شود)
    assert.ok(sentCiphertext.startsWith("PARDAG"), "need the real ciphertext");
    const chars = sentCiphertext.split("");
    const i = Math.floor(chars.length / 2);
    chars[i] = chars[i] === "A" ? "B" : "A";
    await bob.page.evaluate((t) => window.__addMessage(t, false), chars.join(""));
    await waitFor(async () => (await readerTexts(bob)).length >= 2, { label: "tampered message rendered" });
    await sleep(1500);
    const texts = await readerTexts(bob);
    assert.equal(texts.filter((t) => t.includes(secret)).length, 1, "tampered copy must not decrypt");
  });

  await step("encrypted file: attach in compose, open on the other side", async () => {
    const content = Buffer.from("PNG-ish test payload ".repeat(500));
    await composeFrame(alice).locator("#file-input").setInputFiles({
      name: "photo-1.png",
      mimeType: "image/png",
      buffer: content
    });
    const file = await waitFor(async () => (await alice.page.evaluate(() => window.__files))[0], { label: "zip attached" });
    assert.match(file.name, /^pardag-[0-9a-f]{12}\.zip$/);
    const zipBytes = Buffer.from(file.b64, "base64");
    assert.ok(!zipBytes.includes(Buffer.from("photo-1")), "original file name must be encrypted");

    const filesPage = await bob.ctx.newPage();
    await filesPage.goto(`chrome-extension://${bob.extensionId}/src/files/files.html`);
    await filesPage.locator("#decrypt-input").setInputFiles({ name: file.name, mimeType: "application/zip", buffer: zipBytes });
    await waitFor(async () => (await filesPage.locator("#res-name").innerText()) === "photo-1.png", { label: "file decrypted" });
    const sender = await filesPage.locator("#res-sender").innerText();
    assert.ok(sender.includes("Bob") || sender.length > 0);
    await filesPage.close();
  });

  await step("classic mode: turning protected mode off decrypts in place", async () => {
    const settingsPage = await bob.ctx.newPage();
    await settingsPage.goto(`chrome-extension://${bob.extensionId}/src/files/files.html`);
    await settingsPage.evaluate(async () => {
      const key = "pardagSettings";
      const cur = (await chrome.storage.local.get(key))[key] || {};
      await chrome.storage.local.set({ [key]: { ...cur, protectedMode: false } });
    });
    await settingsPage.close();
    await waitFor(async () => (await bob.page.evaluate(() => document.body.innerText)).includes(secret), {
      label: "plaintext shown in page (classic)"
    });
    await waitFor(async () => (await bob.page.locator("#pardag-compose-host").count()) === 0, { label: "compose frame removed" });
  });

} catch {
  // جزئیات قبلاً چاپ شده است
} finally {
  if (process.env.E2E_SCREENSHOTS) {
    await alice.page.screenshot({ path: path.join(process.env.E2E_SCREENSHOTS, "alice.png") }).catch(() => {});
    await bob.page.screenshot({ path: path.join(process.env.E2E_SCREENSHOTS, "bob.png") }).catch(() => {});
  }
  await alice.ctx.close();
  await bob.ctx.close();
  rmSync(alice.dir, { recursive: true, force: true });
  rmSync(bob.dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length || results.length === 0 ? 1 : 0);
