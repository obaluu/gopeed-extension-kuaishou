const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const manifest = require("../manifest.json");
const source = readFileSync(require.resolve("../" + manifest.scripts[0].entry), "utf8");

const id = "3xexamplephoto123";
const canonical = "https://v.m.chenzhongtech.com/fw/photo/" + id;
const cdn = "https://txmov2.a.kwimgs.com/upic/mock.mp4";
const alternate = "https://alimov2.a.kwimgs.com/upic/mock.mp4";
const sampleHeader = Uint8Array.of(0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109);

function mediaResponse() {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(sampleHeader.slice(0, 3));
      controller.enqueue(sampleHeader.slice(3));
      controller.close();
    },
  }), { status: 206, headers: { "Content-Range": "bytes 0-63/256" } });
}

function setup(overrides = {}) {
  const calls = { requests: [], navigation: [], logs: [], closed: 0, open: null, init: "", scrolls: 0 };
  const view = {
    href: canonical,
    playback: { id, caption: "示例作品", variants: [{ urls: [cdn] }] },
    ...overrides.view,
  };
  const page = {
    addInitScript: async (script) => { calls.init = script; },
    goto: async (target) => { calls.navigation.push(target); },
    execute: async (fn) => {
      // 滚动由单独的页面函数完成，测试里只记次数。
      if (fn && fn.name === "scrollStep") {
        calls.scrolls += 1;
        return 1200;
      }
      return overrides.execute ? overrides.execute(calls) : view;
    },
    close: async () => { calls.closed++; },
    ...overrides.page,
  };
  let resolveHandler;
  const globals = {
    URL,
    AbortController,
    MessageError: Error,
    fetch: async (url, opts) => {
      calls.requests.push({ url, opts });
      return overrides.fetch ? overrides.fetch(url, opts) : mediaResponse();
    },
    // 解析等待与滚动间隔可以立刻结束。测试里的模拟网络不需要真实的超时。
    setTimeout: (callback, milliseconds) => {
      if (milliseconds === 450 || milliseconds === 900) queueMicrotask(callback);
    },
    clearTimeout: () => {},
    gopeed: {
      settings: { quality: overrides.quality, batchLimit: overrides.batchLimit },
      logger: { warn: (message) => { calls.logs.push(String(message)); } },
      events: { onResolve: (handler) => { resolveHandler = handler; } },
      runtime: {
        webview: {
          isAvailable: () => !overrides.unavailable,
          open: async (options) => {
            calls.open = options;
            return page;
          },
        },
      },
    },
  };
  runInNewContext(source, globals);
  return {
    calls,
    resolve: async (url) => {
      const ctx = { req: { url } };
      await resolveHandler(ctx);
      return ctx.res;
    },
  };
}

// 打开一个假的页面环境，装上扩展注入的初始化脚本。
async function openPage(location, mutate) {
  const { calls, resolve } = setup();
  await resolve(canonical);
  const page = { URL, location: new URL(location), XMLHttpRequest: class {} };
  page.window = page;
  if (mutate) mutate(page);
  runInNewContext(calls.init, page);
  return { page, calls };
}

test("manifest 加载无依赖入口，并把匹配规则限制在 HTTPS", () => {
  assert.equal(manifest.scripts[0].event, "onResolve");
  assert.equal(manifest.scripts[0].entry, "index.js");
  assert.ok(manifest.scripts[0].match.urls.every((url) => url.startsWith("https://")));
  assert.equal(manifest.settings[0].name, "quality");
  assert.equal(manifest.settings[0].value, "auto");
  assert.equal(manifest.settings[1].name, "batchLimit");
});

test("把公开作品解析成 Gopeed 的 HTTP 文件，只带公开 Referer", async () => {
  const { calls, resolve } = setup();
  const item = (await resolve(canonical)).files[0];
  assert.equal(item.name, "示例作品 [" + id + "].mp4");
  assert.equal(item.size, 256);
  assert.equal(item.req.url, cdn);
  assert.deepEqual(Object.keys(item.req.extra.header), ["Referer"]);
  assert.equal(item.req.extra.header.Referer, "https://www.kuaishou.com/");
  assert.equal(calls.requests[0].opts.credentials, "omit");
  assert.equal(calls.requests[0].opts.headers.Range, "bytes=0-63");
  assert.equal(calls.closed, 1);
  assert.deepEqual(calls.logs, []);
  // 用移动版 UA 打开作品页，短链和分享参数都会被丢掉。
  assert.equal(calls.open.headless, true);
  assert.match(calls.open.userAgent, /iPhone/);
  assert.deepEqual(calls.navigation, [canonical]);
});

