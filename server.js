const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { URL } = require('url');

const { loadState, saveState, STATE_FILE } = require('./lib/storage');
const {
  makeId,
  cleanCmsUrl,
  parseAppleCmsJson,
  parseAppleCmsXml,
  parseXmltvEpg,
  detectAndParseSource,
  parseM3u8QualityInfo,
} = require('./lib/parsers');
const {
  isValidHttpUrl,
  fetchUpstreamBuffer,
  fetchSourcePreview,
  proxyStream,
} = require('./lib/http-client');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readRequestJson(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy(new Error('请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

function buildCmsQueryUrl(baseUrl, params = {}) {
  const u = new URL(baseUrl);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      u.searchParams.set(k, String(v).trim());
    }
  }
  return u.toString();
}

function parseCmsResponse(text) {
  const trimmed = String(text || '').replace(/^\uFEFF/, '').trim();
  if (trimmed.startsWith('{')) {
    try {
      return parseAppleCmsJson(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return parseAppleCmsXml(trimmed);
}

function checkBasicAuth(req, expectedPassword) {
  if (!expectedPassword) return true;
  const authHeader = String(req.headers.authorization || '');
  if (!authHeader.startsWith('Basic ')) return false;
  let decoded = '';
  try {
    decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const colonIdx = decoded.indexOf(':');
  const provided = colonIdx === -1 ? decoded : decoded.slice(colonIdx + 1);
  const a = Buffer.from(provided);
  const b = Buffer.from(String(expectedPassword));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createAppServer(options = {}) {
  const stateFile = options.stateFile || STATE_FILE;
  const playlistDir = options.playlistDir || path.join(path.dirname(stateFile), 'playlists');
  const seedDefault = options.seedDefault !== false;
  const accessPassword = options.password !== undefined ? options.password : (process.env.PASSWORD || '');
  const blockPrivate =
    options.blockPrivate !== undefined
      ? Boolean(options.blockPrivate)
      : process.env.PUBLIC_MODE === '1' || process.env.BLOCK_PRIVATE_PROXY === '1';
  const epgCache = new Map();
  let boundPort = Number(options.port || process.env.PORT || 8080);

  function readState() {
    return loadState(stateFile, { seedDefault });
  }

  function fetchSafeBuffer(url, opts = {}) {
    return fetchUpstreamBuffer(url, { blockPrivate, ...opts });
  }

  function previewSafeSource(url, opts = {}) {
    return fetchSourcePreview(url, { blockPrivate, ...opts });
  }

  function ensurePlaylistDir() {
    if (!fs.existsSync(playlistDir)) {
      fs.mkdirSync(playlistDir, { recursive: true });
    }
  }

  function savePlaylistCache(sourceId, payload) {
    ensurePlaylistDir();
    fs.writeFileSync(path.join(playlistDir, `${sourceId}.json`), JSON.stringify(payload), 'utf8');
  }

  function loadPlaylistCache(sourceId) {
    const file = path.join(playlistDir, `${sourceId}.json`);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }

  function removePlaylistCache(sourceId) {
    const file = path.join(playlistDir, `${sourceId}.json`);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  }

  async function fetchVodCatalog(baseUrl, { t = '', pg = 1, wd = '' } = {}, outboundProxy = '', timeoutMs = 12000) {
    const cleanUrl = cleanCmsUrl(baseUrl);
    const listUrl = buildCmsQueryUrl(cleanUrl, {
      ac: 'videolist',
      pg,
      t,
      wd,
    });
    const res = await fetchSafeBuffer(listUrl, { outboundProxy, timeoutMs });
    if (res.status >= 400) {
      throw new Error(`采集站返回 HTTP ${res.status}`);
    }
    let parsed = parseCmsResponse(res.text);
    if (!parsed) {
      throw new Error('采集站返回内容无法解析为苹果 CMS 数据');
    }

    // Some CMS endpoints only include `class` categories on `ac=list`
    if (parsed.categories.length === 0 && !wd && Number(pg) === 1 && !t) {
      try {
        const catRes = await fetchSafeBuffer(buildCmsQueryUrl(cleanUrl, { ac: 'list', pg: 1 }), {
          outboundProxy,
          timeoutMs: Math.min(timeoutMs, 8000),
        });
        const catParsed = parseCmsResponse(catRes.text);
        if (catParsed && catParsed.categories.length > 0) {
          parsed.categories = catParsed.categories;
        }
      } catch {
        // Ignore secondary category lookup failure
      }
    }

    return parsed;
  }

  async function searchAllVodSources(vodSources, wd, outboundProxy = '') {
    const concurrency = 8;
    const mergedMap = new Map();
    let cursor = 0;
    let successSources = 0;

    async function worker() {
      while (cursor < vodSources.length) {
        const idx = cursor;
        cursor += 1;
        const src = vodSources[idx];
        try {
          const parsed = await fetchVodCatalog(src.url, { pg: 1, wd }, outboundProxy, 5000);
          successSources += 1;
          for (const item of parsed.items) {
            const normKey = `${item.name.trim().toLowerCase()}`;
            const variant = {
              sourceId: src.id,
              sourceName: src.name,
              id: item.id,
              remarks: item.remarks,
              routes: item.routes || [],
            };
            const existing = mergedMap.get(normKey);
            if (existing) {
              if (!existing.pic && item.pic) existing.pic = item.pic;
              if (!existing.year && item.year) existing.year = item.year;
              if (!existing.area && item.area) existing.area = item.area;
              if (!existing.blurb && item.blurb) existing.blurb = item.blurb;
              existing.variants.push(variant);
            } else {
              mergedMap.set(normKey, {
                ...item,
                sourceId: src.id,
                sourceName: src.name,
                variants: [variant],
              });
            }
          }
        } catch {
          // Skip unreachable or slow source without blocking aggregate results
        }
      }
    }

    const workers = Array.from({ length: Math.min(concurrency, vodSources.length) }, () => worker());
    await Promise.all(workers);

    const items = Array.from(mergedMap.values()).sort((a, b) => b.variants.length - a.variants.length);
    return {
      items,
      queriedSources: vodSources.length,
      respondedSources: successSources,
    };
  }

  async function probeStreamsQuality(probes, outboundProxy = '') {
    const list = Array.isArray(probes) ? probes.slice(0, 40) : [];
    const results = new Array(list.length);
    const concurrency = 10;
    let cursor = 0;

    async function worker() {
      while (cursor < list.length) {
        const idx = cursor;
        cursor += 1;
        const item = list[idx];
        const url = String(item?.url || '').trim();
        const key = String(item?.key || item?.sourceId || idx);

        if (!isValidHttpUrl(url)) {
          results[idx] = { key, ok: false, width: 0, height: 0, pixels: 0, bandwidth: 0, label: '无效', latencyMs: 9999 };
          continue;
        }

        const start = Date.now();
        try {
          const preview = await previewSafeSource(url, {
            outboundProxy,
            timeoutMs: 3500,
            maxBytes: 256 * 1024,
          });
          const latencyMs = Date.now() - start;
          if (preview.status >= 400) {
            results[idx] = { key, ok: false, width: 0, height: 0, pixels: 0, bandwidth: 0, label: '失效', latencyMs };
            continue;
          }
          if (preview.isBinaryStream) {
            results[idx] = { key, ok: true, width: 0, height: 0, pixels: 0, bandwidth: 0, label: '直连流', latencyMs };
            continue;
          }
          if (!/#EXTM3U/i.test(preview.text)) {
            results[idx] = { key, ok: false, width: 0, height: 0, pixels: 0, bandwidth: 0, label: '非流', latencyMs };
            continue;
          }
          const q = parseM3u8QualityInfo(preview.text);
          results[idx] = { key, ok: true, ...q, latencyMs };
        } catch {
          results[idx] = {
            key,
            ok: false,
            width: 0,
            height: 0,
            pixels: 0,
            bandwidth: 0,
            label: '超时',
            latencyMs: Date.now() - start,
          };
        }
      }
    }

    const workers = Array.from({ length: Math.min(concurrency, list.length) }, () => worker());
    await Promise.all(workers);
    return results;
  }

  async function fetchVodDetail(baseUrl, ids, outboundProxy = '') {
    const cleanUrl = cleanCmsUrl(baseUrl);
    for (const ac of ['detail', 'videolist']) {
      const detailUrl = buildCmsQueryUrl(cleanUrl, { ac, ids });
      const res = await fetchSafeBuffer(detailUrl, { outboundProxy, timeoutMs: 12000 });
      if (res.status >= 400) continue;
      const parsed = parseCmsResponse(res.text);
      if (parsed && parsed.items.length > 0 && parsed.items[0].routes.length > 0) {
        return parsed.items[0];
      }
    }
    throw new Error('未能获取该影片的播放线路与剧集');
  }

  function upsertSource(state, entry) {
    const now = Date.now();
    const existingIdx = state.sources.findIndex((s) => s.id === entry.id || (entry.url && s.url === entry.url && s.kind === entry.kind));
    if (existingIdx !== -1) {
      const merged = {
        ...state.sources[existingIdx],
        ...entry,
        lastLoadedAt: now,
      };
      state.sources[existingIdx] = merged;
      return merged;
    }
    const created = {
      addedAt: now,
      lastLoadedAt: now,
      ...entry,
    };
    state.sources.unshift(created);
    return created;
  }

  async function resolveLivePayload(source, state, forceRefresh = false) {
    if (!forceRefresh) {
      const cached = loadPlaylistCache(source.id);
      if (cached && Array.isArray(cached.channels) && cached.channels.length > 0) {
        if (!source.url || source.isLocalFile) return cached;
      }
    }
    if (source.url && isValidHttpUrl(source.url)) {
      const preview = await previewSafeSource(source.url, {
        outboundProxy: state.settings.outboundProxy,
        timeoutMs: 15000,
      });
      if (preview.status >= 400) {
        throw new Error(`源站返回 HTTP ${preview.status}`);
      }
      const parsed = detectAndParseSource(preview.text, preview.finalUrl, preview.contentType);
      if (parsed.kind !== 'live') {
        throw new Error('该链接当前未返回有效的直播频道列表');
      }
      savePlaylistCache(source.id, parsed);
      source.channelCount = parsed.channels.length;
      if (parsed.epgUrl) source.epgUrl = parsed.epgUrl;
      source.lastLoadedAt = Date.now();
      saveState(state, stateFile);
      return parsed;
    }
    const fallback = loadPlaylistCache(source.id);
    if (fallback) return fallback;
    throw new Error('无法读取该本地源内容，请重新导入');
  }

  async function activateAndLoadSource(source, state, forceRefresh = false) {
    state.activeSourceId = source.id;
    saveState(state, stateFile);

    if (source.kind === 'live') {
      const payload = await resolveLivePayload(source, state, forceRefresh);
      return { source, payload };
    }
    if (source.kind === 'vod') {
      const payload = await fetchVodCatalog(source.url, { pg: 1 }, state.settings.outboundProxy);
      return { source, payload };
    }
    return {
      source,
      payload: {
        kind: 'direct',
        format: source.format || 'stream',
        url: source.url,
        name: source.name,
      },
    };
  }

  async function handleLoadSource(body) {
    const state = readState();
    const rawUrl = String(body.url || '').trim();
    const rawContent = typeof body.rawContent === 'string' ? body.rawContent : '';
    const customName = String(body.name || '').trim();
    const outboundProxy = state.settings.outboundProxy;

    if (!rawUrl && !rawContent.trim()) {
      throw new Error('请输入播放源地址，或粘贴/上传源文件内容');
    }

    let parsed;
    let resolvedUrl = rawUrl;

    if (rawContent.trim()) {
      parsed = detectAndParseSource(rawContent, rawUrl, '');
    } else {
      if (!isValidHttpUrl(rawUrl)) {
        throw new Error('播放源地址必须以 http:// 或 https:// 开头');
      }
      const preview = await previewSafeSource(rawUrl, { outboundProxy, timeoutMs: 15000 });
      if (preview.status >= 400) {
        throw new Error(`拉取播放源失败：服务器返回 HTTP ${preview.status}`);
      }
      resolvedUrl = preview.finalUrl || rawUrl;

      if (preview.isBinaryStream) {
        parsed = {
          kind: 'direct',
          format: 'stream',
          url: resolvedUrl,
          name: customName || resolvedUrl.split('/').pop()?.split('?')[0] || '直连视频流',
        };
      } else {
        parsed = detectAndParseSource(preview.text, resolvedUrl, preview.contentType);
        // If Apple CMS default URL had items without routes or empty list, query videolist
        if (
          parsed.kind === 'vod' &&
          (parsed.items.length === 0 || parsed.items.every((i) => i.routes.length === 0))
        ) {
          try {
            const fullCatalog = await fetchVodCatalog(rawUrl, { pg: 1 }, outboundProxy);
            if (fullCatalog.items.length > 0) {
              if (fullCatalog.categories.length === 0 && parsed.categories.length > 0) {
                fullCatalog.categories = parsed.categories;
              }
              parsed = fullCatalog;
            }
          } catch {
            // Keep initial parsed result if videolist probe fails
          }
        }
      }
    }

    if (parsed.kind === 'subscription') {
      const imported = [];
      for (const l of parsed.liveSources) {
        const src = upsertSource(state, {
          id: makeId('live', l.url),
          name: l.name,
          kind: 'live',
          format: 'm3u',
          url: l.url,
          epgUrl: l.epgUrl || '',
        });
        imported.push(src);
      }
      for (const v of parsed.vodSources) {
        const src = upsertSource(state, {
          id: makeId('vod', v.url),
          name: v.name,
          kind: 'vod',
          format: 'applecms',
          url: v.url,
        });
        imported.push(src);
      }
      if (imported.length === 0) {
        throw new Error('订阅文件中没有找到兼容的直播源或苹果 CMS 点播源');
      }

      let activeResult = null;
      for (const candidate of imported) {
        try {
          activeResult = await activateAndLoadSource(candidate, state, true);
          break;
        } catch {
          // Try next imported source if first one is unreachable
        }
      }

      if (!activeResult) {
        state.activeSourceId = imported[0].id;
        saveState(state, stateFile);
        return {
          kind: 'subscription',
          subscription: {
            name: parsed.name,
            liveCount: parsed.liveSources.length,
            vodCount: parsed.vodSources.length,
            skippedCount: parsed.skippedCount,
            skippedReasons: parsed.skippedReasons,
          },
          source: imported[0],
          payload: null,
          warning: '订阅已导入，但首个源暂时无法连通，请从源列表中切换其他源',
        };
      }

      return {
        kind: 'subscription',
        subscription: {
          name: parsed.name,
          liveCount: parsed.liveSources.length,
          vodCount: parsed.vodSources.length,
          skippedCount: parsed.skippedCount,
          skippedReasons: parsed.skippedReasons,
        },
        source: activeResult.source,
        payload: activeResult.payload,
      };
    }

    if (parsed.kind === 'live') {
      const seed = rawUrl || rawContent.slice(0, 256);
      const id = makeId('live', seed);
      const defaultName = rawUrl
        ? new URL(rawUrl).hostname
        : `本地直播源 (${parsed.channels.length} 台)`;
      const source = upsertSource(state, {
        id,
        name: customName || defaultName,
        kind: 'live',
        format: parsed.format,
        url: rawUrl || '',
        isLocalFile: !rawUrl,
        epgUrl: parsed.epgUrl || '',
        channelCount: parsed.channels.length,
      });
      savePlaylistCache(source.id, parsed);
      state.activeSourceId = source.id;
      saveState(state, stateFile);
      return { kind: 'live', source, payload: parsed };
    }

    if (parsed.kind === 'vod') {
      if (!rawUrl) {
        throw new Error('苹果 CMS 点播源需要提供 API 接口地址（URL）才能搜索和翻页');
      }
      const cleanUrl = cleanCmsUrl(rawUrl);
      const source = upsertSource(state, {
        id: makeId('vod', cleanUrl),
        name: customName || new URL(cleanUrl).hostname,
        kind: 'vod',
        format: parsed.format,
        url: cleanUrl,
      });
      state.activeSourceId = source.id;
      saveState(state, stateFile);
      return { kind: 'vod', source, payload: parsed };
    }

    // Direct stream
    const directUrl = parsed.url || resolvedUrl;
    const source = upsertSource(state, {
      id: makeId('direct', directUrl),
      name: customName || parsed.name || '直连视频流',
      kind: 'direct',
      format: parsed.format || 'stream',
      url: directUrl,
    });
    state.activeSourceId = source.id;
    saveState(state, stateFile);
    return { kind: 'direct', source, payload: parsed };
  }

  function serveStaticFile(reqPath, res) {
    const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const resolved = path.resolve(PUBLIC_DIR, rel);
    if (!resolved.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const isVendor = rel.startsWith('vendor/');
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': isVendor ? 'public, max-age=86400' : 'no-cache, no-store, must-revalidate',
    });
    fs.createReadStream(resolved).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = reqUrl.pathname;

    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Range',
        });
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, version: '1.0.0', nodeVersion: process.version });
        return;
      }

      if (!checkBasicAuth(req, accessPassword)) {
        res.writeHead(401, {
          'WWW-Authenticate': 'Basic realm="LibrePlayer"',
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ error: '需要输入访问密码' }));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        const state = readState();
        sendJson(res, 200, state);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sources/load') {
        const body = await readRequestJson(req);
        const result = await handleLoadSource(body);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sources/activate') {
        const body = await readRequestJson(req);
        const state = readState();
        const source = state.sources.find((s) => s.id === body.id);
        if (!source) {
          sendJson(res, 404, { error: '未找到指定播放源' });
          return;
        }
        const result = await activateAndLoadSource(source, state, Boolean(body.refresh));
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/sources/')) {
        const id = decodeURIComponent(pathname.slice('/api/sources/'.length));
        const state = readState();
        state.sources = state.sources.filter((s) => s.id !== id);
        removePlaylistCache(id);
        if (state.activeSourceId === id) {
          state.activeSourceId = state.sources[0]?.id || null;
        }
        saveState(state, stateFile);
        sendJson(res, 200, { ok: true, activeSourceId: state.activeSourceId, sources: state.sources });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/vod/browse') {
        const state = readState();
        const sourceId = reqUrl.searchParams.get('sourceId');
        const directUrl = reqUrl.searchParams.get('url');
        const source = sourceId ? state.sources.find((s) => s.id === sourceId) : null;
        const targetUrl = directUrl || source?.url;
        if (!targetUrl) {
          sendJson(res, 400, { error: '缺少点播源地址' });
          return;
        }
        const t = reqUrl.searchParams.get('t') || '';
        const pg = Number(reqUrl.searchParams.get('pg') || 1);
        const wd = reqUrl.searchParams.get('wd') || '';
        const payload = await fetchVodCatalog(targetUrl, { t, pg, wd }, state.settings.outboundProxy);
        sendJson(res, 200, payload);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/vod/search-all') {
        const wd = String(reqUrl.searchParams.get('wd') || '').trim();
        if (!wd) {
          sendJson(res, 400, { error: '请输入要搜索的影视名称' });
          return;
        }
        const state = readState();
        const vodSources = state.sources.filter((s) => s.kind === 'vod' && s.url);
        if (vodSources.length === 0) {
          sendJson(res, 400, { error: '尚未配置任何点播源' });
          return;
        }
        const result = await searchAllVodSources(vodSources, wd, state.settings.outboundProxy);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/vod/probe-quality') {
        const body = await readRequestJson(req);
        const state = readState();
        const results = await probeStreamsQuality(body.probes, state.settings.outboundProxy);
        sendJson(res, 200, { results });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/vod/detail') {
        const state = readState();
        const sourceId = reqUrl.searchParams.get('sourceId');
        const directUrl = reqUrl.searchParams.get('url');
        const ids = reqUrl.searchParams.get('ids');
        const source = sourceId ? state.sources.find((s) => s.id === sourceId) : null;
        const targetUrl = directUrl || source?.url;
        if (!targetUrl || !ids) {
          sendJson(res, 400, { error: '缺少点播源或影片 ID' });
          return;
        }
        const item = await fetchVodDetail(targetUrl, ids, state.settings.outboundProxy);
        sendJson(res, 200, { item });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/epg') {
        const epgUrl = reqUrl.searchParams.get('url');
        if (!epgUrl || !isValidHttpUrl(epgUrl)) {
          sendJson(res, 400, { error: '无效的 EPG 地址' });
          return;
        }
        const cached = epgCache.get(epgUrl);
        if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
          sendJson(res, 200, { epg: cached.epg });
          return;
        }
        const state = readState();
        const upstream = await fetchSafeBuffer(epgUrl, {
          outboundProxy: state.settings.outboundProxy,
          timeoutMs: 15000,
          maxBytes: 25 * 1024 * 1024,
        });
        let xmlBuf = upstream.bodyBuffer;
        // Handle raw .xml.gz when server omits Content-Encoding: gzip
        if (xmlBuf.length >= 2 && xmlBuf[0] === 0x1f && xmlBuf[1] === 0x8b) {
          xmlBuf = zlib.gunzipSync(xmlBuf);
        }
        const epg = parseXmltvEpg(xmlBuf.toString('utf8'));
        epgCache.set(epgUrl, { ts: Date.now(), epg });
        sendJson(res, 200, { epg });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/favorites') {
        const body = await readRequestJson(req);
        const state = readState();
        const item = body.item;
        if (!item || !item.key) {
          sendJson(res, 400, { error: '缺少收藏条目数据' });
          return;
        }
        const idx = state.favorites.findIndex((f) => f.key === item.key);
        if (idx !== -1) {
          state.favorites.splice(idx, 1);
        } else {
          state.favorites.unshift({ ...item, savedAt: Date.now() });
        }
        saveState(state, stateFile);
        sendJson(res, 200, { favorites: state.favorites });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/history') {
        const body = await readRequestJson(req);
        const state = readState();
        if (body.clear) {
          state.history = [];
          saveState(state, stateFile);
          sendJson(res, 200, { history: [] });
          return;
        }
        const entry = body.item;
        if (!entry || !entry.key) {
          sendJson(res, 400, { error: '缺少播放记录数据' });
          return;
        }
        state.history = state.history.filter((h) => h.key !== entry.key);
        state.history.unshift({ ...entry, updatedAt: Date.now() });
        if (state.history.length > 100) state.history.length = 100;
        saveState(state, stateFile);
        sendJson(res, 200, { history: state.history });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/settings') {
        const body = await readRequestJson(req);
        const state = readState();
        if (['auto', 'always', 'direct'].includes(body.proxyMode)) {
          state.settings.proxyMode = body.proxyMode;
        }
        if (typeof body.outboundProxy === 'string') {
          state.settings.outboundProxy = body.outboundProxy.trim();
        }
        saveState(state, stateFile);
        sendJson(res, 200, { settings: state.settings });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/proxy') {
        const targetUrl = reqUrl.searchParams.get('url');
        const ua = reqUrl.searchParams.get('ua');
        const ref = reqUrl.searchParams.get('ref');
        const customHeaders = {};
        if (ua) customHeaders['user-agent'] = ua;
        if (ref) customHeaders.referer = ref;
        const state = readState();
        const actualPort = server.address()?.port || boundPort;
        await proxyStream(req, res, targetUrl, {
          outboundProxy: state.settings.outboundProxy,
          selfPort: actualPort,
          customHeaders,
          blockPrivate,
        });
        return;
      }

      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        serveStaticFile(pathname, res);
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 400, { error: err.message || '请求处理失败' });
      }
    }
  });

  return {
    server,
    setPort(p) {
      boundPort = p;
    },
  };
}

if (require.main === module) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8080);
  const { server, setPort } = createAppServer({ port });

  server.listen(port, host, () => {
    const addr = server.address();
    setPort(addr.port);
    const displayHost = host === '0.0.0.0' ? 'localhost' : host;
    console.log('');
    console.log('==============================================');
    console.log('  本地全能源播放器已启动');
    console.log(`  本机访问: http://${displayHost}:${addr.port}`);
    if (host === '0.0.0.0') {
      console.log(`  局域网模式已开启 (PORT=${addr.port})`);
    }
    console.log('==============================================');
    console.log('');
  });
}

module.exports = { createAppServer };
