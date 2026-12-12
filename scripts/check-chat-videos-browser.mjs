// Disposable loopback server with the production build. Requires ffmpeg and Playwright.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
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
async function assertCompactToolbar(page, heightLimit) {
  const size = await page.locator('.video-toolbar').evaluate(toolbar => {
    const controls = toolbar.querySelector('.video-toolbar-controls');
    return { height: toolbar.offsetHeight, fits: controls.scrollWidth <= controls.clientWidth };
  });
  assert.ok(size.height <= heightLimit, `Toolbar height ${size.height}px exceeds ${heightLimit}px`);
  assert.ok(size.fits, 'Toolbar buttons fit within the room width');
  return size.height;
}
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
  await button(page, '创建房间').click();
  await page.waitForURL('**/c/**');
  await page.locator('.composer textarea:not([disabled])').waitFor();
}
async function select(page, name, buffer) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button(page,'上传视频').click()]);
  await chooser.setFiles({name, mimeType:'video/mp4', buffer});
}
async function selectBatch(page, names, buffer) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button(page, '上传视频').click()]);
  assert.equal(chooser.isMultiple(), true);
  await chooser.setFiles(names.map(name => ({ name, mimeType: 'video/mp4', buffer })));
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
async function clickPlayControl(page) {
  const box = await player(page).boundingBox();
  assert.ok(box, 'Player should be visible before using native controls');
  // Chromium renders the native play button one control bar above the timeline.
  await page.mouse.click(box.x + 24, box.y + box.height - 48);
}

