/* Acme AI Studio — Pages download experience. Zero third-party scripts, zero trackers. */
(function () {
  'use strict';

  const CFG = Object.assign({
    repo: 'ChuqiCloud/Acme-Ai-Studio',
    pagesBaseUrl: 'https://chuqicloud.github.io/Acme-Ai-Studio/',
    manifestPath: 'latest/update-manifest.json',
    pinnedPublicKey: 'RURSvqblzksAfDdZIfGGVtFPaEitB+4JsTkYgYKcxcjTfbGvPnphfJ5y',
    androidCertSha256: 'b980ec9ed3874e15d85b691e9cb903da40d28a839a6f7e75833d6624b53ecb67',
  }, window.ACME_SITE_CONFIG || {});

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------- Toast ----------
  let toastTimer = null;
  function showToast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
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

  // ---------- Top filmstrip sprockets & nav state ----------
  function buildSprockets() {
    const tracks = $$('.filmstrip-track');
    tracks.forEach((track) => {
      track.innerHTML = '';
      for (let i = 0; i < 120; i++) {
        const s = document.createElement('span');
        s.className = 'sprocket';
        track.appendChild(s);
      }
    });
  }
  buildSprockets();

  window.addEventListener('scroll', () => {
    const nav = $('#topnav');
    if (nav) nav.classList.toggle('scrolled', window.scrollY > 24);
  }, { passive: true });

  // Reveal on scroll
  const io = ('IntersectionObserver' in window)
    ? new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('in-view');
          io.unobserve(entry.target);
        }
      });
    }, { threshold: 0.08 })
    : null;
  $$('.reveal').forEach((el) => { if (io) io.observe(el); else el.classList.add('in-view'); });

  // Spotlight follow cursor
  $$('.spotlight').forEach((card) => {
    card.addEventListener('pointermove', (ev) => {
      const rect = card.getBoundingClientRect();
      card.style.setProperty('--mx', (ev.clientX - rect.left) + 'px');
      card.style.setProperty('--my', (ev.clientY - rect.top) + 'px');
    }, { passive: true });
  });

  // Hero 3D parallax
  const heroStage = $('#heroStage');
  const phoneMockup = $('#phoneMockup');
  if (heroStage && phoneMockup && !reduceMotion && window.matchMedia('(pointer: fine)').matches) {
    heroStage.addEventListener('pointermove', (ev) => {
      const r = heroStage.getBoundingClientRect();
      const nx = (ev.clientX - r.left) / r.width - 0.5;
      const ny = (ev.clientY - r.top) / r.height - 0.5;
      const offsetX = window.innerWidth <= 820 ? 46 : 90;
      phoneMockup.style.transform = 'rotateY(' + (-12 + nx * 16) + 'deg) rotateX(' + (4 - ny * 12) + 'deg) translateX(' + offsetX + 'px) translateY(24px)';
    });
    heroStage.addEventListener('pointerleave', () => {
      phoneMockup.style.transform = '';
    });
  }

  // Ambient projector light cone + dust particles on canvas
  (function initCanvas() {
    const canvas = $('#lightCanvas');
    if (!canvas || !canvas.getContext) return;
    const ctx = canvas.getContext('2d');
    let w = 0, h = 0, dpr = 1;
    const particles = [];
    let mouseX = 0.5, mouseY = 0.25;

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 1.75);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    resize();
    window.addEventListener('resize', resize, { passive: true });
    window.addEventListener('pointermove', (e) => { mouseX = e.clientX / Math.max(1, w); mouseY = e.clientY / Math.max(1, h); }, { passive: true });

    const count = window.innerWidth < 768 ? 36 : 76;
    for (let i = 0; i < count; i++) {
      particles.push({
        x: Math.random() * 1.2 - 0.1,
        y: Math.random(),
        r: Math.random() * 1.6 + 0.4,
        vx: (Math.random() - 0.25) * 0.00016,
        vy: -(Math.random() * 0.00022 + 0.00005),
        a: Math.random() * 0.45 + 0.12,
        warm: Math.random() > 0.4,
      });
    }

    function draw(time) {
      if (document.hidden) { if (!reduceMotion) requestAnimationFrame(draw); return; }
      ctx.clearRect(0, 0, w, h);
      const originX = w * (0.68 + (mouseX - 0.5) * 0.06);
      const originY = -h * 0.15;
      const sway = reduceMotion ? 0 : Math.sin(time * 0.00022) * w * 0.06;

      // Two crossing volumetric projector beams
      const beams = [
        { x1: originX + sway, x2: w * 0.2 + sway, y2: h * 1.1, width: w * 0.45, color: '244,180,96', alpha: 0.048 },
        { x1: originX - sway, x2: w * 0.85 - sway, y2: h * 1.05, width: w * 0.38, color: '98,200,255', alpha: 0.042 },
      ];
      beams.forEach((b) => {
        const grad = ctx.createLinearGradient(b.x1, b.y2 * 0.1, b.x2, b.y2);
        grad.addColorStop(0, 'rgba(' + b.color + ', 0)');
        grad.addColorStop(0.45, 'rgba(' + b.color + ', ' + b.alpha + ')');
        grad.addColorStop(1, 'rgba(' + b.color + ', 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(b.x1 - 40, originY);
        ctx.lineTo(b.x1 + 40, originY);
        ctx.lineTo(b.x2 + b.width, b.y2);
        ctx.lineTo(b.x2 - b.width, b.y2);
        ctx.closePath();
        ctx.fill();
      });

      // Dust motes
      for (const p of particles) {
        p.x += p.vx * (reduceMotion ? 0 : 1) + (mouseX - 0.5) * 0.00012;
        p.y += p.vy * (reduceMotion ? 0 : 1);
        if (p.y < -0.05) p.y = 1.05;
        if (p.x < -0.1) p.x = 1.1;
        if (p.x > 1.1) p.x = -0.1;
        ctx.beginPath();
        ctx.fillStyle = p.warm ? 'rgba(255, 206, 138, ' + p.a + ')' : 'rgba(140, 212, 255, ' + p.a + ')';
        ctx.arc(p.x * w, p.y * h, p.r, 0, Math.PI * 2);
        ctx.fill();
      }

      if (!reduceMotion) requestAnimationFrame(draw);
    }
    requestAnimationFrame(draw);
  })();

  // Typewriter micro-demo in phone mockup
  (function initDemoLoop() {
    const textEl = $('#typewriterText');
    const confirmEl = $('#liveConfirmCard');
    const p2pChip = $('#p2pChip');
    if (!textEl) return;
    const lines = [
      '帮我把第一集剧本写出来并拆成 6 个分镜，先给主角出张定妆照…',
      '让 Agent 自动读取内置「拆解」与「角色」Skill，生成剧本与分镜表。',
      '生图前先弹确认卡，确认扣费后自动下发到电脑后台执行。',
    ];
    const transportLabels = [
      { text: 'P2P 直连', bg: 'rgba(126, 240, 182, 0.12)', color: '#7ef0b6' },
      { text: '加密中继', bg: 'rgba(240, 201, 122, 0.14)', color: '#f0c97a' },
    ];
    let lineIdx = 0;
    function typeLine() {
      const full = lines[lineIdx % lines.length];
      let pos = 0;
      if (confirmEl) confirmEl.style.opacity = '0.25';
      const timer = setInterval(() => {
        pos += 2;
        textEl.textContent = full.slice(0, pos) + (pos < full.length ? '▍' : '');
        if (pos >= full.length) {
          clearTimeout(timer);
          textEl.textContent = full;
          if (confirmEl) confirmEl.style.opacity = '1';
          if (p2pChip) {
            const next = transportLabels[(lineIdx >> 1) % transportLabels.length];
            p2pChip.textContent = next.text; p2pChip.style.background = next.bg; p2pChip.style.color = next.color;
          }
          lineIdx++;
          if (!reduceMotion) setTimeout(typeLine, 4200);
        }
      }, reduceMotion ? 1 : 48);
    }
    if (confirmEl) confirmEl.style.transition = 'opacity 0.4s ease';
    typeLine();
  })();

  // Brand constellation (inline colored badges — zero external image loads)
  (function renderBrands() {
    const box = $('#brandConstellation');
    if (!box) return;
    const brands = [
      ['火山方舟', '方', '#ff5b3a'], ['豆包', '豆', '#3b7cff'], ['DeepSeek', 'DS', '#2b6cf6'],
      ['OpenAI', 'AI', '#10a37f'], ['通义千问', '千', '#615ced'], ['智谱 GLM', 'G', '#3b5bfd'],
      ['MiniMax', 'M', '#ff3b6b'], ['Kimi', 'K', '#2f3b52'], ['硅基流动', '硅', '#5b4dff'],
      ['xAI Grok', 'X', '#22262f'], ['Claude', 'C', '#d97757'], ['Gemini', 'G', '#4285f4'],
      ['可图 Kolors', '可', '#ff6b35'], ['FLUX', 'F', '#374151'],
    ];
    box.innerHTML = brands.map(([name, short, color]) =>
      '<span class="brand-pill"><i style="background:' + color + '">' + short + '</i>' + name + '</span>'
    ).join('');
  })();

  // ---------- Device detection ----------
  const ua = navigator.userAgent || '';
  let detectedPlatform = 'windows';
  if (/Android/i.test(ua)) detectedPlatform = 'android';
  else if (/iPhone|iPad|iPod/i.test(ua)) detectedPlatform = 'other';
  else if (/Win/i.test(ua)) detectedPlatform = 'windows';
  else if (/Mac|Linux/i.test(ua)) detectedPlatform = 'other';

  // URL query overrides for testing: ?platform=android
  const query = new URLSearchParams(window.location.search);
  if (query.get('platform') === 'android' || query.get('platform') === 'windows') {
    detectedPlatform = query.get('platform');
  }
  let activePlatform = detectedPlatform === 'android' ? 'android' : 'windows';
  let activeRoute = query.get('route') || 'official';

  // ---------- Manifest loading + Ed25519 signature verification ----------
  const state = {
    verified: false,
    manifest: null,
    artifacts: { windows: null, android: null },
    tag: 'v0.2.5',
  };

  function formatBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '—';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function fileNameFromUrl(u) {
    try {
      const clean = u.split('?')[0];
      const seg = clean.substring(clean.lastIndexOf('/') + 1);
      return decodeURIComponent(seg);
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
    if (art && art.url) return mirrorUrl(route || activeRoute, art.url);
    // Fallback deterministic URLs based on native version if manifest still loading
    const tag = state.tag || 'v0.2.5';
    const ver = tag.replace(/^v/, '').replace(/-preview\..*$/, '');
    const fallback = platform === 'android'
      ? 'https://github.com/' + CFG.repo + '/releases/download/' + tag + '/AcmeAIStudio_' + ver + '_android.apk'
      : 'https://github.com/' + CFG.repo + '/releases/download/' + tag + '/AcmeAIStudio_' + ver + '_windows-x86_64-setup.exe';
    return mirrorUrl(route || activeRoute, fallback);
  }

  function setBadge(mode, text) {
    const badge = $('#sigBadge');
    const label = $('#sigBadgeText');
    if (badge) badge.dataset.state = mode;
    if (label) label.textContent = text;
  }

  function renderReleaseInfo() {
    const tag = state.tag;
    const tagEl = $('#heroVersionTag');
    if (tagEl) tagEl.textContent = tag;

    const meta = $('#releaseMeta');
    if (meta) {
      const m = state.manifest;
      const pub = m && m.pub_date ? new Date(m.pub_date).toLocaleDateString('zh-CN') : '';
      meta.textContent = (state.verified ? '已签名发布 · ' : '版本信息 · ') + tag + (pub ? ' · ' + pub : '');
    }

    const win = state.artifacts.windows;
    const and = state.artifacts.android;
    const fallbackVer = String(tag || 'v0.2.5').replace(/^v/, '').replace(/-preview\..*$/, '');
    if ($('#winVersionText')) {
      const mVer = state.manifest && state.manifest.version ? state.manifest.version : fallbackVer;
      const pre = state.manifest && state.manifest.release_tag ? (state.manifest.release_tag.match(/-preview\.\d+$/) || [''])[0] : '';
      $('#winVersionText').textContent = (win && win.version ? win.version : mVer) + pre;
    }
    if ($('#winSizeText')) $('#winSizeText').textContent = win ? formatBytes(win.size) : '—';
    if ($('#winHashText')) $('#winHashText').textContent = win ? win.sha256 : '—';

    if ($('#androidVersionText')) {
      const mVer = state.manifest && state.manifest.version ? state.manifest.version : fallbackVer;
      $('#androidVersionText').textContent = ((and && and.version) || mVer) + (and && and.version_code ? ' · versionCode ' + and.version_code : '');
    }
    if ($('#androidSizeText')) $('#androidSizeText').textContent = and ? formatBytes(and.size) : '—';
    if ($('#androidHashText')) $('#androidHashText').textContent = and ? and.sha256 : '—';

    updatePlatformButtons();
    renderQrCode();
  }

  function updatePlatformButtons() {
    const recWin = $('[data-rec="windows"]');
    const recAnd = $('[data-rec="android"]');
    if (recWin) recWin.hidden = activePlatform !== 'windows';
    if (recAnd) recAnd.hidden = activePlatform !== 'android';
    if ($('#winCard')) $('#winCard').classList.toggle('featured', activePlatform === 'windows');
    if ($('#androidCard')) $('#androidCard').classList.toggle('featured', activePlatform === 'android');

    const recText = $('#deviceRecognition');
    if (recText) {
      const label = detectedPlatform === 'android' ? '已识别设备：Android 手机'
        : detectedPlatform === 'windows' ? '已识别设备：Windows 电脑'
        : '未识别主流桌面/安卓设备，可手动切换版本';
      recText.innerHTML = '<span class="rec-dot"></span>' + label;
    }

    const btn = $('#primaryDownloadBtn');
    const icon = $('#primaryDlIcon');
    const title = $('#primaryBtnTitle');
    const sub = $('#primaryBtnSub');
    if (btn) {
      btn.href = getArtifactUrl(activePlatform, activeRoute);
      btn.classList.toggle('is-android', activePlatform === 'android');
      btn.setAttribute('download', '');
      btn.setAttribute('target', '_blank');
      btn.setAttribute('rel', 'noopener');
    }
    if (icon) {
      icon.innerHTML = activePlatform === 'android'
        ? '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M7.2 16.5h9.6v-7H7.2v7zM18 8a.9.9 0 0 1 .9.9v4.6a.9.9 0 0 1-1.8 0V8.9A.9.9 0 0 1 18 8zm-12 0a.9.9 0 0 1 .9.9v4.6a.9.9 0 0 1-1.8 0V8.9A.9.9 0 0 1 6 8zm9.6-1.6l1.1-1.1a.3.3 0 0 0-.4-.4l-1.2 1.2a6 6 0 0 0-5.8 0L8.1 4.9a.3.3 0 0 0-.4.4l1.1 1.1A5.5 5.5 0 0 0 6 11.2h9.9a5.5 5.5 0 0 0-2.3-4.8zM9.4 7.7a.5.5 0 1 1 0-1 .5.5 0 0 1 0 1zm5.2 0a.5.5 0 1 1 0-1 .5.5 0 0 1 0 1zM7.2 17h9.6v.8a1 1 0 0 1-1 1H8.2a1 1 0 0 1-1-1V17z"/></svg>'
        : '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M3 5.5l7.5-1v7H3zM11.5 4.3L21 3v8.5h-9.5zM3 12.5h7.5v7L3 18.5zM11.5 12.5H21V21l-9.5-1.3z"/></svg>';
    }
    if (title) title.textContent = activePlatform === 'android' ? '下载 Android 版' : '下载 Windows 桌面安装包';
    const routeLabel = activeRoute === 'official' ? '官方 GitHub 直连' : activeRoute === 'mirror1' ? '国内加速 A' : '国内加速 B';
    if (sub) sub.textContent = routeLabel + ' · ' + (activePlatform === 'android' ? (state.artifacts.android ? formatBytes(state.artifacts.android.size) + ' · ' : '') + '支持 App 内更新' : (state.artifacts.windows ? formatBytes(state.artifacts.windows.size) + ' · ' : '') + '内置服务端一键升级');

    if ($('#winDownloadBtn')) { $('#winDownloadBtn').href = getArtifactUrl('windows', activeRoute); $('#winDownloadBtn').setAttribute('target', '_blank'); $('#winDownloadBtn').setAttribute('rel', 'noopener'); }
    if ($('#androidDownloadBtn')) { $('#androidDownloadBtn').href = getArtifactUrl('android', activeRoute); $('#androidDownloadBtn').setAttribute('target', '_blank'); $('#androidDownloadBtn').setAttribute('rel', 'noopener'); }

    const hint = $('#activeFileHint');
    if (hint) {
      const art = state.artifacts[activePlatform];
      const fname = art ? fileNameFromUrl(art.url) : (activePlatform === 'android' ? 'AcmeAIStudio_android.apk' : 'AcmeAIStudio_windows-x86_64-setup.exe');
      hint.textContent = '当前文件：' + fname;
    }

    $$('.route-chip').forEach((chip) => {
      const on = chip.dataset.route === activeRoute;
      chip.classList.toggle('active', on);
      chip.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }

  async function loadAndVerifyManifest() {
    const base = window.location.href.split(/[?#]/)[0].replace(/[^/]*$/, '');
    const manifestUrl = base + CFG.manifestPath;
    try {
      const sep = manifestUrl.includes('?') ? '&' : '?';
      const [mRes, sRes] = await Promise.all([
        fetch(manifestUrl + sep + '_cb=' + Date.now(), { cache: 'no-store' }),
        fetch(manifestUrl + '.minisig' + sep + '_cb=' + Date.now(), { cache: 'no-store' }),
      ]);
      if (!mRes.ok || !sRes.ok) {
        throw new Error('HTTP ' + mRes.status + '/' + sRes.status);
      }
      const mText = await mRes.text();
      const sText = await sRes.text();
      if (!window.AcmeMinisign) throw new Error('验签脚本未加载');
      const result = window.AcmeMinisign.verify(mText, sText, CFG.pinnedPublicKey);
      if (!result.ok) {
        console.error('Manifest signature rejected:', result);
        setBadge('error', '签名验证异常 · 请勿使用本页哈希');
        return;
      }
      state.verified = true;
      state.manifest = result.manifest;
      if (result.manifest.release_tag) state.tag = result.manifest.release_tag;
      const plats = result.manifest.platforms || {};
      if (plats['windows-x86_64']) state.artifacts.windows = Object.assign({ version: result.manifest.version }, plats['windows-x86_64']);
      if (plats['mobile-android']) state.artifacts.android = Object.assign({ version: result.manifest.version }, plats['mobile-android']);
      setBadge('verified', 'Ed25519 签名已验证 · ' + (result.manifest.release_tag || ('v' + result.manifest.version)));
      renderReleaseInfo();
    } catch (err) {
      console.warn('Manifest fetch failed (using embedded fallback):', err);
      setBadge('loading', '直连更新源加载失败 · 显示默认版本');
      // Also show tag link to GitHub releases as backup
      renderReleaseInfo();
    }
  }
  loadAndVerifyManifest();

  // ---------- Route switching & latency probe ----------
  $$('.route-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      activeRoute = chip.dataset.route || 'official';
      updatePlatformButtons();
      renderQrCode();
      const label = activeRoute === 'official' ? '已切换至官方 GitHub 直连' : activeRoute === 'mirror1' ? '已切换至国内加速 A（下载后建议验真）' : '已切换至国内加速 B（下载后建议验真）';
      showToast(label);
    });
  });

  // Non-intrusive latency probe (no-cors HEAD/GET with timeout measures reachability & handshake latency)
  function probeRoutes() {
    const sampleTarget = 'https://github.com/' + CFG.repo + '/releases/latest';
    const probes = {
      official: sampleTarget,
      mirror1: 'https://ghfast.top/',
      mirror2: 'https://gh-proxy.com/',
    };
    Object.entries(probes).forEach(([key, url]) => {
      const badge = $('[data-ping="' + key + '"]');
      if (!badge) return;
      const start = performance.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      fetch(url, { method: 'HEAD', mode: 'no-cors', cache: 'no-store', signal: ctrl.signal })
        .then(() => {
          clearTimeout(timer);
          const ms = Math.round(performance.now() - start);
          badge.textContent = ms < 600 ? ms + 'ms 极速' : ms < 1800 ? ms + 'ms 可用' : ms + 'ms 较慢';
          badge.className = 'route-ping ' + (ms < 600 ? 'fast' : ms < 1800 ? 'mid' : 'slow');
        })
        .catch(() => {
          clearTimeout(timer);
          badge.textContent = '超时/波动';
          badge.className = 'route-ping slow';
        });
    });
  }
  setTimeout(probeRoutes, 900);

  // ---------- Copy & per-card mirror buttons ----------
  if ($('#copyPrimaryBtn')) {
    $('#copyPrimaryBtn').addEventListener('click', async () => {
      const ok = await copyText(getArtifactUrl(activePlatform, activeRoute));
      showToast(ok ? '已复制当前线路下载链接，可粘贴到迅雷 / IDM / 聊天窗口' : '复制失败，请手动复制链接');
    });
  }

  $$('[data-copy-platform]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = btn.dataset.copyPlatform === 'android' ? 'android' : 'windows';
      const ok = await copyText(getArtifactUrl(p, activeRoute));
      showToast(ok ? '已复制下载链接（当前所选线路）' : '复制失败，请手动复制');
    });
  });

  $$('[data-open-platform]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.openPlatform === 'android' ? 'android' : 'windows';
      const r = btn.dataset.mirror || 'official';
      window.open(getArtifactUrl(p, r), '_blank', 'noopener');
    });
  });

  // ---------- QR code tabs ----------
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
      box.innerHTML = window.AcmeQR.renderSvg(target, '#0b1320', '#ffffff', 2);
      if (hint) {
        hint.textContent = qrMode === 'site'
          ? '用手机扫码在浏览器中打开本页（手机访问会自动推荐 APK）。'
          : '扫码下载 APK 到手机（' + (activeRoute === 'official' ? '官方直连' : activeRoute === 'mirror1' ? '加速 A' : '加速 B') + '），手机打开微信扫一扫请选「在浏览器打开」。';
      }
    } catch (e) {
      box.textContent = '二维码生成失败';
    }
  }

  // ---------- Local file SHA-256 verification ----------
  const dropZone = $('#dropZone');
  const fileInput = $('#verifyFileInput');
  const idleView = $('#verifyIdle');
  const workingView = $('#verifyWorking');
  const resultView = $('#verifyResult');
  let verifyingToken = 0;

  function showOnly(view) {
    if (idleView) idleView.hidden = view !== idleView;
    if (workingView) workingView.hidden = view !== workingView;
    if (resultView) resultView.hidden = view !== resultView;
  }

  async function verifyLocalFile(file) {
    if (!file) return;
    if (!state.verified || !state.manifest) {
      showToast('尚未拿到已验签的更新清单，请联网刷新页面后再验真');
      return;
    }
    const token = ++verifyingToken;
    showOnly(workingView);
    if ($('#verifyFileName')) $('#verifyFileName').textContent = file.name;
    if ($('#verifyStatusText')) $('#verifyStatusText').textContent = '文件大小 ' + formatBytes(file.size) + ' · 正在流式计算 SHA-256（不会上传到服务器）';
    const circle = $('#hashProgressCircle');
    try {
      const digest = await window.AcmeMinisign.sha256StreamFile(file, (p) => {
        if (token !== verifyingToken) return;
        const pct = Math.round(p * 100);
        if ($('#hashPercentText')) $('#hashPercentText').textContent = pct + '%';
        if (circle) circle.style.strokeDashoffset = String(326.7 * (1 - p));
      });
      if (token !== verifyingToken) return;

      const plats = state.manifest.platforms || {};
      const candidates = [];
      if (plats['windows-x86_64']) candidates.push(Object.assign({ label: 'Windows 桌面安装包' }, plats['windows-x86_64']));
      if (plats['mobile-android']) candidates.push(Object.assign({ label: 'Android 手机安装包' }, plats['mobile-android']));

      const matchedByHash = candidates.find((c) => c.sha256.toLowerCase() === digest.toLowerCase());
      const matchedByName = candidates.find((c) => file.name.toLowerCase().indexOf('android') >= 0 ? c.label.indexOf('Android') >= 0 : file.name.toLowerCase().indexOf('.apk') >= 0 ? c.label.indexOf('Android') >= 0 : c.label.indexOf('Windows') >= 0);
      const reference = matchedByHash || matchedByName || candidates[0];
      const exactMatch = Boolean(reference && reference.sha256.toLowerCase() === digest.toLowerCase());

      showOnly(resultView);
      const stamp = $('#verifyStamp');
      if (stamp) stamp.classList.toggle('bad', !exactMatch);
      if ($('#stampTop')) $('#stampTop').textContent = exactMatch ? 'VERIFIED' : 'MISMATCH';
      if ($('#stampBottom')) $('#stampBottom').textContent = exactMatch ? '官方原版认证' : '校验不一致 · 勿安装';
      if ($('#resultFileName')) $('#resultFileName').textContent = file.name;
      if ($('#resultMeta')) {
        $('#resultMeta').innerHTML = exactMatch
          ? '<span>与签名清单中的「' + reference.label + '」SHA-256 完全一致</span><span>' + formatBytes(file.size) + '</span>'
          : '<span>当前文件哈希与官方签名清单不符</span><span>' + formatBytes(file.size) + '</span>';
      }
      if ($('#resultActualHash')) $('#resultActualHash').textContent = digest;
      showToast(exactMatch ? '验真通过：该安装包与官方签名发布完全一致' : '警告：文件哈希不匹配，切勿安装！');
    } catch (err) {
      if (token !== verifyingToken) return;
      showOnly(idleView);
      showToast('读取文件失败：' + (err && err.message ? err.message : '未知错误'));
    }
  }

  if ($('#pickVerifyFileBtn') && fileInput) {
    $('#pickVerifyFileBtn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files[0]) void verifyLocalFile(fileInput.files[0]);
    });
  }
  if ($('#resetVerifyBtn')) {
    $('#resetVerifyBtn').addEventListener('click', () => { verifyingToken++; showOnly(idleView); if (fileInput) fileInput.value = ''; });
  }
  if (dropZone) {
    let dragDepth = 0;
    dropZone.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; dropZone.classList.add('dragover'); });
    dropZone.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
    dropZone.addEventListener('dragleave', (e) => { e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) dropZone.classList.remove('dragover'); });
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault(); dragDepth = 0; dropZone.classList.remove('dragover');
      const f = e.dataTransfer && e.dataTransfer.files ? e.dataTransfer.files[0] : null;
      if (f) void verifyLocalFile(f);
    });
  }

  // Initial render (before manifest arrives, uses fallback URLs and QR)
  renderReleaseInfo();
})();
