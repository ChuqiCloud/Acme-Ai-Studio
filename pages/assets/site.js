/* Acme AI Studio download page. Manifest URLs are only used after silent signature verification. */
(function () {
  'use strict';

  const CFG = Object.assign({
    repo: 'ChuqiCloud/Acme-Ai-Studio',
    manifestPath: 'latest/update-manifest.json',
    pinnedPublicKey: 'RURSvqblzksAfDdZIfGGVtFPaEitB+4JsTkYgYKcxcjTfbGvPnphfJ5y',
  }, window.ACME_SITE_CONFIG || {});

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  let toastTimer = null;
  function showToast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }

  window.addEventListener('scroll', () => {
    const nav = $('#topnav');
    if (nav) nav.classList.toggle('scrolled', window.scrollY > 16);
  }, { passive: true });

  let iconUid = 0;
  function escapeAttr(v) {
    return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function renderNodesMarkup(nodes, uid) {
    if (!Array.isArray(nodes)) return '';
    return nodes.map((n) => {
      if (!n || typeof n.tag !== 'string') return '';
      const tag = n.tag.replace(/[^a-zA-Z]/g, '');
      if (!tag || tag === 'script') return '';
      const attrs = Object.entries(n.attrs || {}).map(([k, v]) => {
        if (k === 'xmlns' || k === 'xmlns:xlink') return '';
        const key = k.replace(/[^a-zA-Z0-9:-]/g, '');
        let val = String(v).replace(/url\(#([^)]+)\)/g, (_m, id) => 'url(#' + uid + '-' + id + ')');
        if (key === 'id') val = uid + '-' + val;
        return ' ' + key + '="' + escapeAttr(val) + '"';
      }).join('');
      return '<' + tag + attrs + '>' + renderNodesMarkup(n.children, uid) + '</' + tag + '>';
    }).join('');
  }

  (function renderBrands() {
    const box = $('#brandConstellation');
    const list = window.AcmeBrandIcons;
    if (!box || !Array.isArray(list)) return;
    box.innerHTML = list.map((b) => {
      const mono = b.icon.source && /:(openai|xai|flux)\.svg$/.test(b.icon.source);
      const fill = mono ? ' fill="#14171c"' : '';
      return '<div class="brand-item" title="' + escapeAttr(b.label) + '">' +
        '<svg width="22" height="22" viewBox="' + escapeAttr(b.icon.viewBox) + '"' + fill + ' xmlns="http://www.w3.org/2000/svg">' +
        renderNodesMarkup(b.icon.nodes, 'w' + (++iconUid)) + '</svg>' +
        '<span>' + escapeAttr(b.label) + '</span></div>';
    }).join('');
  })();

  const ua = navigator.userAgent || '';
  let detectedPlatform = 'windows';
  if (/Android/i.test(ua)) detectedPlatform = 'android';
  else if (/iPhone|iPad|iPod/i.test(ua)) detectedPlatform = 'other';
  else if (/Win/i.test(ua)) detectedPlatform = 'windows';
  else if (/Mac|Linux/i.test(ua)) detectedPlatform = 'other';

  const query = new URLSearchParams(window.location.search);
  if (query.get('platform') === 'android' || query.get('platform') === 'windows') {
    detectedPlatform = query.get('platform');
  }

  let activePlatform = detectedPlatform === 'android' ? 'android' : 'windows';
  let activeRoute = query.get('route') || 'official';

  const state = {
    verified: false,
    manifest: null,
    artifacts: { windows: null, android: null },
    tag: 'v0.2.5-preview.5',
  };

  function formatBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '—';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function fileNameFromUrl(u) {
    try {
      const clean = String(u).split('?')[0];
      return decodeURIComponent(clean.substring(clean.lastIndexOf('/') + 1));
    } catch (e) {
      return '';
    }
  }

  function mirrorUrl(route, officialUrl) {
    if (route === 'mirror1') return 'https://ghfast.top/' + officialUrl;
    if (route === 'mirror2') return 'https://gh-proxy.com/' + officialUrl;
    return officialUrl;
  }

  function getArtifactUrl(platform, route) {
    const art = state.artifacts[platform];
    const r = route || activeRoute;
    if (art && art.url) return mirrorUrl(r, art.url);
    const tag = state.tag || 'v0.2.5-preview.5';
    const ver = tag.replace(/^v/, '').replace(/-preview\..*$/, '');
    const fallback = platform === 'android'
      ? 'https://github.com/' + CFG.repo + '/releases/download/' + tag + '/AcmeAIStudio_' + ver + '_android.apk'
      : 'https://github.com/' + CFG.repo + '/releases/download/' + tag + '/AcmeAIStudio_' + ver + '_windows-x86_64-setup.exe';
    return mirrorUrl(r, fallback);
  }

  function displayVersion(art) {
    const m = state.manifest;
    const fallbackVer = String(state.tag).replace(/^v/, '').replace(/-preview\..*$/, '');
    const base = (art && art.version) || (m && m.version) || fallbackVer;
    const pre = m && m.release_tag ? (m.release_tag.match(/-preview\.\d+$/) || [''])[0] : '';
    return base + (pre && base.indexOf(pre) === -1 ? pre : '');
  }

  const WIN_SVG = '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M3 5.5l7.5-1v7H3zM11.5 4.3L21 3v8.5h-9.5zM3 12.5h7.5v7L3 18.5zM11.5 12.5H21V21l-9.5-1.3z"/></svg>';
  const AND_SVG = '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M7.2 16.5h9.6v-7H7.2v7zM18 8a.9.9 0 0 1 .9.9v4.6a.9.9 0 0 1-1.8 0V8.9A.9.9 0 0 1 18 8zm-12 0a.9.9 0 0 1 .9.9v4.6a.9.9 0 0 1-1.8 0V8.9A.9.9 0 0 1 6 8zm9.6-1.6l1.1-1.1a.3.3 0 0 0-.4-.4l-1.2 1.2a6 6 0 0 0-5.8 0L8.1 4.9a.3.3 0 0 0-.4.4l1.1 1.1A5.5 5.5 0 0 0 6 11.2h9.9a5.5 5.5 0 0 0-2.3-4.8z"/></svg>';

  function renderReleaseInfo() {
    const tag = state.tag;
    if ($('#heroVersionTag')) $('#heroVersionTag').textContent = tag;

    const meta = $('#releaseMeta');
    if (meta) {
      const m = state.manifest;
      const pub = m && m.pub_date ? new Date(m.pub_date).toLocaleDateString('zh-CN') : '';
      meta.textContent = '当前版本 ' + tag + (pub ? ' · 发布于 ' + pub : '');
    }

    const win = state.artifacts.windows;
    const and = state.artifacts.android;
    if ($('#winVersionText')) $('#winVersionText').textContent = displayVersion(win);
    if ($('#winSizeText')) $('#winSizeText').textContent = win ? formatBytes(win.size) : '—';
    if ($('#androidVersionText')) $('#androidVersionText').textContent = displayVersion(and);
    if ($('#androidSizeText')) $('#androidSizeText').textContent = and ? formatBytes(and.size) : '—';

    updatePlatformButtons();
    renderQrCode();
  }

  function updatePlatformButtons() {
    $$('[data-platform-tab]').forEach((tab) => {
      const on = tab.dataset.platformTab === activePlatform;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
    });

    if ($('#winCard')) $('#winCard').classList.toggle('featured', activePlatform === 'windows');
    if ($('#androidCard')) $('#androidCard').classList.toggle('featured', activePlatform === 'android');

    const btn = $('#primaryDownloadBtn');
    if (btn) {
      btn.href = getArtifactUrl(activePlatform, activeRoute);
      btn.setAttribute('target', '_blank');
      btn.setAttribute('rel', 'noopener');
    }
    if ($('#primaryDlIcon')) $('#primaryDlIcon').innerHTML = activePlatform === 'android' ? AND_SVG : WIN_SVG;
    if ($('#primaryBtnTitle')) $('#primaryBtnTitle').textContent = activePlatform === 'android' ? '下载 Android 版' : '下载 Windows 版';
    const art = state.artifacts[activePlatform];
    const routeLabel = activeRoute === 'official' ? 'GitHub 直连' : activeRoute === 'mirror1' ? '加速线路 1' : '加速线路 2';
    if ($('#primaryBtnSub')) {
      $('#primaryBtnSub').textContent = displayVersion(art) + (art ? ' · ' + formatBytes(art.size) : '') + ' · ' + routeLabel;
    }

    if ($('#winDownloadBtn')) { $('#winDownloadBtn').href = getArtifactUrl('windows', activeRoute); $('#winDownloadBtn').setAttribute('target', '_blank'); $('#winDownloadBtn').setAttribute('rel', 'noopener'); }
    if ($('#androidDownloadBtn')) { $('#androidDownloadBtn').href = getArtifactUrl('android', activeRoute); $('#androidDownloadBtn').setAttribute('target', '_blank'); $('#androidDownloadBtn').setAttribute('rel', 'noopener'); }

    if ($('#activeFileHint')) {
      const hint = $('#activeFileHint');
      hint.textContent = art ? fileNameFromUrl(art.url) : (activePlatform === 'android' ? 'AcmeAIStudio_android.apk' : 'AcmeAIStudio_windows-x86_64-setup.exe');
    }

    $$('.route-chip').forEach((chip) => {
      const on = chip.dataset.route === activeRoute;
      chip.classList.toggle('active', on);
      chip.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }

  async function loadManifest() {
    const base = window.location.href.split(/[?#]/)[0].replace(/[^/]*$/, '');
    const manifestUrl = base + CFG.manifestPath;
    try {
      const sep = manifestUrl.includes('?') ? '&' : '?';
      const [mRes, sRes] = await Promise.all([
        fetch(manifestUrl + sep + '_cb=' + Date.now(), { cache: 'no-store' }),
        fetch(manifestUrl + '.minisig' + sep + '_cb=' + Date.now(), { cache: 'no-store' }),
      ]);
      if (!mRes.ok || !sRes.ok) throw new Error('HTTP ' + mRes.status + '/' + sRes.status);
      const mText = await mRes.text();
      const sText = await sRes.text();
      if (!window.AcmeMinisign) throw new Error('Verifier missing');
      const result = window.AcmeMinisign.verify(mText, sText, CFG.pinnedPublicKey);
      if (!result.ok) {
        console.warn('Manifest signature check failed; keeping release-page fallback links.');
        renderReleaseInfo();
        return;
      }
      state.verified = true;
      state.manifest = result.manifest;
      if (result.manifest.release_tag) state.tag = result.manifest.release_tag;
      const plats = result.manifest.platforms || {};
      if (plats['windows-x86_64']) state.artifacts.windows = Object.assign({ version: result.manifest.version }, plats['windows-x86_64']);
      if (plats['mobile-android']) state.artifacts.android = Object.assign({ version: result.manifest.version }, plats['mobile-android']);
      renderReleaseInfo();
    } catch (err) {
      renderReleaseInfo();
    }
  }

  $$('[data-platform-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      activePlatform = tab.dataset.platformTab === 'android' ? 'android' : 'windows';
      updatePlatformButtons();
    });
  });

  $$('.route-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      activeRoute = chip.dataset.route || 'official';
      updatePlatformButtons();
      renderQrCode();
    });
  });

  function probeRoutes() {
    const probes = {
      official: 'https://github.com/' + CFG.repo + '/releases/latest',
      mirror1: 'https://ghfast.top/',
      mirror2: 'https://gh-proxy.com/',
    };
    Object.entries(probes).forEach(([key, url]) => {
      const el = $('[data-ping="' + key + '"]');
      if (!el) return;
      const start = performance.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4500);
      fetch(url, { method: 'HEAD', mode: 'no-cors', cache: 'no-store', signal: ctrl.signal })
        .then(() => {
          clearTimeout(timer);
          const ms = Math.round(performance.now() - start);
          el.textContent = ms + ' ms';
          el.className = 'route-ping ' + (ms < 800 ? 'fast' : ms < 2000 ? 'mid' : 'slow');
        })
        .catch(() => {
          clearTimeout(timer);
          el.textContent = '超时';
          el.className = 'route-ping slow';
        });
    });
  }
  setTimeout(probeRoutes, 800);

  if ($('#copyPrimaryBtn')) {
    $('#copyPrimaryBtn').addEventListener('click', async () => {
      const ok = await copyText(getArtifactUrl(activePlatform, activeRoute));
      showToast(ok ? '下载链接已复制' : '复制失败，请手动复制');
    });
  }

  $$('[data-copy-platform]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = btn.dataset.copyPlatform === 'android' ? 'android' : 'windows';
      const ok = await copyText(getArtifactUrl(p, activeRoute));
      showToast(ok ? '下载链接已复制' : '复制失败，请手动复制');
    });
  });

  $$('[data-open-platform]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.openPlatform === 'android' ? 'android' : 'windows';
      const r = btn.dataset.mirror || 'official';
      window.open(getArtifactUrl(p, r), '_blank', 'noopener');
    });
  });

  let qrMode = 'apk';
  $$('.qr-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      qrMode = tab.dataset.qrMode || 'apk';
      $$('.qr-tab').forEach((t) => t.classList.toggle('active', t === tab));
      renderQrCode();
    });
  });

  function renderQrCode() {
    const box = $('#qrCodeBox');
    const hint = $('#qrHintText');
    if (!box || !window.AcmeQR) return;
    try {
      const target = qrMode === 'site' ? window.location.origin + window.location.pathname : getArtifactUrl('android', activeRoute);
      box.innerHTML = window.AcmeQR.renderSvg(target, '#14171c', '#ffffff', 2);
      if (hint) {
        hint.textContent = qrMode === 'site'
          ? '用手机浏览器扫码打开本页。'
          : '扫码下载安卓安装包（当前使用「' + (activeRoute === 'official' ? 'GitHub 直连' : activeRoute === 'mirror1' ? '加速线路 1' : '加速线路 2') + '」）。';
      }
    } catch (e) {
      box.textContent = '二维码生成失败';
    }
  }

  (function initHeroStage() {
    const root = $('#heroStage');
    if (!root) return;
    const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    const typeEl = $('#ltTypeText');
    const tool1 = $('#ltTool1');
    const tool2 = $('#ltTool2');
    const ltConfirm = $('#ltConfirm');
    const ltDoneSub = $('#ltDoneSub');
    const ltShotCount = $('#ltShotCount');
    const ltBoardFootText = $('#ltBoardFootText');
    const island = $('#phIsland');
    const islandText = island ? $('.ph-island-text', island) : null;
    const p2p = $('#phP2p');
    const sheet = $('#phSheet');
    const sheetTitle = $('#phSheetTitle');
    const sheetSub = $('#phSheetSub');
    const sheetPrice = $('#phPrice');
    const phYes = $('#phYesBtn');
    const phYesLabel = $('#phYesLabel');
    const phFinger = $('#phFinger');
    const phSyncText = $('#phSyncText');
    const phSyncPct = $('#phSyncPct');
    const phTrackBar = $('#phTrackBar');
    const phSyncBar = $('.ph-syncbar', root);
    const arcSvg = $('.st-link-svg', root);
    const caps = $$('.cap-step', root);
    const shotCards = $$('.sb-card', root);
    const mirrorCards = $$('.ph-thumb', root);

    // Clone SVG artwork into phone thumbnails once (rewriting gradient ids so mirrors never collide)
    shotCards.slice(0, 4).forEach((card, idx) => {
      const art = $('.sb-art', card);
      const target = $('.ph-mirror-art', mirrorCards[idx]);
      if (art && target) {
        const prefix = 'm' + idx + '_';
        const html = art.innerHTML.replace(/id="([^"]+)"/g, 'id="' + prefix + '$1"').replace(/url\(#([^)]+)\)/g, 'url(#' + prefix + '$1)');
        target.innerHTML = html;
      }
    });

    const FULL_TEXT = '把第一集整理成 6 个分镜，先出主角定妆照';
    const CYCLE = 13600;
    const shotStart = [7200, 7820, 8440, 9060, 9680, 10300];
    const shotDur = 560;
    const shotLabels = ['01', '02', '03', '04', '05', '06'];

    const cache = new Map();
    function setText(el, val) {
      if (!el || cache.get(el) === val) return;
      cache.set(el, val);
      el.textContent = val;
    }
    function cls(el, name, on) {
      if (!el) return;
      if (el.classList.contains(name) !== !!on) el.classList.toggle(name, !!on);
    }

    function applyAt(rawMs, force) {
      const t = (reduceMotion && !force) ? 12100 : ((rawMs % CYCLE) + CYCLE) % CYCLE;

      const typeP = Math.max(0, Math.min(1, (t - 120) / 1260));
      const chars = Math.round(typeP * FULL_TEXT.length);
      setText(typeEl, FULL_TEXT.slice(0, chars));

      cls(tool1, 'is-done', t >= 1660);
      cls(tool2, 'is-done', t >= 2360);
      cls(ltConfirm, 'is-visible', t >= 3040);
      cls(ltConfirm, 'is-pressing', t >= 6640 && t < 6860);
      cls(ltConfirm, 'is-confirmed', t >= 6780);

      cls(island, 'is-open', t >= 3620 && t < 5720);
      setText(islandText, t >= 4700 ? '待你确认生图' : '电脑请求确认');
      setText(p2p, t >= 3620 && t < 11000 ? '同步中' : 'P2P 直连');
      cls(sheet, 'is-open', t >= 3880 && t < 12900);
      cls(sheet, 'is-tapping', t >= 6320 && t < 6440);
      cls(phFinger, 'is-shown', t >= 5880 && t < 6420);
      cls(phYes, 'is-confirmed', t >= 6440);

      if (t < 6440) {
        setText(phYesLabel, '确认生成');
        setText(sheetTitle, '生图确认 · 主角定妆照');
        setText(sheetSub, 'Seedream 4.5 · 2K · 由手机确认后下发');
        setText(sheetPrice, '¥0.20');
      } else if (t < 11000) {
        setText(phYesLabel, '✓ 已确认，开始生成');
        setText(sheetTitle, '已确认 · 下发至电脑');
        setText(sheetSub, '电脑后台正在执行图像任务');
        setText(sheetPrice, '已授权');
      } else {
        setText(phYesLabel, '✓ 6 个分镜已完成');
        setText(sheetTitle, '分镜画面已同步到手机');
        setText(sheetSub, '6 / 6 已就绪 · 可随时审片批注');
        setText(sheetPrice, '完成');
      }

      let doneCount = 0;
      shotCards.forEach((card, i) => {
        const st = shotStart[i];
        const dn = st + shotDur;
        const done = t >= dn;
        if (done) doneCount++;
        cls(card, 'is-queued', t >= st - 340 && t < st);
        cls(card, 'is-generating', t >= st && t < dn);
        cls(card, 'is-done', done);
        cls(card, 'is-highlight', i === 1 && t >= 11100 && t < 12900);
        const bar = $('.sb-prog', card);
        if (bar) {
          const p = t >= st - 340 && t < dn ? Math.max(0, Math.min(1, (t - (st - 340)) / (shotDur + 340))) : (done ? 1 : 0);
          bar.style.transform = 'scaleX(' + p.toFixed(3) + ')';
        }
        const wireB = $('.sb-wire b', card);
        if (wireB) {
          const nextLabel = (t >= st && t < dn)
            ? Math.min(99, Math.round(((t - st) / shotDur) * 100)) + '%'
            : shotLabels[i];
          setText(wireB, nextLabel);
        }
      });

      mirrorCards.forEach((mc, i) => {
        cls(mc, 'is-done', t >= shotStart[i] + shotDur + 240);
      });

      setText(ltShotCount, doneCount + ' / 6');
      cls(ltShotCount, 'is-full', doneCount === 6);
      if (t < 6780) {
        setText(ltBoardFootText, t >= 2360 ? '分镜脚本已就绪' : '等待生成指令');
        setText(ltDoneSub, '正在下发至生成队列…');
      } else if (t < 11000) {
        setText(ltBoardFootText, '图像模型生成中…');
        setText(ltDoneSub, '已下发至电脑后台队列');
      } else {
        setText(ltBoardFootText, '全部就绪 · 可审片');
        setText(ltDoneSub, '全部镜头已生成');
      }

      const prog = t < 6780 ? 0 : t < 11000 ? Math.max(0.04, Math.min(0.98, (t - 7000) / 4200)) : 1;
      if (phTrackBar) phTrackBar.style.transform = 'scaleX(' + prog.toFixed(3) + ')';
      cls(phSyncBar, 'is-complete', t >= 11000);
      if (t < 3880) {
        setText(phSyncText, '已连接电脑');
        setText(phSyncPct, '待机');
      } else if (t < 6440) {
        setText(phSyncText, '收到 1 项生图请求');
        setText(phSyncPct, '待确认');
      } else if (t < 11000) {
        setText(phSyncText, '正在生成第 ' + Math.min(6, Math.floor(Math.max(0, t - 7200) / 620) + 1) + ' / 6 镜');
        setText(phSyncPct, Math.round(prog * 100) + '%');
      } else {
        setText(phSyncText, '已同步 6 个分镜到手机');
        setText(phSyncPct, '✓ 完成');
      }

      cls(arcSvg, 'is-active', t >= 3560 && t < 11500);
      const capIdx = t < 3560 ? 0 : t < 7000 ? 1 : 2;
      caps.forEach((c, idx) => {
        cls(c, 'active', idx === capIdx);
        cls(c, 'done', idx < capIdx || (idx === 2 && t >= 11000));
      });
    }

    let manualOffset = null;
    window.__acmeStageSeek = function (ms) {
      manualOffset = Number(ms) || 0;
      applyAt(manualOffset, true);
    };

    if (reduceMotion) {
      applyAt(12100);
      return;
    }

    function tick(now) {
      if (manualOffset === null && !document.hidden) applyAt(now);
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);

    if (window.matchMedia && window.matchMedia('(pointer: fine)').matches) {
      let targetX = 0, targetY = 0, curX = 0, curY = 0, rafId = 0;
      const scaleEl = $('.stage-scale', root);
      function animateParallax() {
        curX += (targetX - curX) * 0.12;
        curY += (targetY - curY) * 0.12;
        if (scaleEl) {
          scaleEl.style.setProperty('--px', curX.toFixed(3));
          scaleEl.style.setProperty('--py', curY.toFixed(3));
        }
        if (Math.abs(targetX - curX) > 0.002 || Math.abs(targetY - curY) > 0.002) {
          rafId = requestAnimationFrame(animateParallax);
        } else {
          rafId = 0;
        }
      }
      function kick() { if (!rafId) rafId = requestAnimationFrame(animateParallax); }
      root.addEventListener('pointermove', (ev) => {
        const r = root.getBoundingClientRect();
        targetX = Math.max(-1, Math.min(1, ((ev.clientX - r.left) / r.width - 0.5) * 2));
        targetY = Math.max(-1, Math.min(1, ((ev.clientY - r.top) / r.height - 0.5) * 2));
        kick();
      });
      root.addEventListener('pointerleave', () => { targetX = 0; targetY = 0; kick(); });
    }
  })();

  renderReleaseInfo();
  loadManifest();
})();