try {
  const fixture = join(tmp, 'test.mp4');
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=size=320x240:rate=24','-f','lavfi','-i','sine=frequency=440','-t','6','-c:v','libx264','-threads','2','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',fixture], {stdio:'inherit'});
  const clip = await readFile(fixture);
  assert.ok(clip.length > 64 * 1024, 'Use a playable multi-chunk MP4');
  browser = await chromium.launch({headless:true, ...(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {})});
  const aliceContext = await browser.newContext({viewport:{width:1100,height:900}});
  const bobContext = await browser.newContext({viewport:{width:320,height:700},isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'});
  const alice = await newPage(aliceContext), bob = await newPage(bobContext);

  phase = 'create room and verify top video controls and accessible modal';
  await createRoom(alice);
  await button(alice,'邀请').click();
  await bob.goto(await alice.locator('#invite-link').inputValue());
  for (const page of [alice,bob]) {
    await page.getByText('对方在线 · 端到端加密',{exact:true}).waitFor();
    await button(page,'上传视频').waitFor();
    await assertCompactToolbar(page, 32);
    assert.ok((await page.locator('.room-header').boundingBox()).height <= 42);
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
  for (const page of [alice, bob]) {
    assert.equal(await page.locator('.room-header').count(), 0);
    assert.equal(await player(page).evaluate(element => getComputedStyle(element.parentElement).padding), '0px');
    await button(page, '收起').click();
    await button(page, '退出房间').waitFor();
    await player(page).waitFor({ state: 'hidden' });
    await button(page, '展开').click();
    await player(page).waitFor();
    await player(page).evaluate(async element => {
      await element.play();
      element.__interruptions.length = 0;
    });
  }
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
  const cover = videoList(bob).locator('.video-cover img').first();
  await cover.waitFor();
  assert.ok((await cover.boundingBox()).height <= 64, 'Video cover keeps the list row compact');
  await close(bob);
  await waitClosed(bob);
  assert.match(await button(bob, '本房间视频').textContent(), /3\/12$/);
  const other = await newPage(aliceContext);
  await createRoom(other);
  await open(other);
  assert.equal(await play(other,'alice-private-one.mp4').count(),0);
  await other.close();

  phase = 'consent-based continuous playback sync, including a missing copy';
  await player(alice).evaluate(element => { element.pause(); element.currentTime = 2.5; });
  await button(alice, '同步').click();
  await button(alice, '进度同步').click();
  await button(bob, '拒绝同步').click();
  assert.equal(await player(bob).isVisible(), false);
  await alice.getByText('对方拒绝或取消了同步请求', { exact: true }).waitFor();
  await open(bob);
  await button(bob, '移除：third-private.mp4').click();
  await button(bob, '确认移除').click();
  await play(bob, 'third-private.mp4').waitFor({ state: 'detached' });
  await close(bob);
  await button(alice, '同步').click();
  await button(alice, '进度同步').click();
  await button(bob, '接受同步').click();
  await button(bob, '接收视频').click();
  const toast = page => page.locator('.video-toast').getByText('同步完成', { exact: true });
  await toast(alice).waitFor();
  for (const page of [alice, bob]) {
    const active = button(page, '同步中');
    await active.waitFor();
    assert.equal(await active.evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(213, 241, 219)');
  }
  await bob.waitForFunction(() => {
    const element = document.querySelector('video[aria-label="视频播放器"]');
    return element?.title === 'third-private.mp4' && element.paused && Math.abs(element.currentTime - 2.5) < 0.2;
  });
  await player(alice).evaluate(element => { element.currentTime = 1; });
  await bob.waitForFunction(() => {
    const element = document.querySelector('video[aria-label="视频播放器"]');
    return element?.paused && Math.abs(element.currentTime - 1) < 0.15;
  });
  await player(bob).evaluate(element => { element.muted = true; });
  await player(alice).evaluate(element => { element.muted = true; });
  await clickPlayControl(alice);
  await alice.waitForFunction(() => {
    const element = document.querySelector('video[aria-label="视频播放器"]');
    return element && !element.paused && element.currentTime > 1.5;
  });
  await bob.waitForFunction(() => {
    const element = document.querySelector('video[aria-label="视频播放器"]');
    return element && !element.paused && element.currentTime > 1.15;
  });
  await player(alice).evaluate(element => element.pause());
  await bob.waitForFunction(() => document.querySelector('video[aria-label="视频播放器"]')?.paused);
  // Resume again and verify the host stays in control even if the follower pauses locally.
  await button(alice, '播放视频').click();
  await button(alice, '暂停视频').waitFor();
  await bob.waitForFunction(() => document.querySelector('video[aria-label="视频播放器"]')?.paused === false);
  const resumedFrom = await player(alice).evaluate(element => element.currentTime);
  await player(bob).evaluate(element => element.pause());
  await alice.waitForFunction(time => {
    const element = document.querySelector('video[aria-label="视频播放器"]');
    return element && !element.paused && element.currentTime > time + 0.6;
  }, resumedFrom);
  await bob.waitForFunction(() => document.querySelector('video[aria-label="视频播放器"]')?.paused === false);
  await button(alice, '暂停视频').click();
  await bob.waitForFunction(() => document.querySelector('video[aria-label="视频播放器"]')?.paused === true);
  await open(alice);
  await play(alice, 'alice-private-one.mp4').click();
  await waitClosed(alice);
  await bob.waitForFunction(() => document.querySelector('video[aria-label="视频播放器"]')?.title === 'alice-private-one.mp4');
  await toast(alice).waitFor({state: 'hidden'});
  await toast(bob).waitFor({state: 'hidden'});

  phase = 'batch receive once while playback sync stays active';
  const batchNames = ['batch-private-one.mp4', 'batch-private-two.mp4'];
  const rejectedNames = ['rejected-private-one.mp4', 'rejected-private-two.mp4'];
  await selectBatch(alice, rejectedNames, clip);
  const batchList = bob.getByRole('list', {name: '批量接收的视频'});
  const batchDetails = bob.getByLabel('查看批量接收的视频');
  await batchDetails.waitFor();
  const batchToolbarHeight = await assertCompactToolbar(bob, 60);
  assert.equal(await batchList.isVisible(), false);
  await batchDetails.click();
  await batchList.waitFor();
  assert.equal(await assertCompactToolbar(bob, 60), batchToolbarHeight);
  assert.deepEqual(await batchList.getByRole('listitem').allTextContents(), rejectedNames);
  await button(bob, '拒绝视频').click();
  await button(alice, '上传视频').and(alice.locator(':enabled')).waitFor();
  const batchPaths = batchNames.map(name => join(tmp, name));
  for (const path of batchPaths) await copyFile(fixture, path);
  await alice.getByLabel('选择视频', { exact: true }).setInputFiles(batchPaths);
  await button(bob, '接收全部视频').waitFor();
  // Neither the first nor the later item may read the picker source after consent.
  for (const path of batchPaths) await unlink(path);
  await button(bob, '接收全部视频').click();
  for (const page of [bob, alice]) {
    await open(page);
    for (const name of batchNames) await play(page, name).waitFor();
    await close(page);
    await button(page, '同步中').waitFor();
  }
  await button(bob, '同步中').click();
  await button(bob, '停止同步').click();
  await button(alice, '同步').waitFor();
  await button(bob, '同步').waitFor();
  await startPlaying(bob, batchNames[0]);
  await player(bob).evaluate(element => { element.pause(); element.currentTime = 3; });
  await player(alice).evaluate(element => { element.pause(); element.currentTime = 1; });
  assert.equal(await player(bob).getAttribute('title'), batchNames[0]);

  phase = 'Android inline host survives an early browser interruption';
  await button(bob, '同步').click();
  await button(bob, '进度同步').click();
  await button(alice, '接受同步').click();
  await button(bob, '同步中').waitFor();
  await button(alice, '同步中').waitFor();
  await alice.evaluate(() => {
    const originalPlay = HTMLMediaElement.prototype.play;
    window.__restoreVideoPlay = () => { HTMLMediaElement.prototype.play = originalPlay; };
    HTMLMediaElement.prototype.play = function () {
      if (this.matches('video[aria-label="视频播放器"]') && !this.muted) {
        return Promise.reject(new DOMException('Gesture required for audible playback', 'NotAllowedError'));
      }
      return originalPlay.call(this);
    };
  });
  await player(bob).evaluate(element => {
    element.loop = false;
    element.muted = false;
    // Inject a native/media-focus interruption after play has actually started.
    element.addEventListener('playing', () => setTimeout(() => element.pause(), 250), {once: true});
  });
  await button(bob, '播放视频').tap();
  await bob.waitForFunction(() => {
    const element = document.querySelector('video[aria-label="视频播放器"]');
    return element && !element.paused && element.muted && element.currentTime > 3.7;
  });
  phase = 'follower auto-plays silently under a strict gesture policy';
  await alice.waitForFunction(() => {
    const element = document.querySelector('video[aria-label="视频播放器"]');
    return element?.title === 'batch-private-one.mp4' && element.muted && !element.paused && element.currentTime > 3.3;
  });
  await alice.evaluate(() => window.__restoreVideoPlay());
  await button(alice, '开启声音').click();
  assert.equal(await player(alice).evaluate(element => element.muted), false);
  // Switch the host back to audible playback and prove a real user pause isn't reverted.
  await button(bob, '开启声音').tap();
  await button(bob, '暂停视频').tap();
  await alice.waitForFunction(() => document.querySelector('video[aria-label="视频播放器"]')?.paused === true);
  assert.deepEqual(await player(bob).evaluate(element => [element.paused, element.muted]), [true, false]);
  await button(bob, '同步中').click();
  await button(bob, '停止同步').click();
  await button(alice, '同步').waitFor();
  // Preserve the subsequent tests' selection.
  await open(alice);
  await play(alice, 'alice-private-one.mp4').click();
  await waitClosed(alice);

  phase = 'list sync only removes the copies shown in the confirmation';
  await open(alice);
  await button(alice, '移除：bob-private-two.mp4').click();
  await button(alice, '确认移除').click();
  await play(alice, 'bob-private-two.mp4').waitFor({ state: 'detached' });
  await close(alice);
  await button(alice, '同步').click();
  await button(alice, '视频列表同步').click();
  const removals = bob.getByRole('list', { name: '将移除的本机视频' });
  await bob.getByLabel('查看将移除的本机视频').click();
  await removals.waitFor();
  assert.deepEqual(await removals.getByRole('listitem').allTextContents(), ['bob-private-two.mp4']);
  await button(bob, '确认移除').click();
  await toast(bob).waitFor();
  await toast(bob).waitFor({state: 'hidden'});
  await open(bob);
  assert.equal(await play(bob, 'bob-private-two.mp4').count(), 0);
  assert.equal(await play(bob, 'third-private.mp4').count(), 1);
  await close(bob);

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
  await open(bob);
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

  phase = 'compress a batch in the browser before sending';
  await alice.bringToFront();
  const largeFixture = join(tmp, 'compress-private.mp4');
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=size=960x540:rate=30','-f','lavfi','-i','sine=frequency=440','-t','3','-c:v','libx264','-crf','10','-threads','2','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',largeFixture], {stdio:'inherit'});
  const largeClip = await readFile(largeFixture);
  const compressionNames = ['compress-private.mp4', 'compress-private-two.mp4'];
  await selectBatch(alice, compressionNames, largeClip);
  await button(bob, '接收全部视频').click();
  await open(bob);
  await play(bob, compressionNames[1]).waitFor();
  await startPlaying(bob, 'compress-private.mp4');
  const receivedBytes = await bob.evaluate(() => new Promise((resolve, reject) => {
    const opening = indexedDB.open('elm-chat-videos');
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const transaction = db.transaction(['videos', 'blobs'], 'readonly');
      const metadata = transaction.objectStore('videos').getAll();
      let reading;
      metadata.onsuccess = () => {
        const item = metadata.result.find(record => record.name === 'compress-private.mp4');
        if (item) reading = transaction.objectStore('blobs').get([item.roomId, item.sessionId, item.id]);
      };
      transaction.oncomplete = () => {
        db.close();
        if (!reading?.result?.blob) { reject(new Error('No compressed copy')); return; }
        reading.result.blob.arrayBuffer().then(buffer => resolve(Array.from(new Uint8Array(buffer))), reject);
      };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  }));
  const compressedSize = receivedBytes.length;
  assert.ok(compressedSize < largeClip.length * 0.8, 'Compressed upload should substantially reduce transferred bytes');
  const receivedFile = join(tmp, 'received.mp4');
  await writeFile(receivedFile, Buffer.from(receivedBytes));
  const { streams } = JSON.parse(execFileSync('ffprobe', ['-v','error','-count_frames','-show_entries','stream=codec_type,duration,nb_read_frames','-of','json',receivedFile], {encoding:'utf8'}));
  const picture = streams.find(stream => stream.codec_type === 'video');
  assert.ok(Number(picture?.nb_read_frames) >= 40 && Number(picture?.duration) >= 2.5, 'Keep moving video and the original duration');
  assert.ok(streams.some(stream => stream.codec_type === 'audio' && Number(stream.duration) >= 2.5), 'Keep the audio track');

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
  console.log(`PASS compact player, covers, encrypted MP4 relay and sync, compression (${largeClip.length} → ${compressedSize} bytes), offline playback and room isolation (Chromium)`);
} catch(error) {
  // Do not print invite URLs from Playwright diagnostics.
  console.error(`FAIL ${phase}: ${String(error.message).replace(/https?:\/\/[^\s"')]+/g,'[loopback URL]')}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await rm(tmp, {recursive:true,force:true});
}
