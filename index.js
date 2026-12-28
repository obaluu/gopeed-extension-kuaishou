(function () {
  const mobileHost = "v.m.chenzhongtech.com";
  const mobileUserAgent =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 " +
    "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
  const desktopUserAgent =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Chrome/126.0.0.0 Safari/537.36";
  const pageReferer = "https://www.kuaishou.com/";
  const redirects = new Set([301, 302, 303, 307, 308]);
  // /fw/photo/<id>、/fw/long-video/<id>、/short-video/<id>
  const photoPath = /^\/(?:fw\/)?(?:photo|long-video|short-video)\/([A-Za-z0-9_-]{6,64})\/?$/;
  // 作者主页：/profile/<用户编号>、/fw/user/<用户编号>、/user/<用户编号>
  const profilePath = /^\/(?:fw\/)?(?:profile|user)\/([A-Za-z0-9_-]{4,64})\/?$/;
  // 分享入口页：v.kuaishou.com/<码>、www.kuaishou.com/f/<码>、www.gifshow.com/s/<码>
  const entryPath = /^\/(?:(?:f|s)\/)?[A-Za-z0-9_-]{3,64}\/?$/;
  const reservedSegments = new Set(["profile", "user", "fw", "photo", "short-video", "long-video", "graphql", "rest"]);
  const mediaHost =
    /(?:^|\.)(?:kwaicdn\.com|kwimgs\.com|yximgs\.com|gifshow\.com|kuaishou\.com|chenzhongtech\.com|ksapisrv\.com|kwai\.net)$/i;

  function secureUrl(value, base) {
    try {
      const url = new URL(value, base);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port) {
        return url;
      }
    } catch (_) {
      // 无效链接与不支持的链接使用同一条提示。
    }
    return null;
  }

  function isPageHost(host) {
    const lower = host.toLowerCase();
    return lower === "kuaishou.com" || lower.endsWith(".kuaishou.com") ||
      lower === "chenzhongtech.com" || lower.endsWith(".chenzhongtech.com") ||
      lower === "gifshow.com" || lower.endsWith(".gifshow.com");
  }

  function parsePageLink(value, base) {
    const url = secureUrl(value, base);
    if (!url || !isPageHost(url.hostname)) return null;

    const photo = photoPath.exec(url.pathname);
    if (photo) return { id: photo[1] };

    const profile = profilePath.exec(url.pathname);
    if (profile) return { user: profile[1] };

    // 入口页只保留来源与路径，分享跟踪参数在发出请求前去掉。
    if (entryPath.test(url.pathname)) {
      const segment = url.pathname.split("/").filter(Boolean).pop().toLowerCase();
      if (!reservedSegments.has(segment)) return { open: url.origin + url.pathname };
    }
    return null;
  }

  function photoPageUrl(id) {
    return "https://" + mobileHost + "/fw/photo/" + id;
  }

  function profilePageUrl(user) {
    return "https://www.kuaishou.com/profile/" + user;
  }

  function idFromUrl(value) {
    try {
      const url = new URL(value);
      const match = photoPath.exec(url.pathname);
      return match ? match[1] : null;
    } catch (_) {
      return null;
    }
  }

  // 只用于日志：去掉查询参数与片段，避免把分享参数写进日志。
  function safeLocation(value) {
    try {
      const url = new URL(value);
      return url.origin + url.pathname;
    } catch (_) {
      return "";
    }
  }

  function hostOf(value) {
    try {
      return new URL(value).hostname;
    } catch (_) {
      return "";
    }
  }

  // 在扩展自己的 WebView 文档里运行，负责把页面数据收敛成可下载的地址列表。
  function pageHarness() {
    if (window.__gopeedKuaishouRead) return;
    let captured = null;
    const works = new Map();
    const seenPhotos = new WeakSet();
    let cursorDone = false;
    let authorName = "";

    function text(value) {
      return typeof value === "string" ? value.trim() : "";
    }

    function parseObject(value) {
      if (!value) return null;
      if (typeof value === "string") {
        try {
          const parsed = JSON.parse(value);
          return parsed && typeof parsed === "object" ? parsed : null;
        } catch (_) {
          return null;
        }
      }
      return typeof value === "object" ? value : null;
    }

    function hostOf(value) {
      const match = /^(?:https?:)?\/\/([^/?#]+)/i.exec(String(value || ""));
      return match ? match[1].toLowerCase() : "";
    }

    // 快手的媒体地址在页面数据里常写成协议相对地址（//host/path），补上 https:。
    function cleanUrl(value) {
      if (typeof value !== "string") return "";
      let url = value.trim();
      if (!url) return "";
      if (url.indexOf("//") === 0) url = "https:" + url;
      if (!/^https?:\/\//i.test(url)) return "";
      if (/\.m3u8(?:$|\?)/i.test(url)) return "";
      return url;
    }

    function normalize(photo) {
      const result = {
        id: "",
        caption: "",
        atlas: false,
        variants: [],
        probe: { keys: [], hosts: [], fields: [] },
      };
      if (!photo || typeof photo !== "object") return result;
      result.id = text(photo.photoId) || text(photo.id);
      result.caption = text(photo.caption);
      result.probe.keys = Object.keys(photo).slice(0, 40);

      function pushUrl(list, value, depth) {
        if (!list || list.length >= 6 || value === null || value === undefined || depth > 3) return;
        if (typeof value === "string") {
          const url = cleanUrl(value);
          if (!url) return;
          if (result.probe.hosts.length < 12) result.probe.hosts.push(hostOf(url));
          list.push(url);
          return;
        }
        if (Array.isArray(value)) {
          for (const item of value.slice(0, 6)) pushUrl(list, item, depth + 1);
          return;
        }
        if (typeof value === "object") {
          for (const field of ["url", "urlList", "urls", "backupUrl", "backupUrls", "src"]) {
            pushUrl(list, value[field], depth + 1);
          }
        }
      }

      function add(urls, meta, hevc) {
        if (!urls.length || result.variants.length >= 24) return;
        const width = Number(meta && meta.width) || 0;
        const height = Number(meta && meta.height) || 0;
        const describe = [text(meta && meta.qualityType), text(meta && meta.qualityLabel),
          text(meta && meta.comment), text(meta && meta.codecs)].join(" ");
        const gear = /(\d{3,4})/.exec(describe);
        let tier = gear ? Number(gear[1]) : 0;
        if (!tier && width > 0 && height > 0) tier = Math.min(width, height);
        if (tier > 4320) tier = 0;
        result.variants.push({
          urls: urls.slice(0, 6),
          width: width,
          height: height,
          tier: tier,
          bitrate: Number(meta && (meta.avgBitrate || meta.maxBitrate || meta.bitrate)) || 0,
          h264: !hevc && !/hevc|hvc1|hev1|h\.?265/i.test(describe),
        });
      }

      function readManifest(manifest, hevc, field) {
        const value = parseObject(manifest);
        if (!value) return;
        const sets = Array.isArray(value.adaptationSet) ? value.adaptationSet : [];
        if (sets.length && result.probe.fields.length < 8) result.probe.fields.push(field);
        for (const set of sets.slice(0, 8)) {
          const reps = set && Array.isArray(set.representation) ? set.representation : [];
          for (const rep of reps.slice(0, 16)) {
            if (!rep || typeof rep !== "object") continue;
            const urls = [];
            pushUrl(urls, rep.url, 0);
            pushUrl(urls, rep.backupUrl, 0);
            pushUrl(urls, rep.backupUrls, 0);
            add(urls, rep, hevc);
          }
        }
      }

      // 新版把多档地址放在 videoResource 里：{ h264: { adaptationSet: [...] }, hevc: {...} }。
      function readResource(resource) {
        const value = parseObject(resource);
        if (!value) return;
        if (Array.isArray(value.adaptationSet)) {
          readManifest(value, false, "videoResource");
          return;
        }
        readManifest(value.h264, false, "videoResource.h264");
        readManifest(value.avc, false, "videoResource.avc");
        readManifest(value.avc1, false, "videoResource.avc1");
        readManifest(value.hevc, true, "videoResource.hevc");
        readManifest(value.h265, true, "videoResource.h265");
      }

      readResource(photo.videoResource);
      readManifest(photo.manifest, false, "manifest");
      readManifest(photo.manifestH265, true, "manifestH265");

      const main = [];
      pushUrl(main, photo.mainMvUrls, 0);
      pushUrl(main, photo.photoUrl, 0);
      pushUrl(main, photo.photoUrls, 0);
      if (main.length) add(main, { width: photo.width, height: photo.height }, false);

      const hevcMain = [];
      pushUrl(hevcMain, photo.mainMvUrlsH265, 0);
      pushUrl(hevcMain, photo.photoH265Url, 0);
      if (hevcMain.length) add(hevcMain, { width: photo.width, height: photo.height }, true);

      // 图集（图文）没有视频地址，只有 ext_params.atlas，交给外层区分提示。
      const extParams = parseObject(photo.ext_params);
      if (!result.variants.length && extParams && extParams.atlas) result.atlas = true;
      return result;
    }

    // 页面结构会变，所以按「有 photo 字段」和「像个作品对象」两个特征做有上限的广度扫描。
    function collect(root, source, into, seen, maxDepth) {
      const queue = [{ value: root, depth: 0 }];
      let visited = 0;
      while (queue.length && visited < 600 && into.length < 8) {
        const current = queue.shift();
        visited++;
        const value = current.value;
        if (!value || typeof value !== "object" || current.depth > maxDepth) continue;
        if (Array.isArray(value)) {
          for (const child of value.slice(0, 10)) queue.push({ value: child, depth: current.depth + 1 });
          continue;
        }
        const photo = parseObject(value.photo);
        if (photo) remember(photo, source);
        if ((value.manifest || value.mainMvUrls || value.videoResource || value.photoUrl || value.photoUrls) &&
            !value.adaptationSet) {
          remember(value, source);
        }
        for (const key of Object.keys(value).slice(0, 30)) {
          const child = value[key];
          if (child && typeof child === "object") queue.push({ value: child, depth: current.depth + 1 });
        }
      }

      function remember(photo, origin) {
        if (seen.has(photo) || into.length >= 8) return;
        seen.add(photo);
        into.push({ source: origin, photo: photo });
      }
    }

    function addWork(photo) {
      if (!photo || typeof photo !== "object" || works.size >= 200) return;
      if (seenPhotos.has(photo)) return;
      seenPhotos.add(photo);
      const playback = normalize(photo);
      const key = playback.id || "anon-" + works.size;
      const previous = works.get(key);
      if (!previous || (!previous.variants.length && playback.variants.length)) {
        works.set(key, playback);
      }
    }

    // 主页的作品列表走 GraphQL（visionProfilePhotoList）或 REST（/rest/v/profile/feed），
    // 两者的响应里都带 feeds[].photo 与 pcursor，这里统一扫描收集。
    function scanPayload(payload) {
      const queue = [{ value: payload, depth: 0 }];
      let visited = 0;
      while (queue.length && visited < 800) {
        const current = queue.shift();
        visited++;
        const value = current.value;
        if (!value || typeof value !== "object" || current.depth > 5) continue;
        if (Array.isArray(value)) {
          for (const item of value.slice(0, 40)) queue.push({ value: item, depth: current.depth + 1 });
          continue;
        }
        if (typeof value.pcursor === "string") {
          if (value.pcursor.toLowerCase() === "no_more") cursorDone = true;
        }
        const profile = value.userProfile && value.userProfile.profile;
        if (profile && typeof profile.user_name === "string" && !authorName) {
          authorName = profile.user_name.trim();
        }
        const photo = parseObject(value.photo);
        if (photo && (photo.manifest || photo.mainMvUrls || photo.videoResource ||
            photo.photoUrl || photo.photoUrls)) {
          addWork(photo);
        } else if ((value.manifest || value.mainMvUrls || value.videoResource || value.photoUrl) &&
            (value.id || value.photoId)) {
          addWork(value);
        }
        for (const key of Object.keys(value).slice(0, 40)) {
          const child = value[key];
          if (child && typeof child === "object") queue.push({ value: child, depth: current.depth + 1 });
        }
      }
    }

    function handlePayload(payload) {
      try {
        const detail = payload && payload.data && payload.data.visionVideoDetail;
        if (!captured && detail && detail.photo && typeof detail.photo === "object") {
          captured = normalize(detail.photo);
        }
      } catch (_) {}
      try {
        scanPayload(payload);
      } catch (_) {}
    }

    function isPageHost(host) {
      const lower = String(host || "").toLowerCase();
      return lower === "kuaishou.com" || lower.endsWith(".kuaishou.com") ||
        lower === "chenzhongtech.com" || lower.endsWith(".chenzhongtech.com") ||
        lower === "gifshow.com" || lower.endsWith(".gifshow.com");
    }

    function isDataRequest(address) {
      try {
        const target = new URL(address, location.href);
        return target.protocol === "https:" && !target.username && !target.password &&
          !target.port && isPageHost(target.hostname) &&
          /^\/(?:graphql|rest\/)/i.test(target.pathname);
      } catch (_) {
        return false;
      }
    }

    if (typeof window.fetch === "function") {
      const originalFetch = window.fetch;
      window.fetch = function () {
        return originalFetch.apply(this, arguments).then(function (response) {
          try {
            if (response && response.ok && isDataRequest(response.url)) {
              response.clone().json().then(handlePayload, function () {});
            }
          } catch (_) {}
          return response;
        });
      };
    }

    if (typeof XMLHttpRequest === "function") {
      const requestUrls = new WeakMap();
      const originalOpen = XMLHttpRequest.prototype.open;
      const originalSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function () {
        requestUrls.set(this, arguments[1]);
        return originalOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        if (isDataRequest(requestUrls.get(this))) {
          this.addEventListener("load", function () {
            try {
              if (this.status !== 200 || !isDataRequest(this.responseURL)) return;
              handlePayload(this.responseType === "json" ? this.response : JSON.parse(this.responseText));
            } catch (_) {}
          }, { once: true });
        }
        return originalSend.apply(this, arguments);
      };
    }

    window.__gopeedKuaishouRead = function (expectedId) {
      const result = { href: String(location.href || ""), playback: null, debug: null };
      const candidates = [];
      const seen = new Set();
      if (captured) candidates.push({ source: "graphql", playback: captured });
      collect(parseObject(window.INIT_STATE), "init_state", candidates, seen, 4);
      const apollo = parseObject(window.__APOLLO_STATE__);
      if (apollo) collect(apollo.defaultClient || apollo, "apollo", candidates, seen, 3);

      const probes = [];
      let best = null;
      let bestScore = -1;
      for (const candidate of candidates.slice(0, 10)) {
        const playback = candidate.playback || normalize(candidate.photo);
        if (probes.length < 4) {
          probes.push({
            source: candidate.source,
            id: playback.id,
            variants: playback.variants.length,
            atlas: playback.atlas,
            fields: playback.probe.fields,
            keys: playback.probe.keys.slice(0, 24),
            hosts: playback.probe.hosts.slice(0, 8),
          });
        }
        let score = playback.variants.length ? 100 + playback.variants.length : 0;
        if (expectedId && playback.id === expectedId) score += 1000;
        if (playback.caption) score += 1;
        if (score > bestScore) {
          bestScore = score;
          best = { playback: playback, source: candidate.source };
        }
      }

      result.debug = {
        captured: Boolean(captured),
        hasInitState: Boolean(window.INIT_STATE),
        hasApolloState: Boolean(window.__APOLLO_STATE__),
        candidates: candidates.length,
        probes: probes,
      };
      if (best) {
        result.debug.source = best.source;
        result.playback = {
          id: best.playback.id,
          caption: best.playback.caption,
          atlas: best.playback.atlas,
          variants: best.playback.variants,
          source: best.source,
        };
      }
      return result;
    };

    window.__gopeedKuaishouWorks = function () {
      // 首屏作品也可能只在服务端渲染的数据里，没收到分页响应时退回去扫一遍。
      if (!works.size) {
        const seen = new Set();
        const found = [];
        collect(parseObject(window.INIT_STATE), "init_state", found, seen, 4);
        const apollo = parseObject(window.__APOLLO_STATE__);
        if (apollo) collect(apollo.defaultClient || apollo, "apollo", found, seen, 3);
        for (const item of found) addWork(item.photo);
      }
      const list = [];
      for (const playback of works.values()) {
        list.push({
          id: playback.id,
          caption: playback.caption,
          atlas: playback.atlas,
          variants: playback.variants,
        });
      }
      return {
        href: String(location.href || ""),
        done: cursorDone,
        userName: authorName,
        works: list.slice(0, 200),
      };
    };
  }

  // 在页面里执行：只把标题和播放地址带回扩展。
  function pageReader(expectedId) {
    if (typeof window.__gopeedKuaishouRead !== "function") return null;
    return window.__gopeedKuaishouRead(expectedId);
  }

  // 在页面里执行：读已经收集到的作品列表。
  function worksReader() {
    if (typeof window.__gopeedKuaishouWorks !== "function") return null;
    return window.__gopeedKuaishouWorks();
  }

  // 在页面里执行：滚到底触发主页的分页加载。
  function scrollStep() {
    const doc = document.scrollingElement || document.documentElement || document.body;
    if (!doc) return 0;
    const height = doc.scrollHeight || 0;
    window.scrollTo(0, height);
    doc.scrollTop = height;
    if (document.body) document.body.scrollTop = height;
    try {
      window.dispatchEvent(new Event("scroll"));
    } catch (_) {}
    return height;
  }

  function logDiagnostics(details) {
    try {
      if (!gopeed.logger || typeof gopeed.logger.warn !== "function") return;
      gopeed.logger.warn("快手解析诊断 " + JSON.stringify(details));
    } catch (_) {}
  }

  async function waitForPlayback(page, expectedId, deadline) {
    let last = null;
    for (let attempt = 0; attempt < 16; attempt++) {
      let view = null;
      try {
        view = await page.execute(pageReader, expectedId || "");
      } catch (_) {
        // 页面还在切换文档时继续等一下。
      }
      if (view && typeof view === "object") {
        last = view;
        const playback = view.playback;
        if (playback && (!expectedId || !playback.id || playback.id === expectedId)) return view;
      }
      if (deadline - Date.now() < 4000) break;
      await new Promise((resolve) => setTimeout(resolve, 450));
    }
    return last;
  }

  async function readPlayback(webview, target, deadline) {
    let page;
    let last = null;
    try {
      try {
        page = await webview.open({ headless: true, title: "快手视频下载", userAgent: mobileUserAgent });
      } catch (_) {
        throw new MessageError("内置网页打不开，请更新 Gopeed 后重试。");
      }
      await page.addInitScript("(" + pageHarness.toString() + ")()");

      let next = target.id ? photoPageUrl(target.id) : target.open;
      for (let round = 0; round < 3; round++) {
        try {
          await page.goto(next, { waitUntil: "domcontentloaded", timeoutMs: 15000 });
        } catch (_) {
          // 加载超时也继续读取已经渲染出来的内容。
        }
        const expected = target.id || idFromUrl(next) || "";
        const view = await waitForPlayback(page, expected, deadline);
        if (view) last = view;
        if (view && view.playback) return view;
        const landed = idFromUrl(view && view.href);
        if (landed && next !== photoPageUrl(landed)) {
          next = photoPageUrl(landed);
          continue;
        }
        break;
      }
    } finally {
      if (page) {
        try { await page.close(); } catch (_) {}
      }
    }
    logDiagnostics({
      reason: "no-playback",
      page: safeLocation(last && last.href),
      debug: (last && last.debug) || null,
    });
    throw new MessageError("没有读到这条公开作品。请确认链接有效，且作品在未登录时也能播放（诊断信息已写入扩展日志）。");
  }

  // 打开作者主页并向下滚动，直到收集够 limit 个作品、翻完、或超时。
  async function readWorks(webview, target, deadline, limit) {
    let page;
    let last = null;
    try {
      try {
        page = await webview.open({
          headless: true,
          title: "快手作品批量下载",
          width: 1280,
          height: 900,
          userAgent: desktopUserAgent,
        });
      } catch (_) {
        throw new MessageError("内置网页打不开，请更新 Gopeed 后重试。");
      }
      await page.addInitScript("(" + pageHarness.toString() + ")()");
      try {
        await page.goto(profilePageUrl(target.user), { waitUntil: "domcontentloaded", timeoutMs: 20000 });
      } catch (_) {
        // 加载超时也继续读已经拿到的列表。
      }

      let previous = 0;
      let idle = 0;
      for (let round = 0; round < 30; round++) {
        let view = null;
        try {
          view = await page.execute(worksReader);
        } catch (_) {}
        if (view && typeof view === "object") last = view;
        const count = last && Array.isArray(last.works) ? last.works.length : 0;
        if (count >= limit) break;
        if (last && last.done) break;
        if (count > previous) {
          previous = count;
          idle = 0;
        } else {
          idle += 1;
        }
        if (idle >= (previous ? 4 : 8)) break;
        if (deadline - Date.now() < 20000) break;
        try {
          await page.execute(scrollStep);
        } catch (_) {}
        await new Promise((resolve) => setTimeout(resolve, 900));
      }
    } finally {
      if (page) {
        try { await page.close(); } catch (_) {}
      }
    }
    const works = last && Array.isArray(last.works) ? last.works : [];
    if (!works.length) {
      logDiagnostics({
        reason: "no-works",
        page: safeLocation(last && last.href),
        user: target.user,
        done: Boolean(last && last.done),
      });
      throw new MessageError("没有读到这个主页的作品列表。请确认主页可以公开访问，且作品在未登录时也能看到（诊断信息已写入扩展日志）。");
    }
    return {
      works: works,
      userName: (last && last.userName) || "",
      href: (last && last.href) || "",
    };
  }

  function mediaLink(value, base) {
    let url;
    try {
      url = new URL(value, base);
    } catch (_) {
      return null;
    }
    if (url.username || url.password || url.port) return null;
    if (!mediaHost.test(url.hostname)) return null;
    if (url.protocol === "http:") url.protocol = "https:";
    if (url.protocol !== "https:") return null;
    if (/\.m3u8$/i.test(url.pathname)) return null;
    return url.href;
  }

  async function mediaPrefixIsMp4(stream) {
    if (!stream || typeof stream.getReader !== "function") return false;
    const reader = stream.getReader();
    const prefix = [];
    try {
      while (prefix.length < 12) {
        const { value, done } = await reader.read();
        if (done) return false;
        for (const byte of value.subarray(0, 12 - prefix.length)) prefix.push(byte);
      }
      const boxSize = prefix[0] * 0x1000000 + prefix[1] * 0x10000 + prefix[2] * 0x100 + prefix[3];
      return boxSize >= 12 && String.fromCharCode(...prefix.slice(4, 8)) === "ftyp";
    } finally {
      try { await reader.cancel(); } catch (_) {}
    }
  }

  async function checkMedia(start, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let url = start;
    try {
      for (let hop = 0; hop < 3; hop++) {
        const response = await fetch(url, {
          redirect: "manual",
          credentials: "omit",
          signal: controller.signal,
          headers: { Referer: pageReferer, Range: "bytes=0-63" },
        });
        if (redirects.has(response.status)) {
          const location = response.headers.get("location");
          if (response.body) await response.body.cancel();
          url = location && mediaLink(location, url);
          if (!url) return null;
          continue;
        }
        if ((response.status !== 200 && response.status !== 206) ||
            !await mediaPrefixIsMp4(response.body)) return null;
        const totalLength = response.status === 206
          ? /\/(\d+)$/.exec(response.headers.get("content-range") || "")?.[1]
          : response.headers.get("content-length");
        const bytes = Number(totalLength);
        return { url, size: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0 };
      }
    } catch (_) {
      // 同一档位还有别的官方地址可以尝试。
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    return null;
  }

  function fileTitle(value) {
    if (typeof value !== "string") return "快手视频";
    const safe = value.replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
      .replace(/\s+/g, " ").replace(/^[ .]+|[ .]+$/g, "");
    return [...safe].slice(0, 70).join("").trim() || "快手视频";
  }

  function qualityGroups(variants, dropped) {
    const groups = new Map();
    const seen = new Set();
    for (const v of variants || []) {
      const tier = Number.isInteger(v.tier) && v.tier > 0 && v.tier <= 4320 ? v.tier : 0;
      for (const raw of (v.urls || []).slice(0, 6)) {
        const url = mediaLink(raw);
        if (!url) {
          if (dropped && dropped.length < 8) {
            const host = hostOf(raw);
            if (host) dropped.push(host);
          }
          continue;
        }
        if (seen.has(url)) continue;
        seen.add(url);
        if (!groups.has(tier)) groups.set(tier, []);
        groups.get(tier).push({ ...v, tier, url });
      }
    }
    for (const group of groups.values()) {
      group.sort((a, b) => Number(b.h264) - Number(a.h264) || b.bitrate - a.bitrate);
    }
    return groups;
  }

  function label(tier) {
    return tier ? tier + "P" : "原播放地址（档位未知）";
  }

  // 批量时的档位顺序：选「自动」就全部从高到低；指定档位时先只用该档，
  // 没有该档就退到更低的档，最后才退到未知档位。
  function planTiers(tiers, quality, auto) {
    const wanted = Number(quality);
    if (auto || !wanted) return tiers;
    if (tiers.includes(wanted)) return [wanted];
    const lower = tiers.filter((t) => t > 0 && t < wanted);
    if (lower.length) return lower;
    return tiers.filter((t) => t > 0).concat(tiers.filter((t) => !t));
  }

  // 作者主页：把主页里所有公开作品解析成同一个任务里的多个文件。
  async function resolveWorks(ctx, webview, target, deadline) {
    const limit = Math.min(100, Math.max(1, Number(gopeed.settings?.batchLimit) || 20));
    const quality = gopeed.settings?.quality || "auto";
    const auto = quality === "auto";
    const wanted = Number(quality);

    const list = await readWorks(webview, target, deadline, limit);

    const dropped = [];
    const items = [];
    for (const work of list.works) {
      const groups = qualityGroups(work.variants, dropped);
      if (!groups.size) continue;
      items.push({ work: work, groups: groups, tiers: [...groups.keys()].sort((a, b) => b - a) });
      if (items.length >= limit) break;
    }
    if (!items.length) {
      logDiagnostics({
        reason: "no-video-url",
        page: safeLocation(list.href),
        user: target.user,
        works: list.works.length,
        droppedHosts: dropped,
      });
      throw new MessageError("读到的作品里没有可下载的视频地址（图集或被过滤的地址）。诊断信息已写入扩展日志。");
    }

    const files = [];
    const usedNames = new Set();
    let skipped = 0;

    for (const [index, item] of items.entries()) {
      const remaining = items.length - index;
      const workDeadline = Date.now() +
        Math.min(3000, Math.max(900, Math.floor((deadline - Date.now()) / remaining)));
      let picked = null;
      for (const tier of planTiers(item.tiers, quality, auto)) {
        for (const v of item.groups.get(tier).slice(0, 2)) {
          const timeoutMs = Math.min(2500, workDeadline - Date.now());
          if (timeoutMs < 1) break;
          const media = await checkMedia(v.url, timeoutMs);
          if (media) {
            picked = { tier: tier, v: v, media: media };
            break;
          }
        }
        if (picked || Date.now() >= workDeadline) break;
      }
      if (!picked) {
        skipped += 1;
        continue;
      }

      const top = item.tiers[0];
      const downgraded = auto ? picked.tier < top : Boolean(wanted) && picked.tier !== wanted;
      const marker = downgraded ? (auto ? "自动降档 " : "降档 ") : "";
      const dimensions = picked.v.width && picked.v.height
        ? " " + picked.v.width + "x" + picked.v.height : "";
      const id = item.work.id || "";
      const base = fileTitle(item.work.caption) + (id ? " [" + id + "]" : "") +
        " [" + marker + label(picked.tier) + dimensions + "]";
      let filename = base + ".mp4";
      if (usedNames.has(filename)) {
        let n = 2;
        while (usedNames.has(base + " (" + n + ").mp4")) n += 1;
        filename = base + " (" + n + ").mp4";
      }
      usedNames.add(filename);
      files.push({
        name: filename,
        size: picked.media.size,
        req: {
          url: picked.media.url,
          extra: { header: { Referer: pageReferer } },
        },
      });
    }

    if (!files.length) {
      logDiagnostics({
        reason: "all-candidates-failed",
        page: safeLocation(list.href),
        user: target.user,
        works: items.length,
        skipped: skipped,
      });
      throw new MessageError("所有作品的可下载地址都没通过检查，请稍后重试。");
    }

    ctx.res = {
      name: fileTitle(list.userName || "快手") + " - " + files.length + " 个视频",
      files: files,
    };
    logDiagnostics({
      reason: "batch-done",
      page: safeLocation(list.href),
      user: target.user,
      works: list.works.length,
      files: files.length,
      skipped: skipped,
    });
  }

  gopeed.events.onResolve(async (ctx) => {
    const target = parsePageLink(ctx.req.url);
    if (!target) {
      throw new MessageError("请粘贴一条快手作品链接或作者主页链接，例如 v.kuaishou.com 分享链接、www.kuaishou.com/short-video/… 作品页、www.kuaishou.com/profile/… 作者主页。");
    }
    const webview = gopeed.runtime && gopeed.runtime.webview;
    if (!webview || !webview.isAvailable()) {
      throw new MessageError("需要支持内置网页的 Gopeed 2.0 或更新版本。");
    }

    if (target.user) {
      await resolveWorks(ctx, webview, target, Date.now() + 95000);
      return;
    }

    const deadline = Date.now() + 55000;
    const view = await readPlayback(webview, target, deadline);
    const playback = view.playback || {};
    const id = playback.id || target.id || idFromUrl(view.href) || "";
    const dropped = [];
    const groups = qualityGroups(playback.variants, dropped);
    if (!groups.size) {
      logDiagnostics({
        reason: playback.atlas ? "atlas" : "no-video-url",
        page: safeLocation(view.href),
        id: id,
        source: playback.source || "",
        variants: (playback.variants || []).length,
        droppedHosts: dropped,
        debug: view.debug || null,
      });
      throw new MessageError(playback.atlas
        ? "这条作品是图集，当前扩展只支持公开可播放的单条视频。"
        : "没有读到这条作品的视频地址。请确认作品可以公开播放（诊断信息已写入扩展日志）。");
    }

    const tiers = [...groups.keys()].sort((a, b) => b - a);
    const quality = gopeed.settings?.quality || "auto";
    const auto = quality === "auto";
    const available = tiers.map(label).join("、") || "无";
    const selected = tiers.filter((t) => auto || (t && String(t) === quality));
    if (!auto && !selected.length) {
      throw new MessageError("指定画质不可用。可选档位：" + available + "。请重新选择。");
    }

    // 把剩余时间分给待检查的档位，保证低档位还有机会被尝试。
    for (const [index, tier] of selected.entries()) {
      const remaining = deadline - Date.now();
      const until = Date.now() + Math.floor(remaining / (selected.length - index));
      for (const v of groups.get(tier).slice(0, 4)) {
        const timeoutMs = Math.min(3500, until - Date.now());
        if (timeoutMs < 1) break;
        const media = await checkMedia(v.url, timeoutMs);
        if (!media) continue;
        const downgraded = auto && tier < tiers[0];
        const dimensions = v.width && v.height ? " " + v.width + "x" + v.height : "";
        const suffix = tier || downgraded
          ? " [" + (downgraded ? "自动降档 " : "") + label(tier) + dimensions + "]" : "";
        const tag = id ? " [" + id + "]" : "";
        const filename = fileTitle(playback.caption) + tag + suffix + ".mp4";
        ctx.res = {
          name: filename,
          files: [{
            name: filename,
            size: media.size,
            req: {
              url: media.url,
              extra: { header: { Referer: pageReferer } },
            },
          }],
        };
        return;
      }
    }
    logDiagnostics({
      reason: "all-candidates-failed",
      page: safeLocation(view.href),
      id: id,
      source: playback.source || "",
      tiers: tiers,
      droppedHosts: dropped,
    });
    throw new MessageError(auto
      ? "所有可尝试的画质均失败，请稍后重试。"
      : "指定画质的地址检查失败。页面提供：" + available + "。请重新选择。");
  });
})();
