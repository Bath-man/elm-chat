// Requires Playwright and a disposable local server running the production build.
import assert from "node:assert/strict";

const origin = new URL(process.env.TEST_ORIGIN || "http://127.0.0.1:5210");
assert.equal(origin.hostname, "127.0.0.1");
assert.equal(origin.protocol, "http:");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {})
});
const errors = [];
const requests = [];
const button = (page, name) => page.getByRole("button", { name, exact: true });
const input = page => page.getByLabel("共同暗号", { exact: true });
const link = page => page.getByRole("link", { name: "进入聊天房间", exact: true });
const online = page => page.getByText("对方在线 · 端到端加密", { exact: true }).waitFor();

async function setup(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/room-code") {
      requests.push({ url: request.url(), method: request.method(), body: request.postDataJSON() });
    }
  });
  await page.goto(origin.origin);
  await button(page, "用暗号进入").click();
  return page;
}

async function requestLink(page) {
  await button(page, "获取房间链接").click();
  await link(page).waitFor();
  assert.equal(new URL(page.url()).pathname, "/", "Do not navigate until the user opens the link");
  return new URL(await link(page).getAttribute("href"), origin);
}

try {
  const firstContext = await browser.newContext();
  const alice = await setup(firstContext);
  const bob = await setup(await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true
  }));
  const third = await setup(await browser.newContext());

  await button(alice, "生成随机暗号").click();
  assert.match(await input(alice).inputValue(), /^[A-Za-z0-9_-]{22}$/);
  await input(alice).fill("雾灯松影潮");
  await button(alice, "获取房间链接").click();
  const tooShort = alice.getByRole("alert");
  await tooShort.waitFor();
  assert.match(await tooShort.textContent(), /每个汉字按 2 个字符计/);
  assert.equal(requests.length, 0);
  const code = "雾灯松影潮𠮷";
  await input(alice).fill(code);
  const host = await requestLink(alice);
  assert.equal(host.search, "");

  const retry = await setup(firstContext);
  await input(retry).fill(code);
  assert.equal((await requestLink(retry)).href, host.href, "Same browser must not reserve a second seat");
  await retry.close();

  await input(bob).fill(`  ${code}  `);
  const guest = await requestLink(bob);
  assert.equal(guest.pathname, host.pathname);
  assert.equal(guest.hash, host.hash);
  assert.match(guest.hash, /^#[A-Za-z0-9_-]{43}$/);
  assert.ok(guest.searchParams.get("invite"));
  await input(third).fill(code);
  await button(third, "获取房间链接").click();
  const denied = third.getByRole("alert");
  await denied.waitFor();
  assert.match(await denied.textContent(), /两/);
  assert.equal(await link(third).count(), 0);

  assert.equal(requests.length, 4);
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(new URL(request.url).search, "");
    assert.deepEqual(Object.keys(request.body).sort(), ["browserKey", "matchKey"]);
    assert.equal(request.body.matchKey, requests[0].body.matchKey);
    assert.match(request.body.matchKey, /^[A-Za-z0-9_-]{43}$/);
    assert.match(request.body.browserKey, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!JSON.stringify(request).includes(code));
    assert.ok(!JSON.stringify(request).includes(guest.hash.slice(1)));
  }
  assert.equal(requests[0].body.browserKey, requests[1].body.browserKey);
  assert.equal(new Set(requests.map(request => request.body.browserKey)).size, 3);

  await link(bob).click();
  await link(alice).click();
  await Promise.all([online(alice), online(bob)]);
  const message = "暗号入房测试：两个人在同一房间";
  await alice.getByRole("textbox", { name: "消息", exact: true }).fill(message);
  await button(alice, "发送").click();
  await bob.getByText(message, { exact: true }).waitFor();
  await bob.reload();
  await Promise.all([online(alice), online(bob)]);
  await bob.getByText(message, { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log("Room code browser test passed: Han-character lengths, same room, separate credentials, third browser denied, chat and reload.");
} finally {
  await browser.close();
}
