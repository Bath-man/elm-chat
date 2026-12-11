// Disposable loopback server with the production build. Requires ffmpeg and Playwright.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const origin = new URL(process.env.TEST_ORIGIN || 'http://127.0.0.1:5199');
assert.equal(origin.hostname, '127.0.0.1');
assert.equal(origin.protocol, 'http:');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const tmp = await mkdtemp(join(tmpdir(), 'chat-videos-'));
let browser;
let phase = 'fixture';
const errors = [], videoFrames = [];
const button = (page, name) => page.getByRole('button', {name, exact: true});
const player = page => page.locator('video[aria-label="视频播放器"]');
const dialog = page => page.getByRole('dialog', {name: '本房间视频'});
const videoList = page => page.getByRole('list', {name: '本房间已保存视频'});
const play = (page, name) => button(page, `播放：${name}`);
const open = page => button(page, '本房间视频').click();
const close = page => button(page, '关闭视频列表').click();
const waitClosed = page => dialog(page).waitFor({state:'hidden'});
async function newPage(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('websocket', socket => socket.on('framesent', ({payload}) => {
    try {
      const packet = JSON.parse(String(payload));
      if (packet.type === 'peer_data' && packet.data?.payload?.type === 'video_packet') videoFrames.push(packet.data.payload);
    } catch { /* Non-JSON traffic is not a video packet. */ }
  }));
  return page;
}
async function createRoom(page) {
  await page.goto(origin.origin);
  await button(page, '创建聊天房间').click();
  await page.waitForURL('**/c/**');
  await page.locator('.composer textarea:not([disabled])').waitFor();
}
async function select(page, name, buffer) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button(page,'上传视频').click()]);
  await chooser.setFiles({name, mimeType:'video/mp4', buffer});
}
async function share(from, to, name, buffer) {
  await select(from, name, buffer);
  await button(to, '接收视频').click();
  for (const page of [to, from]) {
    await open(page);
    await play(page, name).waitFor();
    assert.equal(await dialog(page).getByRole('button', {name:/^分享/}).count(), 0);
    await close(page);
  }
}
async function send(page, text) {
  await page.getByRole('textbox', {name:'消息', exact:true}).fill(text);
  await button(page, '发送').click();
}
async function startPlaying(page, name) {
  if (!(await dialog(page).isVisible())) await open(page);
  await play(page, name).click();
  await waitClosed(page);
  await player(page).evaluate(async element => {
    element.muted = true;
    element.loop = true;
    await element.play();
    element.__interruptions = [];
    for (const type of ['pause', 'emptied']) element.addEventListener(type, () => element.__interruptions.push(type));
  });
  return player(page).getAttribute('src');
}

