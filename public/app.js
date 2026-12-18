(() => {
  'use strict';

  const state = {
    sources: [],
    activeSourceId: null,
    activeSource: null,
    favorites: [],
    history: [],
    settings: {
      proxyMode: 'auto',
      outboundProxy: '',
    },
    live: {
      channels: [],
      groups: [],
      selectedGroup: '__ALL__',
      search: '',
      epgMap: {},
      visibleLimit: 250,
    },
    vod: {
      categories: [],
      items: [],
      selectedCategory: '',
      search: '',
      page: 1,
      pagecount: 1,
      aggregateMode: false,
      currentDetail: null,
      activeSourceId: null,
      selectedRouteIndex: 0,
      selectedEpisodeIndex: 0,
    },
    sourcesModalFilter: 'all',
    sourcesModalSearch: '',
    playback: {
      kind: null, // 'live' | 'vod' | 'direct'
      key: '',
      title: '',
      subtitle: '',
      urls: [], // [{ url, headers }]
      routeIndex: 0,
      usingProxy: false,
      proxyRetried: false,
      resumeTime: 0,
      favMeta: null,
    },
    panelView: 'empty', // 'empty' | 'live' | 'vod' | 'collection'
    collectionMode: 'history', // 'history' | 'favorites'
  };

  let hlsInstance = null;
  let mpegtsInstance = null;
  let toastTimer = null;
  let historyTimer = null;
  let playAttemptId = 0;

  const $ = (id) => document.getElementById(id);

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null) continue;
      if (k === 'className') node.className = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else {
        node.setAttribute(k, v);
      }
    }
    for (const child of children) {
      if (child === undefined || child === null) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        node.appendChild(document.createTextNode(String(child)));
      } else {
        node.appendChild(child);
      }
    }
    return node;
  }

  function showToast(message, isError = false) {
    const banner = $('toastBanner');
    banner.textContent = message;
    banner.className = isError ? 'toast error' : 'toast';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      banner.classList.add('hidden');
    }, 3600);
  }

  async function apiJson(url, options = {}) {
    let res;
    try {
      res = await fetch(url, {
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options,
      });
    } catch {
      throw new Error('无法连接本地播放器服务，请先运行 g:\\xm\\tv-player\\start.bat');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  function setImgWithFallback(imgEl, origUrl) {
    const isHttpsPage = window.location.protocol === 'https:';
    if (isHttpsPage && /^http:\/\//i.test(origUrl)) {
      imgEl.src = `/api/proxy?url=${encodeURIComponent(origUrl)}`;
      imgEl.dataset.retried = '1';
    } else {
      imgEl.src = origUrl;
      imgEl.dataset.retried = '0';
    }
    imgEl.addEventListener('error', () => {
      if (imgEl.dataset.retried === '0' && /^https?:\/\//i.test(origUrl)) {
        imgEl.dataset.retried = '1';
        imgEl.src = `/api/proxy?url=${encodeURIComponent(origUrl)}`;
      } else {
        imgEl.style.display = 'none';
      }
    });
  }

  function destroyPlayerInstances() {
    if (hlsInstance) {
      try {
        hlsInstance.destroy();
      } catch {}
      hlsInstance = null;
    }
    if (mpegtsInstance) {
      try {
        mpegtsInstance.pause();
        mpegtsInstance.unload();
        mpegtsInstance.detachMediaElement();
        mpegtsInstance.destroy();
      } catch {}
      mpegtsInstance = null;
    }
    const video = $('videoPlayer');
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  function buildProxiedUrl(rawUrl, headers = {}) {
    let url = `/api/proxy?url=${encodeURIComponent(rawUrl)}`;
    if (headers['user-agent']) url += `&ua=${encodeURIComponent(headers['user-agent'])}`;
    if (headers.referer) url += `&ref=${encodeURIComponent(headers.referer)}`;
    return url;
  }

  function shouldStartWithProxy(headers = {}, rawUrl = '') {
    if (state.settings.proxyMode === 'always') return true;
    if (state.settings.proxyMode === 'direct') return false;
    if (window.location.protocol === 'https:' && /^http:\/\//i.test(rawUrl || '')) return true;
    return Boolean(headers && (headers['user-agent'] || headers.referer));
  }

  function updateTransportButton() {
    const modeLabel =
      state.settings.proxyMode === 'always'
        ? '始终代理'
        : state.settings.proxyMode === 'direct'
          ? '仅直连'
          : '智能';
    const activeSuffix = state.playback.urls.length
      ? state.playback.usingProxy
        ? ' (当前: 代理)'
        : ' (当前: 直连)'
      : '';
    $('toggleTransportBtn').textContent = `模式: ${modeLabel}${activeSuffix}`;
  }

  function updateFavoriteButton() {
    const btn = $('favoriteCurrentBtn');
    if (!state.playback.key || !state.playback.favMeta) {
      btn.classList.add('hidden');
      return;
    }
    btn.classList.remove('hidden');
    const isFav = state.favorites.some((f) => f.key === state.playback.key);
    btn.textContent = isFav ? '★ 已收藏' : '☆ 收藏';
  }

  function updateRouteSwitcher() {
    const wrap = $('routeSwitcher');
    wrap.innerHTML = '';
    const urls = state.playback.urls;
    if (!urls || urls.length <= 1) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    urls.forEach((u, idx) => {
      const label = u.label || `线路 ${idx + 1}`;
      const btn = el(
        'button',
        {
          type: 'button',
          className: `route-pill ${idx === state.playback.routeIndex ? 'active' : ''}`,
          onClick: () => {
            state.playback.routeIndex = idx;
            state.playback.proxyRetried = false;
            startPlaybackAttempt(shouldStartWithProxy(u.headers, u.url));
          },
        },
        label
      );
      wrap.appendChild(btn);
    });
  }

  function updateNavButtons() {
    const prevBtn = $('prevItemBtn');
    const nextBtn = $('nextItemBtn');

    if (state.playback.kind === 'live') {
      const list = getFilteredChannels();
      const idx = list.findIndex((c) => c.id === state.playback.key);
      prevBtn.textContent = '上一台';
      nextBtn.textContent = '下一台';
      prevBtn.disabled = idx <= 0;
      nextBtn.disabled = idx === -1 || idx >= list.length - 1;
      return;
    }

    if (state.playback.kind === 'vod' && state.vod.currentDetail) {
      const route = state.vod.currentDetail.routes[state.vod.selectedRouteIndex];
      const eps = route ? route.episodes : [];
      prevBtn.textContent = '上一集';
      nextBtn.textContent = '下一集';
      prevBtn.disabled = state.vod.selectedEpisodeIndex <= 0;
      nextBtn.disabled = state.vod.selectedEpisodeIndex >= eps.length - 1;
      return;
    }

    prevBtn.textContent = '上一节目';
    nextBtn.textContent = '下一节目';
    prevBtn.disabled = true;
    nextBtn.disabled = true;
  }

  function showPlaybackError(title, detail) {
    $('playerErrorTitle').textContent = title;
    $('playerErrorText').textContent = detail;
    const hasAltRoute = state.playback.urls.length > 1;
    $('retryNextRouteBtn').classList.toggle('hidden', !hasAltRoute);
    $('playerErrorOverlay').classList.remove('hidden');
  }

  function hideOverlays() {
    $('playerPlaceholder').classList.add('hidden');
    $('playerErrorOverlay').classList.add('hidden');
  }

  function detectStreamKind(url) {
    if (/\.flv(\?|#|$)/i.test(url)) return 'flv';
    if (/\.(mp4|webm|mkv|mov)(\?|#|$)/i.test(url)) return 'native';
    if (/\.m3u8(\?|#|$)/i.test(url)) return 'hls';
    return 'hls-auto';
  }

  function resetQualitySelect(label = '画质: 单码率') {
    const sel = $('qualitySelect');
    sel.innerHTML = '';
    sel.appendChild(el('option', { value: '-1' }, label));
    sel.value = '-1';
    sel.disabled = true;
  }

  function populateHlsQualityLevels(hls) {
    const sel = $('qualitySelect');
    const levels = hls.levels || [];
    if (levels.length <= 1) {
      const h = levels[0]?.height;
      resetQualitySelect(h ? `画质: ${h}p (单码率)` : '画质: 单码率');
      return;
    }

    sel.innerHTML = '';
    sel.appendChild(el('option', { value: '-1' }, '画质: 自动'));
    const indexed = levels.map((lvl, idx) => ({ lvl, idx }));
    indexed.sort((a, b) => (b.lvl.height || 0) - (a.lvl.height || 0) || (b.lvl.bitrate || 0) - (a.lvl.bitrate || 0));

    for (const { lvl, idx } of indexed) {
      const label = lvl.height ? `${lvl.height}p` : `${Math.round((lvl.bitrate || 0) / 1000)}kbps`;
      sel.appendChild(el('option', { value: String(idx) }, label));
    }
    sel.value = '-1';
    sel.disabled = false;
  }

  function startPlaybackAttempt(useProxy) {
    const entry = state.playback.urls[state.playback.routeIndex];
    if (!entry || !entry.url) return;

    playAttemptId += 1;
    const myAttempt = playAttemptId;

    state.playback.usingProxy = useProxy;
    hideOverlays();
    resetQualitySelect('画质: 检测中...');
    updateRouteSwitcher();
    updateTransportButton();
    updateFavoriteButton();
    updateNavButtons();

    destroyPlayerInstances();
    const video = $('videoPlayer');
    video.playbackRate = Number($('speedSelect').value) || 1;

    const finalUrl = useProxy ? buildProxiedUrl(entry.url, entry.headers) : entry.url;
    const streamKind = detectStreamKind(entry.url);

    const onMetaForSingleBitrate = () => {
      if (myAttempt !== playAttemptId) return;
      if ($('qualitySelect').disabled && video.videoHeight > 0) {
        resetQualitySelect(`画质: ${video.videoHeight}p (单码率)`);
      }
    };
    video.addEventListener('loadedmetadata', onMetaForSingleBitrate, { once: true });

    const handleFailure = (reason) => {
      if (myAttempt !== playAttemptId) return;
      if (state.settings.proxyMode === 'auto' && !useProxy && !state.playback.proxyRetried) {
        state.playback.proxyRetried = true;
        showToast('直连受阻，正在自动切换本地代理重试...');
        startPlaybackAttempt(true);
        return;
      }
      resetQualitySelect('画质: 不可用');
      showPlaybackError('无法播放当前视频流', reason || '源站超时、格式不受浏览器支持或需要跨域代理');
    };

    const tryPlayVideo = () => {
      if (state.playback.resumeTime > 5 && state.playback.kind === 'vod') {
        const applyResume = () => {
          if (video.duration && state.playback.resumeTime < video.duration - 5) {
            video.currentTime = state.playback.resumeTime;
          }
          state.playback.resumeTime = 0;
        };
        if (video.readyState >= 1) applyResume();
        else video.addEventListener('loadedmetadata', applyResume, { once: true });
      }
      const p = video.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          // Browser blocked unmuted autoplay on initial load; user can press Play
        });
      }
    };

    if (streamKind === 'flv' && window.mpegts && window.mpegts.isSupported()) {
      const player = window.mpegts.createPlayer({
        type: 'flv',
        isLive: state.playback.kind === 'live',
        url: finalUrl,
      });
      mpegtsInstance = player;
      player.attachMediaElement(video);
      player.load();
      player.on(window.mpegts.Events.ERROR, (errType, errDetail) => {
        handleFailure(`FLV 流加载错误: ${errType} ${errDetail || ''}`);
      });
      tryPlayVideo();
      return;
    }

    if ((streamKind === 'hls' || streamKind === 'hls-auto') && window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        enableWorker: true,
        lowLatencyMode: state.playback.kind === 'live',
        backBufferLength: 60,
      });
      hlsInstance = hls;
      hls.loadSource(finalUrl);
      hls.attachMedia(video);
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (myAttempt !== playAttemptId) return;
        populateHlsQualityLevels(hls);
        tryPlayVideo();
      });
      hls.on(window.Hls.Events.LEVEL_SWITCHED, (_evt, data) => {
        if (myAttempt !== playAttemptId) return;
        const lvl = hls.levels?.[data.level];
        const autoOpt = $('qualitySelect').querySelector('option[value="-1"]');
        if (autoOpt && hls.levels.length > 1 && lvl?.height) {
          autoOpt.textContent = `画质: 自动 (${lvl.height}p)`;
        }
      });
      hls.on(window.Hls.Events.ERROR, (_evt, data) => {
        if (myAttempt !== playAttemptId || !data || !data.fatal) return;
        // If an extensionless IPTV stream turned out to be plain MP4/FLV/TS rather than M3U8, fallback once
        if (streamKind === 'hls-auto' && data.details === 'manifestParsingError') {
          hls.destroy();
          if (hlsInstance === hls) hlsInstance = null;
          video.src = finalUrl;
          tryPlayVideo();
          return;
        }
        handleFailure(`HLS 错误: ${data.details || data.type}`);
      });
      return;
    }

    // Native HTML5 video fallback
    video.src = finalUrl;
    const onNativeError = () => {
      handleFailure('浏览器无法解码或拉取该视频流');
    };
    video.addEventListener('error', onNativeError, { once: true });
    tryPlayVideo();
  }

  function playChannel(channel, routeIndex = 0) {
    if (!channel || !channel.urls || channel.urls.length === 0) return;

    const epg = getChannelEpg(channel);
    const epgText = epg?.current ? `正在播出: ${epg.current.title}` : channel.group || '直播频道';

    state.playback = {
      kind: 'live',
      key: channel.id,
      title: channel.name,
      subtitle: epgText,
      urls: channel.urls.map((u, idx) => ({
        url: u.url,
        headers: u.headers,
        label: `线路 ${idx + 1}`,
      })),
      routeIndex,
      usingProxy: false,
      proxyRetried: false,
      resumeTime: 0,
      favMeta: {
        key: channel.id,
        kind: 'live',
        title: channel.name,
        group: channel.group,
        logo: channel.logo,
        sourceId: state.activeSourceId,
        channel,
      },
    };

    $('playingKindBadge').textContent = '直播';
    $('playingKindBadge').className = 'kind-pill live';
    $('playingTitle').textContent = channel.name;
    $('playingSubtitle').textContent = epgText;

    renderChannelList();
    recordHistoryEntry(0, 0);
    const chosen = state.playback.urls[routeIndex];
    startPlaybackAttempt(shouldStartWithProxy(chosen.headers, chosen.url));
  }

  function playVodEpisode(item, routeIdx, epIdx, resumeTime = 0) {
    const route = item.routes[routeIdx];
    if (!route || !route.episodes[epIdx]) return;
    const ep = route.episodes[epIdx];

    const vodSourceId = item.sourceId || state.vod.activeSourceId || state.activeSourceId;
    state.vod.currentDetail = item;
    state.vod.activeSourceId = vodSourceId;
    state.vod.selectedRouteIndex = routeIdx;
    state.vod.selectedEpisodeIndex = epIdx;

    const key = `vod:${vodSourceId}:${item.id}`;
    state.playback = {
      kind: 'vod',
      key,
      title: `${item.name} · ${ep.name}`,
      subtitle: `${item.sourceName ? `${item.sourceName} · ` : ''}${route.name}${item.remarks ? ` · ${item.remarks}` : ''}`,
      urls: [{ url: ep.url, label: route.name }],
      routeIndex: 0,
      usingProxy: false,
      proxyRetried: false,
      resumeTime,
      favMeta: {
        key,
        kind: 'vod',
        title: item.name,
        pic: item.pic,
        remarks: item.remarks,
        vodId: item.id,
        sourceId: vodSourceId,
      },
    };

    $('playingKindBadge').textContent = '点播';
    $('playingKindBadge').className = 'kind-pill';
    $('playingTitle').textContent = state.playback.title;
    $('playingSubtitle').textContent = state.playback.subtitle;

    renderVodDetail();
    recordHistoryEntry(resumeTime, 0);
    startPlaybackAttempt(shouldStartWithProxy({}, ep.url));
  }

  function playDirectStream(payload) {
    state.playback = {
      kind: 'direct',
      key: `direct:${payload.url}`,
      title: payload.name || '直连视频流',
      subtitle: payload.url,
      urls: [{ url: payload.url, label: '直连源' }],
      routeIndex: 0,
      usingProxy: false,
      proxyRetried: false,
      resumeTime: 0,
      favMeta: null,
    };

    $('playingKindBadge').textContent = '直连流';
    $('playingKindBadge').className = 'kind-pill';
    $('playingTitle').textContent = state.playback.title;
    $('playingSubtitle').textContent = payload.url;

    recordHistoryEntry(0, 0);
    startPlaybackAttempt(shouldStartWithProxy({}, payload.url));
  }

  async function recordHistoryEntry(currentTime = 0, duration = 0) {
    if (!state.playback.key) return;
    const item = {
      key: state.playback.key,
      kind: state.playback.kind,
      title: state.playback.title,
      subtitle: state.playback.subtitle,
      sourceId: state.playback.favMeta?.sourceId || state.activeSourceId,
      currentTime: Math.floor(currentTime || 0),
      duration: Math.floor(duration || 0),
      routeIndex: state.vod.selectedRouteIndex,
      episodeIndex: state.vod.selectedEpisodeIndex,
      vodId: state.vod.currentDetail?.id || '',
      channel: state.playback.favMeta?.channel || null,
      url: state.playback.urls[0]?.url || '',
    };
    try {
      const res = await apiJson('/api/history', {
        method: 'POST',
        body: JSON.stringify({ item }),
      });
      state.history = res.history || [];
    } catch {
      // Ignore background history write errors
    }
  }

  function getChannelEpg(channel) {
    const keys = [channel.tvgId, channel.tvgName, channel.name]
      .filter(Boolean)
      .map((s) => s.toLowerCase());
    for (const k of keys) {
      if (state.live.epgMap[k]) return state.live.epgMap[k];
    }
    return null;
  }

  function getFilteredChannels() {
    const q = state.live.search.trim().toLowerCase();
    const grp = state.live.selectedGroup;
    return state.live.channels.filter((ch) => {
      if (grp === '__FAV__') {
        if (!state.favorites.some((f) => f.key === ch.id)) return false;
      } else if (grp !== '__ALL__' && ch.group !== grp) {
        return false;
      }
      if (q && !ch.name.toLowerCase().includes(q) && !(ch.group || '').toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }

  function renderLiveGroups() {
    const wrap = $('liveGroupTabs');
    wrap.innerHTML = '';

    const tabs = [
      { id: '__ALL__', label: `全部 (${state.live.channels.length})` },
      { id: '__FAV__', label: '★ 收藏' },
      ...state.live.groups.map((g) => ({ id: g, label: g })),
    ];

    for (const t of tabs) {
      wrap.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: `group-tab ${state.live.selectedGroup === t.id ? 'active' : ''}`,
            onClick: () => {
              state.live.selectedGroup = t.id;
              state.live.visibleLimit = 250;
              renderLiveGroups();
              renderChannelList();
            },
          },
          t.label
        )
      );
    }
  }

  function renderChannelList() {
    const wrap = $('channelList');
    wrap.innerHTML = '';
    const filtered = getFilteredChannels();

    if (filtered.length === 0) {
      wrap.appendChild(el('div', { className: 'empty-hint' }, '当前分类下没有匹配的频道'));
      return;
    }

    const slice = filtered.slice(0, state.live.visibleLimit);
    for (const ch of slice) {
      const isFav = state.favorites.some((f) => f.key === ch.id);
      const isActive = state.playback.kind === 'live' && state.playback.key === ch.id;
      const epg = getChannelEpg(ch);
      const subParts = [ch.group || '默认'];
      if (ch.urls.length > 1) subParts.push(`${ch.urls.length}条线路`);
      if (epg?.current) subParts.push(`正播: ${epg.current.title}`);

      let logoNode;
      if (ch.logo && /^https?:\/\//i.test(ch.logo)) {
        logoNode = el('img', { className: 'ch-logo', alt: ch.name, loading: 'lazy' });
        setImgWithFallback(logoNode, ch.logo);
      } else {
        logoNode = el('div', { className: 'ch-logo' }, ch.name.slice(0, 2).toUpperCase());
      }

      const favBtn = el(
        'button',
        {
          type: 'button',
          className: `ch-fav-btn ${isFav ? 'active' : ''}`,
          title: isFav ? '取消收藏' : '收藏频道',
          onClick: async (e) => {
            e.stopPropagation();
            await toggleFavorite({
              key: ch.id,
              kind: 'live',
              title: ch.name,
              group: ch.group,
              logo: ch.logo,
              sourceId: state.activeSourceId,
              channel: ch,
            });
            renderChannelList();
          },
        },
        isFav ? '★' : '☆'
      );

      wrap.appendChild(
        el(
          'div',
          {
            className: `channel-item ${isActive ? 'active' : ''}`,
            onClick: () => playChannel(ch, 0),
          },
          logoNode,
          el(
            'div',
            { className: 'ch-info' },
            el('div', { className: 'ch-name' }, ch.name),
            el('div', { className: 'ch-sub' }, subParts.join(' · '))
          ),
          favBtn
        )
      );
    }

    if (filtered.length > slice.length) {
      wrap.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            onClick: () => {
              state.live.visibleLimit += 250;
              renderChannelList();
            },
          },
          `显示更多频道（还有 ${filtered.length - slice.length} 个）`
        )
      );
    }
  }

  function renderVodCategories() {
    const wrap = $('vodCategoryTabs');
    wrap.innerHTML = '';
    const cats = [{ id: '', name: '全部' }, ...state.vod.categories];
    for (const c of cats) {
      wrap.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: `group-tab ${state.vod.selectedCategory === c.id ? 'active' : ''}`,
            onClick: () => browseVod({ t: c.id, pg: 1, wd: '' }),
          },
          c.name
        )
      );
    }
  }

  function renderVodGrid() {
    const grid = $('vodGrid');
    grid.innerHTML = '';
    $('vodDetailView').classList.add('hidden');
    $('vodCatalogView').classList.remove('hidden');

    if (state.vod.items.length === 0) {
      grid.appendChild(el('div', { className: 'empty-hint' }, '没有检索到相关影视内容'));
    } else {
      for (const item of state.vod.items) {
        const poster = el('img', { className: 'vod-poster', alt: item.name, loading: 'lazy' });
        if (item.pic && /^https?:\/\//i.test(item.pic)) {
          setImgWithFallback(poster, item.pic);
        } else {
          poster.style.display = 'none';
        }
        const posterWrap = el('div', { className: 'vod-poster-wrap' }, poster);
        if (item.remarks) {
          posterWrap.appendChild(el('span', { className: 'vod-remarks' }, item.remarks));
        }

        const variantCount = item.variants?.length || 0;
        const subParts = [];
        if (variantCount > 1) subParts.push(`${variantCount} 个源`);
        else if (item.sourceName) subParts.push(item.sourceName);
        if (item.year) subParts.push(item.year);
        if (item.typeName) subParts.push(item.typeName);
        const sub = subParts.join(' · ') || '点播';
        grid.appendChild(
          el(
            'div',
            {
              className: 'vod-card',
              onClick: () => openVodItem(item),
            },
            posterWrap,
            el('div', { className: 'vod-card-title' }, item.name),
            el('div', { className: 'vod-card-sub' }, sub)
          )
        );
      }
    }

    $('vodPageInfo').textContent = state.vod.aggregateMode
      ? `聚合结果 ${state.vod.items.length} 部`
      : `第 ${state.vod.page} / ${Math.max(1, state.vod.pagecount)} 页`;
    $('vodPrevPageBtn').disabled = state.vod.aggregateMode || state.vod.page <= 1;
    $('vodNextPageBtn').disabled = state.vod.aggregateMode || state.vod.page >= state.vod.pagecount;
  }

  function renderVodDetail() {
    const item = state.vod.currentDetail;
    if (!item) return;

    $('vodCatalogView').classList.add('hidden');
    $('vodDetailView').classList.remove('hidden');
    $('vodDetailTitle').textContent = item.name;
    $('vodDetailMeta').textContent = [item.year, item.area, item.typeName, item.blurb]
      .filter(Boolean)
      .join(' · ');

    const variantWrap = $('vodSourceVariants');
    variantWrap.innerHTML = '';
    if (Array.isArray(item.variants) && item.variants.length > 1) {
      variantWrap.classList.remove('hidden');
      const currentSid = item.sourceId || state.vod.activeSourceId;
      for (const v of item.variants) {
        const q = v.quality;
        const qLabel = q ? q.label : '';
        const isHd = q && (q.pixels >= 1400000 || ['4K', '2K', '1080P', '720P'].includes(qLabel));
        const isBad = q && q.ok === false;
        const pillChildren = [v.sourceName];
        if (qLabel) {
          pillChildren.push(
            el(
              'span',
              { className: `q-tag ${isHd ? 'hd' : isBad ? 'bad' : ''}` },
              qLabel
            )
          );
        }
        variantWrap.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: `group-tab ${v.sourceId === currentSid ? 'active' : ''} ${isBad ? 'dimmed' : ''}`,
              title: q && q.width ? `${q.width}x${q.height} · ${q.latencyMs}ms` : '',
              onClick: () => {
                const switched = {
                  ...item,
                  id: v.id,
                  sourceId: v.sourceId,
                  sourceName: v.sourceName,
                  remarks: v.remarks || item.remarks,
                  routes: v.routes || [],
                  _qualityProbed: true,
                };
                openVodItem(switched, 0, state.vod.selectedEpisodeIndex, 0);
              },
            },
            ...pillChildren
          )
        );
      }
    } else {
      variantWrap.classList.add('hidden');
    }

    const routeTabs = $('vodRouteTabs');
    routeTabs.innerHTML = '';
    item.routes.forEach((r, idx) => {
      routeTabs.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: `group-tab ${idx === state.vod.selectedRouteIndex ? 'active' : ''}`,
            onClick: () => {
              const targetEp = Math.min(state.vod.selectedEpisodeIndex, r.episodes.length - 1);
              playVodEpisode(item, idx, Math.max(0, targetEp), 0);
            },
          },
          `${r.name} (${r.episodes.length})`
        )
      );
    });

    const epGrid = $('vodEpisodeGrid');
    epGrid.innerHTML = '';
    const route = item.routes[state.vod.selectedRouteIndex];
    if (!route || route.episodes.length === 0) {
      epGrid.appendChild(el('div', { className: 'empty-hint' }, '该线路暂无剧集'));
      return;
    }

    const currentVodKey = `vod:${item.sourceId || state.vod.activeSourceId || state.activeSourceId}:${item.id}`;
    route.episodes.forEach((ep, idx) => {
      const isPlaying =
        state.playback.kind === 'vod' &&
        state.playback.key === currentVodKey &&
        idx === state.vod.selectedEpisodeIndex;

      epGrid.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: `ep-btn ${isPlaying ? 'active' : ''}`,
            title: ep.name,
            onClick: () => playVodEpisode(item, state.vod.selectedRouteIndex, idx, 0),
          },
          ep.name
        )
      );
    });
  }

  async function probeAndSortVariants(item) {
    if (!Array.isArray(item.variants) || item.variants.length <= 1 || item._qualityProbed) {
      return;
    }
    const probes = [];
    for (const v of item.variants) {
      const ep =
        v.routes?.flatMap((r) => r.episodes).find((e) => e.isDirectStream) ||
        v.routes?.[0]?.episodes?.[0];
      if (ep?.url) {
        probes.push({ key: v.sourceId, url: ep.url });
      }
    }
    if (probes.length === 0) {
      item._qualityProbed = true;
      return;
    }

    showToast(`正在检测 ${probes.length} 个片源画质，自动挑选最高清晰度...`);
    try {
      const res = await apiJson('/api/vod/probe-quality', {
        method: 'POST',
        body: JSON.stringify({ probes }),
      });
      const byKey = new Map((res.results || []).map((r) => [r.key, r]));
      for (const v of item.variants) {
        v.quality = byKey.get(v.sourceId) || { ok: false, pixels: 0, bandwidth: 0, label: '未知', latencyMs: 9999 };
      }
      item.variants.sort((a, b) => {
        const qa = a.quality || {};
        const qb = b.quality || {};
        if (Boolean(qa.ok) !== Boolean(qb.ok)) return qa.ok ? -1 : 1;
        if ((qb.pixels || 0) !== (qa.pixels || 0)) return (qb.pixels || 0) - (qa.pixels || 0);
        if ((qb.bandwidth || 0) !== (qa.bandwidth || 0)) return (qb.bandwidth || 0) - (qa.bandwidth || 0);
        return (qa.latencyMs || 9999) - (qb.latencyMs || 9999);
      });
      item._qualityProbed = true;
    } catch {
      item._qualityProbed = true;
    }
  }

  async function openVodItem(item, preferredRouteIdx = null, preferredEpIdx = null, resumeTime = 0) {
    try {
      let chosenItem = item;
      if (preferredRouteIdx === null && Array.isArray(item.variants) && item.variants.length > 1 && !item._qualityProbed) {
        await probeAndSortVariants(item);
        const best = item.variants[0];
        if (best && best.quality?.ok) {
          chosenItem = {
            ...item,
            id: best.id,
            sourceId: best.sourceId,
            sourceName: best.sourceName,
            remarks: best.remarks || item.remarks,
            routes: best.routes || [],
            _qualityProbed: true,
          };
          if (best.quality.pixels > 0) {
            showToast(`已自动优选最高画质: ${best.sourceName} · ${best.quality.label}`);
          }
        }
      }

      const targetSourceId = chosenItem.sourceId || state.vod.activeSourceId || state.activeSourceId;
      let fullItem = chosenItem;
      if (!fullItem.routes || fullItem.routes.length === 0) {
        showToast('正在加载剧集列表...');
        const res = await apiJson(
          `/api/vod/detail?sourceId=${encodeURIComponent(targetSourceId)}&ids=${encodeURIComponent(chosenItem.id)}`
        );
        fullItem = {
          ...res.item,
          sourceId: targetSourceId,
          sourceName: chosenItem.sourceName,
          variants: chosenItem.variants,
          _qualityProbed: chosenItem._qualityProbed,
        };
      }
      if (!fullItem.routes || fullItem.routes.length === 0) {
        showToast('该影片没有解析到可播放剧集', true);
        return;
      }

      const key = `vod:${targetSourceId}:${fullItem.id}`;
      const prevHist = state.history.find((h) => h.key === key);
      const rIdx =
        preferredRouteIdx !== null
          ? preferredRouteIdx
          : prevHist && fullItem.routes[prevHist.routeIndex]
            ? prevHist.routeIndex
            : 0;
      const eIdx =
        preferredEpIdx !== null
          ? preferredEpIdx
          : prevHist && fullItem.routes[rIdx]?.episodes[prevHist.episodeIndex]
            ? prevHist.episodeIndex
            : 0;
      const safeEpIdx = Math.min(eIdx, Math.max(0, (fullItem.routes[rIdx]?.episodes?.length || 1) - 1));
      const startSec = resumeTime || (preferredEpIdx === null && prevHist ? prevHist.currentTime || 0 : 0);

      playVodEpisode(fullItem, rIdx, safeEpIdx, startSec);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function searchAllVod(wd) {
    const keyword = String(wd || '').trim();
    if (!keyword) {
      showToast('请输入影片名称再聚合搜索', true);
      return;
    }
    const searchBtn = $('vodSearchBtn');
    searchBtn.disabled = true;
    searchBtn.textContent = '搜索中...';
    try {
      state.vod.aggregateMode = true;
      state.vod.search = keyword;
      state.vod.selectedCategory = '';
      renderVodCategories();
      const data = await apiJson(`/api/vod/search-all?wd=${encodeURIComponent(keyword)}`);
      state.vod.items = data.items || [];
      state.vod.page = 1;
      state.vod.pagecount = 1;
      renderVodGrid();
      showToast(`已从 ${data.respondedSources}/${data.queriedSources} 个点播源搜到 ${state.vod.items.length} 部结果`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      searchBtn.disabled = false;
      searchBtn.textContent = '搜索';
    }
  }

  async function browseVod({ t = state.vod.selectedCategory, pg = 1, wd = state.vod.search } = {}) {
    const targetSourceId = state.vod.activeSourceId || state.activeSourceId;
    if (!targetSourceId) return;
    try {
      state.vod.aggregateMode = false;
      state.vod.selectedCategory = t;
      state.vod.page = pg;
      state.vod.search = wd;
      renderVodCategories();

      const params = new URLSearchParams({
        sourceId: targetSourceId,
        pg: String(pg),
      });
      if (t) params.set('t', t);
      if (wd) params.set('wd', wd);

      const data = await apiJson(`/api/vod/browse?${params.toString()}`);
      if (Array.isArray(data.categories) && data.categories.length > 0) {
        state.vod.categories = data.categories;
        renderVodCategories();
      }
      state.vod.items = data.items || [];
      state.vod.page = data.page || pg;
      state.vod.pagecount = data.pagecount || 1;
      renderVodGrid();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function updateQuickModeButtons() {
    const hasLive = state.sources.some((s) => s.kind === 'live');
    const hasVod = state.sources.some((s) => s.kind === 'vod');
    const liveBtn = $('quickLiveBtn');
    const vodBtn = $('quickVodBtn');
    liveBtn.classList.toggle('hidden', !hasLive);
    vodBtn.classList.toggle('hidden', !hasVod);
    liveBtn.classList.toggle('btn-soft-active', state.panelView === 'live');
    vodBtn.classList.toggle('btn-soft-active', state.panelView === 'vod');
  }

  function switchPanelView(view) {
    state.panelView = view;
    $('emptyPanel').classList.toggle('hidden', view !== 'empty');
    $('livePanel').classList.toggle('hidden', view !== 'live');
    $('vodPanel').classList.toggle('hidden', view !== 'vod');
    $('collectionPanel').classList.toggle('hidden', view !== 'collection');
    updateQuickModeButtons();
  }

  function renderCollectionPanel(mode) {
    state.collectionMode = mode;
    switchPanelView('collection');
    $('collectionTitle').textContent = mode === 'history' ? '观看历史' : '我的收藏';
    $('clearHistoryBtn').classList.toggle('hidden', mode !== 'history');

    const list = mode === 'history' ? state.history : state.favorites;
    const wrap = $('collectionList');
    wrap.innerHTML = '';

    if (list.length === 0) {
      wrap.appendChild(el('div', { className: 'empty-hint' }, mode === 'history' ? '暂无观看记录' : '暂无收藏项目'));
      return;
    }

    for (const entry of list) {
      const sub =
        entry.kind === 'vod' && entry.currentTime > 0
          ? `${entry.subtitle || '点播'} · 已看 ${Math.floor(entry.currentTime / 60)}分${entry.currentTime % 60}秒`
          : entry.subtitle || entry.group || entry.kind;

      wrap.appendChild(
        el(
          'div',
          {
            className: 'channel-item',
            onClick: async () => {
              if (entry.kind === 'live' && entry.channel) {
                if (entry.sourceId && entry.sourceId !== state.activeSourceId) {
                  await activateSource(entry.sourceId, false);
                }
                playChannel(entry.channel, 0);
              } else if (entry.kind === 'vod' && entry.vodId) {
                if (entry.sourceId && entry.sourceId !== state.activeSourceId) {
                  await activateSource(entry.sourceId, false);
                }
                switchPanelView('vod');
                openVodItem(
                  { id: entry.vodId, sourceId: entry.sourceId, name: entry.title.split(' · ')[0], pic: entry.pic || '', remarks: entry.remarks || '' },
                  entry.routeIndex || 0,
                  entry.episodeIndex || 0,
                  entry.currentTime || 0
                );
              } else if (entry.url) {
                playDirectStream({ name: entry.title, url: entry.url });
              }
            },
          },
          el('div', { className: 'ch-logo' }, entry.kind === 'live' ? '台' : entry.kind === 'vod' ? '影' : '流'),
          el(
            'div',
            { className: 'ch-info' },
            el('div', { className: 'ch-name' }, entry.title),
            el('div', { className: 'ch-sub' }, sub)
          )
        )
      );
    }
  }

  async function toggleFavorite(item) {
    const res = await apiJson('/api/favorites', {
      method: 'POST',
      body: JSON.stringify({ item }),
    });
    state.favorites = res.favorites || [];
    updateFavoriteButton();
  }

  async function loadEpgIfPresent(epgUrl) {
    state.live.epgMap = {};
    if (!epgUrl) return;
    try {
      const res = await apiJson(`/api/epg?url=${encodeURIComponent(epgUrl)}`);
      state.live.epgMap = res.epg || {};
      renderChannelList();
    } catch {
      // Ignore EPG fetch failures silently
    }
  }

  function applyLoadedSourceResult(result, autoStartFirst = false) {
    if (!result || !result.source) {
      switchPanelView('empty');
      return;
    }

    state.activeSource = result.source;
    state.activeSourceId = result.source.id;
    $('activeSourceName').textContent = result.source.name;
    $('activeSourceType').classList.remove('hidden');
    $('activeSourceType').textContent =
      result.source.kind === 'live' ? '直播' : result.source.kind === 'vod' ? '点播' : '直连';
    $('refreshSourceBtn').classList.toggle('hidden', result.source.kind === 'direct' || result.source.isLocalFile);

    if (result.source.url) {
      $('sourceUrlInput').value = result.source.url;
    }

    if (result.warning) {
      showToast(result.warning, true);
    }

    const payload = result.payload;
    if (!payload) {
      switchPanelView('empty');
      return;
    }

    if (result.source.kind === 'live') {
      state.live.channels = payload.channels || [];
      state.live.groups = payload.groups || [];
      state.live.selectedGroup = '__ALL__';
      state.live.search = '';
      state.live.visibleLimit = 250;
      $('channelSearchInput').value = '';
      switchPanelView('live');
      renderLiveGroups();
      renderChannelList();
      loadEpgIfPresent(result.source.epgUrl || payload.epgUrl);

      if (autoStartFirst && state.live.channels.length > 0) {
        const firstReal =
          state.live.channels.find((ch) => !/更新时间|公告|说明/.test(ch.group || '')) ||
          state.live.channels[0];
        playChannel(firstReal, 0);
      }
      return;
    }

    if (result.source.kind === 'vod') {
      state.vod.activeSourceId = result.source.id;
      state.vod.aggregateMode = false;
      state.vod.categories = payload.categories || [];
      state.vod.items = payload.items || [];
      state.vod.selectedCategory = '';
      state.vod.search = '';
      state.vod.page = payload.page || 1;
      state.vod.pagecount = payload.pagecount || 1;
      state.vod.currentDetail = null;
      $('vodSearchInput').value = '';
      switchPanelView('vod');
      renderVodCategories();
      renderVodGrid();

      if (autoStartFirst && state.vod.items.length > 0 && state.vod.items[0].routes?.length > 0) {
        openVodItem(state.vod.items[0]);
      }
      return;
    }

    // Direct stream
    switchPanelView('empty');
    if (autoStartFirst) {
      playDirectStream(payload);
    }
  }

  async function refreshStateOnly() {
    const data = await apiJson('/api/state');
    state.sources = data.sources || [];
    state.activeSourceId = data.activeSourceId || null;
    state.favorites = data.favorites || [];
    state.history = data.history || [];
    state.settings = data.settings || state.settings;
    $('sourceCountBadge').textContent = String(state.sources.length);
    updateTransportButton();
    updateFavoriteButton();
    updateQuickModeButtons();
  }

  function renderSavedSourcesModal() {
    const filterWrap = $('savedSourcesFilter');
    filterWrap.innerHTML = '';
    const vodCnt = state.sources.filter((s) => s.kind === 'vod').length;
    const liveCnt = state.sources.filter((s) => s.kind === 'live').length;
    const filterTabs = [
      { id: 'all', label: `全部 (${state.sources.length})` },
      { id: 'vod', label: `🎬 点播 (${vodCnt})` },
      { id: 'live', label: `📺 直播 (${liveCnt})` },
    ];
    for (const tab of filterTabs) {
      filterWrap.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: `group-tab ${state.sourcesModalFilter === tab.id ? 'active' : ''}`,
            onClick: () => {
              state.sourcesModalFilter = tab.id;
              renderSavedSourcesModal();
            },
          },
          tab.label
        )
      );
    }

    const wrap = $('savedSourcesList');
    wrap.innerHTML = '';

    const q = state.sourcesModalSearch.trim().toLowerCase();
    const filtered = state.sources.filter((src) => {
      if (state.sourcesModalFilter !== 'all' && src.kind !== state.sourcesModalFilter) return false;
      if (q && !src.name.toLowerCase().includes(q) && !(src.url || '').toLowerCase().includes(q)) return false;
      return true;
    });

    if (filtered.length === 0) {
      wrap.appendChild(el('div', { className: 'empty-hint' }, '没有匹配的播放源'));
      return;
    }

    for (const src of filtered) {
      const isCurrent = src.id === state.activeSourceId;
      const badge = src.kind === 'live' ? '直播' : src.kind === 'vod' ? '点播' : '直连';
      wrap.appendChild(
        el(
          'div',
          { className: `saved-source-row ${isCurrent ? 'active' : ''}` },
          el(
            'div',
            { className: 'saved-source-meta' },
            el(
              'div',
              { className: 'saved-source-name' },
              el('span', { className: 'kind-pill muted' }, badge),
              src.name
            ),
            el('div', { className: 'saved-source-url' }, src.url || '本地导入源')
          ),
          el(
            'div',
            { className: 'saved-source-actions' },
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-xs btn-primary',
                onClick: async () => {
                  closeModal('sourcesModal');
                  await activateSource(src.id, false, true);
                },
              },
              isCurrent ? '重新加载' : '切换使用'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-xs btn-danger',
                onClick: async () => {
                  await apiJson(`/api/sources/${encodeURIComponent(src.id)}`, { method: 'DELETE' });
                  await refreshStateOnly();
                  renderSavedSourcesModal();
                  if (state.sources.length === 0) {
                    state.activeSource = null;
                    $('activeSourceName').textContent = '未配置';
                    $('activeSourceType').classList.add('hidden');
                    switchPanelView('empty');
                  } else if (src.id === state.activeSourceId || !state.activeSource) {
                    if (state.activeSourceId) await activateSource(state.activeSourceId, false, false);
                  }
                },
              },
              '删除'
            )
          )
        )
      );
    }
  }

  async function activateSource(id, refresh = false, autoStart = false) {
    try {
      showToast(refresh ? '正在刷新播放源...' : '正在加载播放源...');
      const result = await apiJson('/api/sources/activate', {
        method: 'POST',
        body: JSON.stringify({ id, refresh }),
      });
      await refreshStateOnly();
      applyLoadedSourceResult(result, autoStart);
      showToast(`已加载「${result.source.name}」`);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function submitLoadSource({ url = '', rawContent = '', name = '' }) {
    const loadBtn = $('loadBtn');
    loadBtn.disabled = true;
    loadBtn.textContent = '加载中...';
    try {
      const result = await apiJson('/api/sources/load', {
        method: 'POST',
        body: JSON.stringify({ url, rawContent, name }),
      });
      await refreshStateOnly();
      applyLoadedSourceResult(result, true);

      if (result.kind === 'subscription' && result.subscription) {
        const sub = result.subscription;
        const skipMsg = sub.skippedCount ? `，跳过 ${sub.skippedCount} 条不兼容站点` : '';
        showToast(`已导入直播 ${sub.liveCount} 项、点播 ${sub.vodCount} 项${skipMsg}`);
      } else if (result.kind === 'live') {
        showToast(`已加载 ${result.payload.channels.length} 个频道并开始播放`);
      } else if (result.kind === 'vod') {
        showToast(`点播源已就绪（共 ${result.payload.items.length} 条当前页结果）`);
      } else {
        showToast('直连流已开始播放');
      }
    } catch (err) {
      showToast(err.message, true);
    } finally {
      loadBtn.disabled = false;
      loadBtn.textContent = '加载并播放';
    }
  }

  function bindEvents() {
    $('quickLoadForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const url = $('sourceUrlInput').value.trim();
      if (!url) {
        showToast('请先输入播放源地址', true);
        return;
      }
      submitLoadSource({ url });
    });

    $('openImportBtn').addEventListener('click', () => openModal('importModal'));
    $('overlayImportBtn').addEventListener('click', () => openModal('importModal'));
    $('overlayGuideBtn').addEventListener('click', () => openModal('guideModal'));

    $('importFileInput').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (!$('importNameInput').value.trim()) {
        $('importNameInput').value = file.name.replace(/\.[^.]+$/, '');
      }
      const reader = new FileReader();
      reader.onload = () => {
        $('importRawTextarea').value = String(reader.result || '');
      };
      reader.readAsText(file, 'utf-8');
    });

    $('submitImportBtn').addEventListener('click', async () => {
      const rawContent = $('importRawTextarea').value.trim();
      const name = $('importNameInput').value.trim();
      if (!rawContent) {
        showToast('请选择文件或粘贴源内容', true);
        return;
      }
      closeModal('importModal');
      await submitLoadSource({ rawContent, name });
    });

    $('openSourcesBtn').addEventListener('click', () => {
      state.sourcesModalSearch = '';
      $('savedSourcesSearch').value = '';
      renderSavedSourcesModal();
      openModal('sourcesModal');
    });

    $('savedSourcesSearch').addEventListener('input', (e) => {
      state.sourcesModalSearch = e.target.value;
      renderSavedSourcesModal();
    });

    $('quickLiveBtn').addEventListener('click', async () => {
      const liveSrc =
        (state.activeSource?.kind === 'live' ? state.activeSource : null) ||
        state.sources.find((s) => s.kind === 'live');
      if (!liveSrc) return;
      if (state.activeSourceId === liveSrc.id && state.live.channels.length > 0) {
        switchPanelView('live');
      } else {
        await activateSource(liveSrc.id, false, false);
      }
    });

    $('quickVodBtn').addEventListener('click', async () => {
      const vodSrc =
        (state.activeSource?.kind === 'vod' ? state.activeSource : null) ||
        state.sources.find((s) => s.kind === 'vod');
      if (!vodSrc) return;
      if (state.activeSourceId === vodSrc.id && state.vod.items.length > 0) {
        switchPanelView('vod');
      } else {
        await activateSource(vodSrc.id, false, false);
      }
    });

    $('openSettingsBtn').addEventListener('click', () => {
      $('settingsProxyMode').value = state.settings.proxyMode || 'auto';
      $('settingsOutboundProxy').value = state.settings.outboundProxy || '';
      openModal('settingsModal');
    });

    $('saveSettingsBtn').addEventListener('click', async () => {
      try {
        const res = await apiJson('/api/settings', {
          method: 'POST',
          body: JSON.stringify({
            proxyMode: $('settingsProxyMode').value,
            outboundProxy: $('settingsOutboundProxy').value,
          }),
        });
        state.settings = res.settings;
        updateTransportButton();
        closeModal('settingsModal');
        showToast('设置已保存');
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });

    document.querySelectorAll('.modal').forEach((modal) => {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.add('hidden');
      });
    });

    $('channelSearchInput').addEventListener('input', (e) => {
      state.live.search = e.target.value;
      state.live.visibleLimit = 250;
      renderChannelList();
    });

    $('vodSearchForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const kw = $('vodSearchInput').value.trim();
      const scope = $('vodSearchScope').value;
      if (scope === 'all' && kw) {
        searchAllVod(kw);
      } else {
        browseVod({ t: '', pg: 1, wd: kw });
      }
    });

    $('vodPrevPageBtn').addEventListener('click', () => {
      if (state.vod.page > 1) browseVod({ pg: state.vod.page - 1 });
    });

    $('vodNextPageBtn').addEventListener('click', () => {
      if (state.vod.page < state.vod.pagecount) browseVod({ pg: state.vod.page + 1 });
    });

    $('backToCatalogBtn').addEventListener('click', () => {
      renderVodGrid();
    });

    $('refreshSourceBtn').addEventListener('click', () => {
      if (state.activeSourceId) activateSource(state.activeSourceId, true, false);
    });

    $('tabHistoryBtn').addEventListener('click', () => renderCollectionPanel('history'));
    $('tabFavBtn').addEventListener('click', () => renderCollectionPanel('favorites'));

    $('backFromCollectionBtn').addEventListener('click', () => {
      if (state.activeSource?.kind === 'live') switchPanelView('live');
      else if (state.activeSource?.kind === 'vod') switchPanelView('vod');
      else switchPanelView('empty');
    });

    $('clearHistoryBtn').addEventListener('click', async () => {
      await apiJson('/api/history', { method: 'POST', body: JSON.stringify({ clear: true }) });
      state.history = [];
      renderCollectionPanel('history');
    });

    $('qualitySelect').addEventListener('change', (e) => {
      if (!hlsInstance) return;
      const lvl = Number(e.target.value);
      hlsInstance.currentLevel = Number.isNaN(lvl) ? -1 : lvl;
      showToast(lvl === -1 ? '画质已切换为自动' : `画质已切换为 ${e.target.selectedOptions[0]?.textContent || ''}`);
    });

    $('speedSelect').addEventListener('change', (e) => {
      $('videoPlayer').playbackRate = Number(e.target.value) || 1;
    });

    $('toggleTransportBtn').addEventListener('click', () => {
      if (!state.playback.urls.length) return;
      state.playback.proxyRetried = true;
      startPlaybackAttempt(!state.playback.usingProxy);
    });

    $('retryProxyBtn').addEventListener('click', () => {
      state.playback.proxyRetried = true;
      startPlaybackAttempt(true);
    });

    $('retryNextRouteBtn').addEventListener('click', () => {
      if (state.playback.urls.length <= 1) return;
      state.playback.routeIndex = (state.playback.routeIndex + 1) % state.playback.urls.length;
      state.playback.proxyRetried = false;
      const next = state.playback.urls[state.playback.routeIndex];
      startPlaybackAttempt(shouldStartWithProxy(next.headers, next.url));
    });

    $('favoriteCurrentBtn').addEventListener('click', async () => {
      if (!state.playback.favMeta) return;
      await toggleFavorite(state.playback.favMeta);
      if (state.panelView === 'live') renderChannelList();
    });

    $('prevItemBtn').addEventListener('click', () => {
      if (state.playback.kind === 'live') {
        const list = getFilteredChannels();
        const idx = list.findIndex((c) => c.id === state.playback.key);
        if (idx > 0) playChannel(list[idx - 1], 0);
      } else if (state.playback.kind === 'vod' && state.vod.currentDetail) {
        if (state.vod.selectedEpisodeIndex > 0) {
          playVodEpisode(state.vod.currentDetail, state.vod.selectedRouteIndex, state.vod.selectedEpisodeIndex - 1);
        }
      }
    });

    $('nextItemBtn').addEventListener('click', () => {
      if (state.playback.kind === 'live') {
        const list = getFilteredChannels();
        const idx = list.findIndex((c) => c.id === state.playback.key);
        if (idx !== -1 && idx < list.length - 1) playChannel(list[idx + 1], 0);
      } else if (state.playback.kind === 'vod' && state.vod.currentDetail) {
        const route = state.vod.currentDetail.routes[state.vod.selectedRouteIndex];
        if (route && state.vod.selectedEpisodeIndex < route.episodes.length - 1) {
          playVodEpisode(state.vod.currentDetail, state.vod.selectedRouteIndex, state.vod.selectedEpisodeIndex + 1);
        }
      }
    });

    const video = $('videoPlayer');
    video.addEventListener('ended', () => {
      if (state.playback.kind === 'vod' && state.vod.currentDetail) {
        const route = state.vod.currentDetail.routes[state.vod.selectedRouteIndex];
        if (route && state.vod.selectedEpisodeIndex < route.episodes.length - 1) {
          showToast('即将自动播放下一集...');
          playVodEpisode(state.vod.currentDetail, state.vod.selectedRouteIndex, state.vod.selectedEpisodeIndex + 1);
        }
      }
    });

    video.addEventListener('pause', () => {
      if (state.playback.kind === 'vod' && video.currentTime > 2) {
        recordHistoryEntry(video.currentTime, video.duration);
      }
    });

    historyTimer = setInterval(() => {
      if (state.playback.kind === 'vod' && !video.paused && video.currentTime > 2) {
        recordHistoryEntry(video.currentTime, video.duration);
      }
    }, 8000);
  }

  async function init() {
    bindEvents();
    try {
      await refreshStateOnly();
      if (state.activeSourceId) {
        await activateSource(state.activeSourceId, false, false);
      }
    } catch (err) {
      showToast(`初始化失败: ${err.message}`, true);
    }
  }

  window.addEventListener('beforeunload', () => clearInterval(historyTimer));
  document.addEventListener('DOMContentLoaded', init);
})();