test("作品页、长视频页和分享入口页都归一到移动版作品页", async () => {
  const { calls, resolve } = setup();
  await resolve("https://www.kuaishou.com/short-video/" + id + "?authorId=3x1&tracking=fixture");
  await resolve("https://v.m.chenzhongtech.com/fw/photo/" + id + "?fid=fixture&cc=share_copylink");
  await resolve("https://www.kuaishou.com/fw/long-video/" + id);
  await resolve("https://m.gifshow.com/fw/photo/" + id + "/");
  assert.deepEqual(calls.navigation, [canonical, canonical, canonical, canonical]);
});

test("不支持的链接在打开网页和发请求之前就报错", async () => {
  const { calls, resolve } = setup();
  for (const link of [
    "https://www.kuaishou.com/",
    "https://www.kuaishou.com/profile",
    "https://www.kuaishou.com/user/",
    "https://www.kuaishou.com/profile/3xabcdef/extra",
    "https://live.kuaishou.com/u/3xabcdef",
    "https://kuaishou.com.example.test/short-video/" + id,
    "https://[redacted-credentials]@www.kuaishou.com/short-video/" + id,
    "https://www.kuaishou.com:8443/short-video/" + id,
    "https://www.kuaishou.com/short-video/" + id + "/extra",
    "分享文字 https://v.kuaishou.com/Abc123",
  ]) {
    await assert.rejects(resolve(link), /快手作品链接/);
  }
  assert.deepEqual(calls.navigation, []);
  assert.deepEqual(calls.requests, []);
});

test("分享短链先落地，拿到作品编号后再打开移动版作品页", async () => {
  const pending = { href: canonical, playback: null };
  const ready = { href: canonical, playback: { id, caption: "示例作品", variants: [{ urls: [cdn] }] } };
  const { calls, resolve } = setup({
    execute: (state) => (state.navigation.length === 1 ? pending : ready),
  });
  const item = (await resolve("https://v.kuaishou.com/Abc123?fid=fixture")).files[0];
  assert.deepEqual(calls.navigation, ["https://v.kuaishou.com/Abc123", canonical]);
  assert.equal(item.name, "示例作品 [" + id + "].mp4");
});

test("页面读不到公开数据时报错并关闭内置网页", async () => {
  const { calls, resolve } = setup({ view: { playback: null } });
  await assert.rejects(resolve(canonical), /没有读到/);
  assert.deepEqual(calls.requests, []);
  assert.equal(calls.closed, 1);
  assert.match(calls.logs.join("\n"), /快手解析诊断.*no-playback/);
});

test("图集作品给出明确提示，不再尝试视频地址", async () => {
  const { calls, resolve } = setup({
    view: { playback: { id, caption: "图文合集", atlas: true, variants: [] } },
  });
  await assert.rejects(resolve(canonical), /图集/);
  assert.deepEqual(calls.requests, []);
  assert.equal(calls.closed, 1);
});

test("过滤非快手官方域名、带凭证或 HLS 的媒体地址", async () => {
  const { calls, resolve } = setup({
    view: {
      playback: {
        id,
        caption: "示例作品",
        variants: [{
          tier: 720,
          width: 720,
          height: 1280,
          urls: [
            "https://kwimgs.com.example.test/movie.mp4",
            "https://[redacted-credentials]@txmov2.a.kwimgs.com/movie.mp4",
            "https://txmov2.a.kwimgs.com:8443/movie.mp4",
            "https://127.0.0.1/example.mp4",
            "https://txmov2.a.kwimgs.com/upic/master.m3u8",
            cdn,
          ],
        }],
      },
    },
  });
  const item = (await resolve(canonical)).files[0];
  assert.deepEqual(calls.requests.map(({ url }) => url), [cdn]);
  assert.equal(item.name, "示例作品 [" + id + "] [720P 720x1280].mp4");
});