try {
  const fixture = join(tmp, 'test.mp4');
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=size=320x240:rate=24','-t','6','-an','-c:v','libx264','-threads','2','-pix_fmt','yuv420p','-movflags','+faststart',fixture], {stdio:'inherit'});
  const clip = await readFile(fixture);
  assert.ok(clip.length > 64 * 1024, 'Use a playable multi-chunk MP4');
  browser = await chromium.launch({headless:true, ...(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {})});
  const aliceContext = await browser.newContext({viewport:{width:1100,height:900}});
  const bobContext = await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const alice = await newPage(aliceContext), bob = await newPage(bobContext);

  phase = 'create room and verify top video controls and accessible modal';
  await createRoom(alice);
  await button(alice,'邀请').click();
  await bob.goto(await alice.locator('#invite-link').inputValue());
  for (const page of [alice,bob]) {
    await page.getByText('对方在线 · 端到端加密',{exact:true}).waitFor();
    await button(page,'上传视频').waitFor();
    assert.equal(await button(page,'收起视频').count(),0);
    assert.equal(await dialog(page).isVisible(),false);
    await open(page);
    await dialog(page).waitFor();
    await page.keyboard.press('Escape');
    await waitClosed(page);
  }

  phase = 'encrypted sharing in both directions';
  await share(alice,bob,'alice-private-one.mp4',clip);
  await share(bob,alice,'bob-private-two.mp4',clip);
  assert.ok(videoFrames.length >= 8);
  for (const frame of videoFrames) {
    assert.deepEqual(Object.keys(frame).sort(), ['ciphertext','keyEpoch','nonce','type'].sort());
    assert.ok(!JSON.stringify(frame).includes('private-'));
  }

  phase = 'third video never remounts or interrupts playing clips while chat stays available';
  const leftSrc = await startPlaying(alice,'alice-private-one.mp4');
  const rightSrc = await startPlaying(bob,'bob-private-two.mp4');
  const original = join(tmp, 'third-private.mp4');
  await copyFile(fixture, original);
  await alice.getByLabel('选择视频',{exact:true}).setInputFiles(original);
  await button(bob,'接收视频').waitFor();
  assert.equal(await button(bob,'接收视频').evaluate(element => ({
    toolbar: Boolean(element.closest('.room-videos > .video-toolbar')),
    animation: getComputedStyle(element).animationName
  })).then(value => value.toolbar && value.animation === 'video-attention'),true);
  await bob.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await button(bob,'接收视频').evaluate(element => getComputedStyle(element).animationName),'none');
  // The OS picker source disappears before consent; the stored and sent snapshot must still play.
  await unlink(original);
  await alice.evaluate(() => {
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (frame) {
      if (typeof frame === 'string' && JSON.parse(frame).data?.payload?.type === 'video_packet') {
        setTimeout(() => { if (this.readyState === WebSocket.OPEN) originalSend.call(this, frame); }, 300);
      } else {
        originalSend.call(this, frame);
      }
    };
  });
  await button(bob,'接收视频').click();
  await bob.getByLabel('视频传输进度').waitFor();
  await send(bob,'chat while sharing a new video');
  await alice.getByText('chat while sharing a new video',{exact:true}).waitFor();
  for (const [page, src] of [[alice,leftSrc],[bob,rightSrc]]) {
    await open(page);
    await play(page,'third-private.mp4').waitFor();
    const active = await player(page).evaluate(element => ({src:element.src, interruptions:element.__interruptions, paused:element.paused}));
    assert.deepEqual(active,{src,interruptions:[],paused:false});
    await play(page,'third-private.mp4').click();
    await waitClosed(page);
    await page.waitForFunction(previous => {
      const element = document.querySelector('video[aria-label="视频播放器"]');
      return element?.src && element.src !== previous && element.readyState >= 1;
    },src);
  }
  await open(bob);
  await play(bob,'bob-private-two.mp4').click();
  await waitClosed(bob);
  await open(bob);
  await open(alice);
  assert.equal(await play(bob,'bob-private-two.mp4').getAttribute('aria-pressed'), 'true');
  assert.equal(await play(alice,'third-private.mp4').getAttribute('aria-pressed'), 'true');
  await close(alice);

  phase = 'video list survives reload and does not leak across rooms';
  await bob.reload();
  await bob.getByText('对方在线 · 端到端加密',{exact:true}).waitFor();
  await open(bob);
  await play(bob,'third-private.mp4').waitFor();
  assert.equal(await videoList(bob).getByRole('listitem').count(),3);
  const other = await newPage(aliceContext);
  await createRoom(other);
  await open(other);
  assert.equal(await play(other,'alice-private-one.mp4').count(),0);
  await other.close();

  phase = 'homepage cleanup removes local videos, not other browser copies or chat';
  // Age exactly one saved record without tampering with the signed wire timestamps.
  await alice.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('elm-chat-videos');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction('videos','readwrite');
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
      const cursorRequest = transaction.objectStore('videos').openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        if (cursor.value.name === 'alice-private-one.mp4') {
          cursor.update({...cursor.value,savedAt:Date.now()-31*86400_000});
        } else cursor.continue();
      };
    };
  }));
  const home = await newPage(aliceContext);
  await home.goto(origin.origin);
  await home.getByText('本地存储',{exact:true}).click();
  await open(alice);
  await button(home,'清理 30 天前的视频').click();
  await button(home,'确认清理').click();
  await play(alice,'alice-private-one.mp4').waitFor({state:'detached'});
  await play(alice,'third-private.mp4').waitFor();
  await play(bob,'alice-private-one.mp4').waitFor();
  await button(home,'清除所有本地视频').click();
  await button(home,'确认清理').click();
  await play(alice,'third-private.mp4').waitFor({state:'detached'});
  await play(bob,'third-private.mp4').waitFor();
  await close(alice);
  await close(bob);
  await alice.getByText('chat while sharing a new video',{exact:true}).waitFor();

  phase = 'expired room retains only local playback';
  assert.equal(await alice.evaluate(async () => {
    const roomId = location.pathname.split('/').at(-1);
    const creatorToken = localStorage.getItem(`elm-chat:creator:${roomId}`);
    const response = await fetch(`/api/rooms/${roomId}/destroy`, {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({creatorToken})
    });
    return response.ok;
  }),true);
  await button(bob,'查看本地记录').click();
  await open(bob);
  await play(bob,'third-private.mp4').waitFor();
  await close(bob);
  assert.equal(await button(bob,'上传视频').isEnabled(),false);
  await startPlaying(bob,'third-private.mp4');
  assert.deepEqual(errors,[]);
  console.log('PASS encrypted MP4 relay, independent playback, reload/expired room and room isolation, age/all cleanup (desktop and mobile-layout Chromium)');
} catch(error) {
  // Do not print invite URLs from Playwright diagnostics.
  console.error(`FAIL ${phase}: ${String(error.message).replace(/https?:\/\/[^\s"')]+/g,'[loopback URL]')}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await rm(tmp, {recursive:true,force:true});
}