test("所有地址都被丢弃时，诊断日志带域名但不带分享参数", async () => {
  const { calls, resolve } = setup({
    view: {
      href: "https://v.m.chenzhongtech.com/fw/photo/" + id + "?fid=SECRET&cc=SECRET",
      playback: {
        id,
        caption: "示例作品",
        source: "apollo",
        variants: [{ tier: 720, urls: ["https://cdn.example.test/movie.mp4"] }],
      },
      debug: { source: "apollo", captured: false, candidates: 1, probes: [{ source: "apollo", variants: 1 }] },
    },
  });
  await assert.rejects(resolve(canonical), /没有读到这条作品的视频地址/);
  const log = calls.logs.join("\n");
  assert.match(log, /快手解析诊断/);
  assert.match(log, /no-video-url/);
  assert.match(log, /cdn\.example\.test/);
  assert.doesNotMatch(log, /SECRET/);
  assert.equal(calls.closed, 1);
});

test("内容不对或跳转到站外的地址会被跳过，继续尝试同档其他地址", async () => {
  const third = "https://v2.kwaicdn.com/upic/mock.mp4";
  const { calls, resolve } = setup({
    view: {
      playback: {
        id,
        caption: "../A:B\u202e",
        variants: [{ tier: 720, width: 720, height: 1280, urls: [cdn, alternate, third] }],
      },
    },
    fetch: (url) => {
      if (url === cdn) {
        return new Response("<html>not a video</html>", { headers: { "Content-Type": "video/mp4" } });
      }
      if (url === alternate) {
        return new Response(null, { status: 302, headers: { Location: "https://example.test/video.mp4" } });
      }
      return mediaResponse();
    },
  });
  const item = (await resolve(canonical)).files[0];
  assert.equal(item.req.url, third);
  assert.equal(item.name, "A B [" + id + "] [720P 720x1280].mp4");
  assert.deepEqual(calls.requests.map(({ url }) => url), [cdn, alternate, third]);
});

test("跳转到另一台官方媒体服务器后，把检查过的最终地址交给 Gopeed", async () => {
  const { calls, resolve } = setup({
    fetch: (url) => (url === cdn
      ? new Response(null, { status: 302, headers: { Location: alternate } })
      : mediaResponse()),
  });
  const item = (await resolve(canonical)).files[0];
  assert.equal(item.req.url, alternate);
  assert.ok(calls.requests.every(({ opts }) => opts.redirect === "manual"));
});

test("没有内置网页的 Gopeed 在发请求前就提示升级", async () => {
  const { calls, resolve } = setup({ unavailable: true });
  await assert.rejects(resolve("https://www.kuaishou.com/short-video/" + id), /Gopeed 2\.0/);
  assert.deepEqual(calls.requests, []);
  assert.equal(calls.closed, 0);
});

const low = "https://alimov6.a.kwimgs.com/upic/low.mp4";
const variants = [
  { tier: 540, width: 576, height: 768, urls: [low] },
  { tier: 1080, width: 1080, height: 1920, urls: [cdn] },
  { tier: 720, width: 720, height: 1280, urls: [alternate] },
];
const view = { playback: { id, caption: "示例作品", variants } };

test("自动模式从高到低逐档尝试，并在文件名标注实际档位", async () => {
  const { resolve, calls } = setup({
    view,
    fetch: (url) => (url === low ? mediaResponse() : new Response("bad")),
  });
  const file = (await resolve(canonical)).files[0];
  assert.deepEqual(calls.requests.map((r) => r.url), [cdn, alternate, low]);
  assert.equal(file.name, "示例作品 [" + id + "] [自动降档 540P 576x768].mp4");
});

test("单档作品和手动指定画质时不会悄悄换档位", async () => {
  const single = { playback: { id, caption: "示例作品", variants: [variants[2]] } };

  const manualMissing = setup({ view: single, quality: "1080" });
  await assert.rejects(manualMissing.resolve(canonical), /可选档位：720P/);
  assert.equal(manualMissing.calls.requests.length, 0);

  const autoSingle = setup({ view: single });
  const autoFile = (await autoSingle.resolve(canonical)).files[0];
  assert.equal(autoFile.name, "示例作品 [" + id + "] [720P 720x1280].mp4");

  const manualAccepted = setup({ view, quality: "720", fetch: () => new Response("invalid") });
  await assert.rejects(manualAccepted.resolve(canonical), /1080P、720P、540P/);
  assert.deepEqual(manualAccepted.calls.requests.map((r) => r.url), [alternate]);

  const allFailed = setup({ view, fetch: () => new Response("bad") });
  await assert.rejects(allFailed.resolve(canonical), /所有可尝试/);
  assert.match(allFailed.calls.logs.join("\n"), /all-candidates-failed/);
});

test("页面脚本从 INIT_STATE 读清单与主地址，跳过 m3u8 并识别图集", async () => {
  const { page } = await openPage(canonical);
  page.INIT_STATE = {
    [id]: {
      photo: {
        photoId: id,
        caption: "示例作品",
        width: 720,
        height: 1280,
        userName: "TEST_DISCARDED_FIELD",
        likeCount: 123456,
        mainMvUrls: [{ cdn: "txmov2.a.kwimgs.com", url: cdn }, { url: alternate }],
        manifest: {
          adaptationSet: [{
            representation: [
              {
                url: cdn,
                backupUrl: [alternate],
                width: 720,
                height: 1280,
                avgBitrate: 900000,
                qualityType: "720p",
                codecs: "avc1.64001f",
              },
              { url: "https://txmov2.a.kwimgs.com/upic/master.m3u8", qualityType: "540p" },
            ],
          }],
        },
      },
    },
  };

  const result = JSON.parse(JSON.stringify(page.__gopeedKuaishouRead("")));
  assert.equal(result.href, canonical);
  assert.deepEqual(result.playback, {
    id,
    caption: "示例作品",
    atlas: false,
    source: "init_state",
    variants: [
      { urls: [cdn, alternate], width: 720, height: 1280, tier: 720, bitrate: 900000, h264: true },
      { urls: [cdn, alternate], width: 720, height: 1280, tier: 720, bitrate: 0, h264: true },
    ],
  });
  assert.equal(result.debug.captured, false);
  assert.equal(result.debug.hasInitState, true);
  assert.deepEqual(result.debug.probes[0].fields, ["manifest"]);

  const atlas = await openPage(canonical);
  atlas.page.INIT_STATE = {
    [id]: {
      photo: {
        photoId: id,
        caption: "图文合集",
        ext_params: { atlas: { cdnList: [{ cdn: "p2.a.yximgs.com" }], list: ["/p1.jpg"] } },
      },
    },
  };
  const atlasResult = JSON.parse(JSON.stringify(atlas.page.__gopeedKuaishouRead("")));
  assert.equal(atlasResult.playback.atlas, true);
  assert.deepEqual(atlasResult.playback.variants, []);
});

test("页面脚本支持 videoResource 结构和协议相对地址", async () => {
  const { page } = await openPage("https://www.kuaishou.com/short-video/" + id);
  page.__APOLLO_STATE__ = {
    defaultClient: {
      ["VisionVideoDetailAuthor:u1"]: { name: "TEST_DISCARDED_FIELD" },
      ["VisionVideoDetailPhoto:" + id]: {
        id,
        caption: "示例作品",
        videoResource: {
          h264: {
            adaptationSet: [{
              representation: [{
                url: "//txmov2.a.kwimgs.com/upic/720.mp4",
                width: 720,
                height: 1280,
                qualityType: "hd",
                avgBitrate: 1800,
              }],
            }],
          },
          hevc: {
            adaptationSet: [{
              representation: [{
                url: "//alimov2.a.kwimgs.com/upic/1080.mp4",
                width: 1080,
                height: 1920,
                qualityType: "fhd",
                avgBitrate: 4200,
              }],
            }],
          },
        },
      },
    },
  };
  const result = JSON.parse(JSON.stringify(page.__gopeedKuaishouRead(id)));
  assert.deepEqual(result.playback, {
    id,
    caption: "示例作品",
    atlas: false,
    source: "apollo",
    variants: [
      {
        urls: ["https://txmov2.a.kwimgs.com/upic/720.mp4"],
        width: 720,
        height: 1280,
        tier: 720,
        bitrate: 1800,
        h264: true,
      },
      {
        urls: ["https://alimov2.a.kwimgs.com/upic/1080.mp4"],
        width: 1080,
        height: 1920,
        tier: 1080,
        bitrate: 4200,
        h264: false,
      },
    ],
  });
  assert.deepEqual(result.debug.probes[0].fields, ["videoResource.h264", "videoResource.hevc"]);
});

test("页面脚本在多个 photo 里挑出目标作品，并解析字符串化的清单", async () => {
  const { page } = await openPage(canonical);
  page.INIT_STATE = {
    other: {
      photo: {
        photoId: "3xotherphoto00001",
        caption: "别的作品",
        photoUrl: "https://txmov2.a.kwimgs.com/upic/other.mp4",
      },
    },
    [id]: {
      photo: {
        photoId: id,
        caption: "示例作品",
        manifest: JSON.stringify({
          adaptationSet: [{
            representation: [{
              url: cdn,
              width: 720,
              height: 1280,
              qualityType: "720p",
              avgBitrate: 900000,
            }],
          }],
        }),
      },
    },
  };

  const result = JSON.parse(JSON.stringify(page.__gopeedKuaishouRead(id)));
  assert.equal(result.debug.candidates, 2);
  assert.equal(result.playback.id, id);
  assert.equal(result.playback.caption, "示例作品");
  assert.deepEqual(result.playback.variants, [{
    urls: [cdn],
    width: 720,
    height: 1280,
    tier: 720,
    bitrate: 900000,
    h264: true,
  }]);
});

test("页面脚本会接住 GraphQL 详情响应，并忽略站外地址", async () => {
  const detail = {
    data: {
      visionVideoDetail: {
        photo: {
          id,
          caption: "示例作品",
          photoUrl: cdn,
          author: { name: "TEST_DISCARDED_FIELD" },
        },
      },
    },
  };
  const { page } = await openPage(canonical, (target) => {
    target.fetch = async (url) => ({ ok: true, url, clone: () => ({ json: async () => detail }) });
  });

  await page.fetch("https://kuaishou.com.example.test/graphql");
  await page.fetch("https://[redacted-credentials]@www.kuaishou.com/graphql");
  await page.fetch("https://www.kuaishou.com:8443/graphql");
  await page.fetch("https://www.kuaishou.com/rest/wd/other");
  await new Promise(setImmediate);
  assert.equal(page.__gopeedKuaishouRead("").playback, null);

  await page.fetch("https://www.kuaishou.com/graphql");
  await new Promise(setImmediate);
  const result = JSON.parse(JSON.stringify(page.__gopeedKuaishouRead("")));
  assert.equal(result.debug.captured, true);
  assert.deepEqual(result.playback, {
    id,
    caption: "示例作品",
    atlas: false,
    source: "graphql",
    variants: [{ urls: [cdn], width: 0, height: 0, tier: 0, bitrate: 0, h264: true }],
  });
});

// ---------- 作者主页批量下载 ----------

const profileUrl = "https://www.kuaishou.com/profile/3xuser000001";
const workA = {
  id: "3xwork0000001",
  caption: "第一个作品",
  atlas: false,
  variants: [{ tier: 720, width: 720, height: 1280, urls: [cdn] }],
};
const workB = {
  id: "3xwork0000002",
  caption: "第二个作品",
  atlas: false,
  variants: [{ tier: 1080, width: 1080, height: 1920, urls: [alternate] }],
};

function worksView(works, extra = {}) {
  return { href: profileUrl, done: true, userName: "测试作者", works, ...extra };
}

test("作者主页解析成一个任务里的多个文件", async () => {
  const { calls, resolve } = setup({ execute: () => worksView([workA, workB]) });
  const res = await resolve(profileUrl);
  assert.equal(res.name, "测试作者 - 2 个视频");
  assert.deepEqual(res.files.map((file) => file.name), [
    "第一个作品 [3xwork0000001] [720P 720x1280].mp4",
    "第二个作品 [3xwork0000002] [1080P 1080x1920].mp4",
  ]);
  assert.deepEqual(calls.requests.map((r) => r.url), [cdn, alternate]);
  assert.equal(res.files[0].size, 256);
  assert.equal(res.files[0].req.extra.header.Referer, "https://www.kuaishou.com/");
  assert.deepEqual(calls.navigation, [profileUrl]);
  // 主页用桌面版页面打开，才能拿到分页的作品列表。
  assert.match(calls.open.userAgent, /Chrome/);
  assert.equal(calls.open.width, 1280);
  assert.equal(calls.closed, 1);
  assert.match(calls.logs.join("\n"), /batch-done/);
});

test("主页链接的几种写法都归一到 www.kuaishou.com/profile", async () => {
  for (const link of [
    "https://www.kuaishou.com/profile/3xuser000001?tab=video",
    "https://v.m.chenzhongtech.com/fw/user/3xuser000001",
    "https://m.kuaishou.com/user/3xuser000001/",
  ]) {
    const { calls, resolve } = setup({ execute: () => worksView([workA]) });
    await resolve(link);
    assert.deepEqual(calls.navigation, [profileUrl]);
  }
});

test("主页滚到底之后拿到后面的作品", async () => {
  let reads = 0;
  const { calls, resolve } = setup({
    execute: () => {
      reads += 1;
      return reads <= 1
        ? worksView([workA], { done: false })
        : worksView([workA, workB], { done: true });
    },
  });
  const res = await resolve(profileUrl);
  assert.equal(res.files.length, 2);
  assert.ok(calls.scrolls >= 1);
});

test("批量下载上限生效", async () => {
  const third = { ...workA, id: "3xwork0000003", caption: "第三个作品" };
  const { calls, resolve } = setup({
    execute: () => worksView([workA, workB, third]),
    batchLimit: "2",
  });
  const res = await resolve(profileUrl);
  assert.equal(res.files.length, 2);
  assert.equal(calls.requests.length, 2);
});

test("批量时指定画质缺失会退到较低档，并在文件名里标注", async () => {
  const only720 = {
    id: "3xwork0000001",
    caption: "只有 720P",
    atlas: false,
    variants: [{ tier: 720, width: 720, height: 1280, urls: [cdn] }],
  };
  const both = {
    id: "3xwork0000002",
    caption: "有 720P 和 1080P",
    atlas: false,
    variants: [
      { tier: 1080, width: 1080, height: 1920, urls: [alternate] },
      { tier: 720, width: 720, height: 1280, urls: [cdn] },
    ],
  };
  const { calls, resolve } = setup({ execute: () => worksView([only720, both]), quality: "1080" });
  const res = await resolve(profileUrl);
  assert.deepEqual(res.files.map((file) => file.name), [
    "只有 720P [3xwork0000001] [降档 720P 720x1280].mp4",
    "有 720P 和 1080P [3xwork0000002] [1080P 1080x1920].mp4",
  ]);
  assert.deepEqual(calls.requests.map((r) => r.url), [cdn, alternate]);
});

test("主页里的图集和坏地址被跳过，只留下能下载的视频", async () => {
  const atlas = { id: "3xwork0000003", caption: "图集作品", atlas: true, variants: [] };
  const { resolve } = setup({
    execute: () => worksView([workA, atlas, workB]),
    fetch: (url) => (url === cdn ? new Response("bad") : mediaResponse()),
  });
  const res = await resolve(profileUrl);
  assert.deepEqual(res.files.map((file) => file.name), [
    "第二个作品 [3xwork0000002] [1080P 1080x1920].mp4",
  ]);
});

test("主页读不到作品时给出提示并写诊断日志", async () => {
  const { calls, resolve } = setup({
    execute: () => ({ href: profileUrl, done: true, userName: "", works: [] }),
  });
  await assert.rejects(resolve(profileUrl), /没有读到这个主页的作品列表/);
  assert.match(calls.logs.join("\n"), /no-works/);
  assert.equal(calls.closed, 1);
  assert.deepEqual(calls.requests, []);
});

test("页面脚本收集主页作品，并在 pcursor 为 no_more 时标记翻完", async () => {
  const payloads = [
    {
      data: {
        visionProfilePhotoList: {
          pcursor: "page-2",
          feeds: [{
            photo: { id: "3xwork0000001", caption: "第一个作品", photoUrl: "//txmov2.a.kwimgs.com/upic/1.mp4" },
          }],
        },
      },
    },
    {
      data: {
        visionProfilePhotoList: {
          pcursor: "no_more",
          feeds: [{ photo: { id: "3xwork0000002", caption: "第二个作品", photoUrl: cdn } }],
        },
        visionProfile: { userProfile: { profile: { user_name: "测试作者" } } },
      },
    },
  ];
  const { page } = await openPage(profileUrl, (target) => {
    target.fetch = async (url) => {
      const payload = payloads.shift();
      return { ok: true, url, clone: () => ({ json: async () => payload }) };
    };
  });

  await page.fetch("https://www.kuaishou.com/rest/v/profile/feed", { method: "POST" });
  await new Promise(setImmediate);
  let works = JSON.parse(JSON.stringify(page.__gopeedKuaishouWorks()));
  assert.equal(works.done, false);
  assert.deepEqual(works.works.map((work) => work.id), ["3xwork0000001"]);
  assert.deepEqual(works.works[0].variants[0].urls, ["https://txmov2.a.kwimgs.com/upic/1.mp4"]);

  await page.fetch("https://www.kuaishou.com/graphql", { method: "POST" });
  await new Promise(setImmediate);
  works = JSON.parse(JSON.stringify(page.__gopeedKuaishouWorks()));
  assert.equal(works.done, true);
  assert.equal(works.userName, "测试作者");
  assert.deepEqual(works.works.map((work) => work.id), ["3xwork0000001", "3xwork0000002"]);
});
