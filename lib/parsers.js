const crypto = require('crypto');

const STREAM_EXT_RE = /\.(m3u8|mp4|flv|ts|mkv|webm|mov|m4s)(\?|#|$)/i;
const DIRECT_VIDEO_EXT_RE = /\.(mp4|flv|ts|mkv|webm|mov)(\?|#|$)/i;

function makeId(prefix, seed) {
  const hash = crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 12);
  return `${prefix}_${hash}`;
}

/**
 * Strip JS-style comments, trailing commas, and raw newlines inside strings
 * so relaxed TVBox JSON configs parse reliably without corrupting "https://" URLs.
 */
function stripJsonCommentsAndTrailingCommas(input) {
  const text = String(input || '').replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') {
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }

    out += ch;
  }

  // Second pass outside strings to remove trailing commas before } or ]
  let finalOut = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      finalOut += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      finalOut += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === '}' || out[j] === ']') {
        continue;
      }
    }
    finalOut += ch;
  }

  return finalOut.trim();
}

function tryParseRelaxedJson(text) {
  const trimmed = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    try {
      return JSON.parse(stripJsonCommentsAndTrailingCommas(trimmed));
    } catch {
      return null;
    }
  }
}

function extractAttr(line, attrName) {
  const re = new RegExp(`${attrName}=(?:"([^"]*)"|'([^']*)'|([^\\s,]+))`, 'i');
  const match = line.match(re);
  if (!match) return '';
  return (match[1] ?? match[2] ?? match[3] ?? '').trim();
}

function isHlsMediaManifest(text) {
  const sample = String(text || '').slice(0, 4096);
  return /#EXT-X-(TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE|KEY|MAP|DISCONTINUITY|ENDLIST)/i.test(sample);
}

function isHttpUrl(str) {
  return /^https?:\/\/\S+/i.test(String(str || '').trim());
}

/**
 * Parse M3U / M3U8 IPTV playlist. Returns null if the payload is actually an HLS video stream manifest.
 */
function parseM3u(text, sourceUrl = '') {
  const normalized = String(text || '').replace(/^\uFEFF/, '');
  if (!/#EXTM3U|#EXTINF/i.test(normalized)) return null;
  if (isHlsMediaManifest(normalized)) return null;

  const lines = normalized.split(/\r?\n/);
  let epgUrl = '';
  let currentMeta = null;
  let pendingGroup = '';
  let pendingHeaders = {};
  const channels = [];
  const channelIndex = new Map();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^#EXTM3U/i.test(line)) {
      const tvg = extractAttr(line, 'x-tvg-url') || extractAttr(line, 'url-tvg');
      if (tvg) epgUrl = tvg.split(',')[0].trim();
      continue;
    }

    if (/^#EXTINF:/i.test(line)) {
      const commaIdx = line.lastIndexOf(',');
      const titleFromComma = commaIdx !== -1 ? line.slice(commaIdx + 1).trim() : '';
      const attrPart = commaIdx !== -1 ? line.slice(0, commaIdx) : line;

      const tvgName = extractAttr(attrPart, 'tvg-name');
      const tvgId = extractAttr(attrPart, 'tvg-id');
      const logo = extractAttr(attrPart, 'tvg-logo');
      const group = extractAttr(attrPart, 'group-title') || pendingGroup || '默认分组';
      const ua = extractAttr(attrPart, 'http-user-agent');
      const ref = extractAttr(attrPart, 'http-referrer');
      if (ua) pendingHeaders['user-agent'] = ua;
      if (ref) pendingHeaders['referer'] = ref;

      currentMeta = {
        name: titleFromComma || tvgName || tvgId || '未命名频道',
        tvgId: tvgId || tvgName || titleFromComma,
        tvgName: tvgName || titleFromComma,
        logo,
        group,
      };
      continue;
    }

    if (/^#EXTGRP:/i.test(line)) {
      pendingGroup = line.slice(8).trim();
      if (currentMeta && (!currentMeta.group || currentMeta.group === '默认分组')) {
        currentMeta.group = pendingGroup || '默认分组';
      }
      continue;
    }

    if (/^#EXTVLCOPT:/i.test(line)) {
      const opt = line.slice(11).trim();
      const eq = opt.indexOf('=');
      if (eq !== -1) {
        const key = opt.slice(0, eq).trim().toLowerCase();
        const val = opt.slice(eq + 1).trim();
        if (key === 'http-user-agent' && val) pendingHeaders['user-agent'] = val;
        if (key === 'http-referrer' && val) pendingHeaders['referer'] = val;
      }
      continue;
    }

    if (/^#KODIPROP:/i.test(line)) {
      const prop = line.slice(10).trim();
      if (prop.toLowerCase().startsWith('inputstream.adaptive.stream_headers=')) {
        const rawHdr = prop.slice('inputstream.adaptive.stream_headers='.length);
        for (const pair of rawHdr.split('&')) {
          const [k, v] = pair.split('=');
          if (k && v) {
            const lk = decodeURIComponent(k).trim().toLowerCase();
            if (lk === 'user-agent' || lk === 'referer') {
              pendingHeaders[lk] = decodeURIComponent(v).trim();
            }
          }
        }
      }
      continue;
    }

    if (line.startsWith('#')) continue;

    let streamUrl = line;
    if (!isHttpUrl(streamUrl) && sourceUrl && /^https?:\/\//i.test(sourceUrl)) {
      try {
        streamUrl = new URL(streamUrl, sourceUrl).toString();
      } catch {
        // leave as-is if invalid
      }
    }
    if (!isHttpUrl(streamUrl)) {
      currentMeta = null;
      pendingHeaders = {};
      continue;
    }

    const meta = currentMeta || {
      name: streamUrl.split('/').pop()?.split('?')[0] || `频道 ${channels.length + 1}`,
      tvgId: '',
      tvgName: '',
      logo: '',
      group: pendingGroup || '默认分组',
    };

    const headers = Object.keys(pendingHeaders).length > 0 ? { ...pendingHeaders } : undefined;
    const key = `${meta.group}::${meta.name}`;
    const existing = channelIndex.get(key);

    if (existing) {
      if (!existing.urls.some((u) => u.url === streamUrl)) {
        existing.urls.push({ url: streamUrl, headers });
      }
    } else {
      const channel = {
        id: makeId('ch', `${key}::${channels.length}`),
        name: meta.name,
        group: meta.group || '默认分组',
        logo: meta.logo || '',
        tvgId: meta.tvgId || '',
        tvgName: meta.tvgName || '',
        urls: [{ url: streamUrl, headers }],
      };
      channelIndex.set(key, channel);
      channels.push(channel);
    }

    currentMeta = null;
    pendingHeaders = {};
  }

  if (channels.length === 0) return null;

  const groups = Array.from(new Set(channels.map((c) => c.group)));
  return {
    kind: 'live',
    format: 'm3u',
    epgUrl,
    channels,
    groups,
  };
}

/**
 * Parse TXT channel list format:
 * GroupName,#genre#
 * ChannelName,http://url1#http://url2
 */
function parseTxtChannels(text) {
  const normalized = String(text || '').replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  let currentGroup = '默认分组';
  const channels = [];
  const channelIndex = new Map();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;

    const commaIdx = line.indexOf(',');
    if (commaIdx === -1) continue;

    const left = line.slice(0, commaIdx).trim();
    const right = line.slice(commaIdx + 1).trim();
    if (!left || !right) continue;

    if (right.toLowerCase() === '#genre#') {
      currentGroup = left || '默认分组';
      continue;
    }

    const candidateUrls = right
      .split('#')
      .map((u) => u.trim())
      .filter((u) => isHttpUrl(u));

    if (candidateUrls.length === 0) continue;

    const key = `${currentGroup}::${left}`;
    const existing = channelIndex.get(key);
    if (existing) {
      for (const u of candidateUrls) {
        if (!existing.urls.some((item) => item.url === u)) {
          existing.urls.push({ url: u });
        }
      }
    } else {
      const channel = {
        id: makeId('ch', `${key}::${channels.length}`),
        name: left,
        group: currentGroup,
        logo: '',
        tvgId: left,
        tvgName: left,
        urls: candidateUrls.map((u) => ({ url: u })),
      };
      channelIndex.set(key, channel);
      channels.push(channel);
    }
  }

  if (channels.length === 0) return null;
  const groups = Array.from(new Set(channels.map((c) => c.group)));
  return {
    kind: 'live',
    format: 'txt',
    epgUrl: '',
    channels,
    groups,
  };
}

function isDirectPlayableUrl(url) {
  return STREAM_EXT_RE.test(String(url || '').trim());
}

function parsePlayRoutes(vodPlayFrom, vodPlayUrl) {
  const fromParts = String(vodPlayFrom || '')
    .split('$$$')
    .map((s) => s.trim());
  const urlGroups = String(vodPlayUrl || '')
    .split('$$$')
    .map((s) => s.trim())
    .filter(Boolean);

  const routes = [];
  for (let i = 0; i < urlGroups.length; i += 1) {
    const rawGroup = urlGroups[i];
    const episodes = [];
    const entries = rawGroup.split('#').map((s) => s.trim()).filter(Boolean);

    for (let j = 0; j < entries.length; j += 1) {
      const entry = entries[j];
      const dollarIdx = entry.indexOf('$');
      let epName = `第 ${j + 1} 集`;
      let epUrl = entry;

      if (dollarIdx !== -1) {
        epName = entry.slice(0, dollarIdx).trim() || epName;
        epUrl = entry.slice(dollarIdx + 1).trim();
      }

      if (!isHttpUrl(epUrl)) continue;
      episodes.push({
        name: epName,
        url: epUrl,
        isDirectStream: isDirectPlayableUrl(epUrl),
      });
    }

    if (episodes.length > 0) {
      const directCount = episodes.filter((e) => e.isDirectStream).length;
      routes.push({
        name: fromParts[i] || `线路 ${routes.length + 1}`,
        directScore: directCount,
        episodes,
      });
    }
  }

  // Prefer routes containing direct media streams (.m3u8/.mp4/.flv) first
  routes.sort((a, b) => b.directScore - a.directScore);
  return routes.map(({ name, episodes }) => ({ name, episodes }));
}

function stripHtmlTags(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeVodItem(raw) {
  const routes = parsePlayRoutes(raw.vod_play_from, raw.vod_play_url);
  return {
    id: String(raw.vod_id ?? raw.id ?? ''),
    name: String(raw.vod_name || raw.name || '未命名影片').trim(),
    pic: String(raw.vod_pic || raw.pic || '').trim(),
    remarks: String(raw.vod_remarks || raw.remarks || '').trim(),
    typeName: String(raw.type_name || '').trim(),
    year: String(raw.vod_year || '').trim(),
    area: String(raw.vod_area || '').trim(),
    actor: String(raw.vod_actor || '').trim(),
    director: String(raw.vod_director || '').trim(),
    blurb: stripHtmlTags(raw.vod_content || raw.vod_blurb || ''),
    time: String(raw.vod_time || '').trim(),
    routes,
  };
}

function parseAppleCmsJson(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

  const list = Array.isArray(data.list) ? data.list : null;
  const classes = Array.isArray(data.class) ? data.class : [];

  const looksLikeCms =
    list !== null &&
    (list.length === 0 ||
      list[0].vod_id !== undefined ||
      list[0].vod_name !== undefined ||
      data.page !== undefined ||
      data.pagecount !== undefined ||
      classes.length > 0);

  if (!looksLikeCms) return null;

  const categories = classes
    .filter((c) => c && (c.type_id !== undefined || c.id !== undefined) && (c.type_name || c.name))
    .map((c) => ({
      id: String(c.type_id ?? c.id),
      name: String(c.type_name ?? c.name).trim(),
    }));

  const items = list.map(normalizeVodItem).filter((item) => item.id || item.name);

  return {
    kind: 'vod',
    format: 'applecms-json',
    page: Number(data.page) || 1,
    pagecount: Number(data.pagecount) || 1,
    total: Number(data.total) || items.length,
    categories,
    items,
  };
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function extractXmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1]) : '';
}

function parseAppleCmsXml(xmlText) {
  const text = String(xmlText || '').trim();
  if (!/<rss[\s>]/i.test(text) || !/<list[\s>]/i.test(text)) return null;

  const listAttrMatch = text.match(/<list([^>]*)>/i);
  const listAttrs = listAttrMatch ? listAttrMatch[1] : '';
  const page = Number(extractAttr(listAttrs, 'page')) || 1;
  const pagecount = Number(extractAttr(listAttrs, 'pagecount')) || 1;
  const total = Number(extractAttr(listAttrs, 'recordcount')) || 0;

  const categories = [];
  const classMatch = text.match(/<class>([\s\S]*?)<\/class>/i);
  if (classMatch) {
    const tyRe = /<ty\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/ty>/gi;
    let m;
    while ((m = tyRe.exec(classMatch[1])) !== null) {
      categories.push({ id: m[1].trim(), name: decodeXmlEntities(m[2]) });
    }
  }

  const items = [];
  const videoRe = /<video>([\s\S]*?)<\/video>/gi;
  let vm;
  while ((vm = videoRe.exec(text)) !== null) {
    const block = vm[1];
    const dlUrls = [];
    const ddRe = /<dd\s+flag="([^"]*)"[^>]*>([\s\S]*?)<\/dd>/gi;
    const flags = [];
    let dm;
    while ((dm = ddRe.exec(block)) !== null) {
      flags.push(decodeXmlEntities(dm[1]));
      dlUrls.push(decodeXmlEntities(dm[2]));
    }

    items.push(
      normalizeVodItem({
        vod_id: extractXmlTag(block, 'id'),
        vod_name: extractXmlTag(block, 'name'),
        vod_pic: extractXmlTag(block, 'pic'),
        vod_remarks: extractXmlTag(block, 'note'),
        type_name: extractXmlTag(block, 'type'),
        vod_year: extractXmlTag(block, 'year'),
        vod_area: extractXmlTag(block, 'area'),
        vod_actor: extractXmlTag(block, 'actor'),
        vod_director: extractXmlTag(block, 'director'),
        vod_content: extractXmlTag(block, 'des'),
        vod_time: extractXmlTag(block, 'last'),
        vod_play_from: flags.join('$$$'),
        vod_play_url: dlUrls.join('$$$'),
      })
    );
  }

  return {
    kind: 'vod',
    format: 'applecms-xml',
    page,
    pagecount,
    total: total || items.length,
    categories,
    items,
  };
}

function cleanCmsUrl(url) {
  return String(url || '')
    .trim()
    .replace(/[?#]+$/, '')
    .replace(/\/+$/, '');
}

/**
 * Parse LibreTV-SourceList, source-catalog, or TVBox single-repo JSON configs.
 */
function parseSubscription(data) {
  if (!data || typeof data !== 'object') return null;

  // Case 1: Array of sources or source-catalog
  if (Array.isArray(data)) {
    const vodSources = [];
    for (const item of data) {
      if (!item || typeof item !== 'object') continue;
      if (item.enabled === false) continue;
      const rawUrl = item.baseUrl || item.url;
      if (!isHttpUrl(rawUrl)) continue;
      const cleanUrl = cleanCmsUrl(rawUrl);
      vodSources.push({
        name: String(item.name || new URL(cleanUrl).hostname).trim(),
        url: cleanUrl,
      });
    }
    if (vodSources.length === 0) return null;
    return {
      kind: 'subscription',
      format: 'source-catalog',
      name: '导入源列表',
      vodSources,
      liveSources: [],
      skippedCount: 0,
      skippedReasons: [],
    };
  }

  // Case 2: LibreTV-SourceList JSON
  if (Array.isArray(data.sources) || Array.isArray(data.liveSources)) {
    const vodSources = [];
    const liveSources = [];

    for (const s of data.sources || []) {
      if (!s || !isHttpUrl(s.url)) continue;
      const cleanUrl = cleanCmsUrl(s.url);
      vodSources.push({
        name: String(s.name || new URL(cleanUrl).hostname).trim(),
        url: cleanUrl,
        isAdult: s.isAdult === true,
      });
    }

    for (const l of data.liveSources || []) {
      if (!l || !isHttpUrl(l.url)) continue;
      const cleanUrl = cleanCmsUrl(l.url);
      liveSources.push({
        name: String(l.name || new URL(cleanUrl).hostname).trim(),
        url: cleanUrl,
        epgUrl: isHttpUrl(l.epg) ? l.epg.trim() : '',
      });
    }

    if (vodSources.length === 0 && liveSources.length === 0) return null;
    return {
      kind: 'subscription',
      format: 'libretv-sourcelist',
      name: String(data.name || '数据源订阅').trim(),
      vodSources,
      liveSources,
      skippedCount: 0,
      skippedReasons: [],
    };
  }

  // Case 3: TVBox single-repo JSON ({ sites, lives })
  if (Array.isArray(data.sites) || Array.isArray(data.lives)) {
    const vodSources = [];
    const liveSources = [];
    let skippedSpider = 0;
    let skippedOther = 0;

    for (const site of data.sites || []) {
      if (!site || typeof site !== 'object') continue;
      if (site.searchable === 0) {
        skippedOther += 1;
        continue;
      }
      const api = String(site.api || '').trim();
      const typeNum = site.type !== undefined ? Number(site.type) : undefined;
      const isCmsUrl = isHttpUrl(api) && (/api\.php\/provide\/vod/i.test(api) || typeNum === 1);

      if (isCmsUrl) {
        const cleanUrl = cleanCmsUrl(api);
        vodSources.push({
          name: String(site.name || site.key || new URL(cleanUrl).hostname).trim(),
          url: cleanUrl,
        });
      } else if (typeNum === 3 || /^csp_/i.test(api) || /\.(jar|js|py)(\?|$)/i.test(api)) {
        skippedSpider += 1;
      } else {
        skippedOther += 1;
      }
    }

    for (const live of data.lives || []) {
      if (!live || typeof live !== 'object') continue;
      const liveUrl = String(live.url || '').trim();
      const liveType = live.type !== undefined ? Number(live.type) : 0;
      if ((liveType === 0 || Number.isNaN(liveType)) && isHttpUrl(liveUrl)) {
        liveSources.push({
          name: String(live.name || 'TVBox 直播源').trim(),
          url: liveUrl,
          epgUrl: isHttpUrl(live.epg) ? live.epg.trim() : '',
        });
      }
    }

    const skippedReasons = [];
    if (skippedSpider > 0) skippedReasons.push(`Spider 引擎站点 ${skippedSpider} 个`);
    if (skippedOther > 0) skippedReasons.push(`不兼容或不可搜条目 ${skippedOther} 个`);

    return {
      kind: 'subscription',
      format: 'tvbox',
      name: 'TVBox 订阅配置',
      vodSources,
      liveSources,
      skippedCount: skippedSpider + skippedOther,
      skippedReasons,
    };
  }

  return null;
}

/**
 * Parse XMLTV EPG time like "20261218153000 +0800" into epoch ms.
 */
function parseXmltvTime(raw) {
  const m = String(raw || '')
    .trim()
    .match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-]\d{4}))?/);
  if (!m) return 0;
  const [, y, mo, d, h, mi, s, tz] = m;
  const isoTz = tz ? `${tz.slice(0, 3)}:${tz.slice(3)}` : 'Z';
  const ms = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}${isoTz}`);
  return Number.isNaN(ms) ? 0 : ms;
}

function parseXmltvEpg(xmlText, nowMs = Date.now()) {
  const text = String(xmlText || '');
  if (!/<tv[\s>]/i.test(text)) return {};

  const channelNames = new Map();
  const chRe = /<channel\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/channel>/gi;
  let cm;
  while ((cm = chRe.exec(text)) !== null) {
    const id = cm[1].trim();
    const disp = extractXmlTag(cm[2], 'display-name');
    channelNames.set(id, disp || id);
  }

  const byChannel = new Map();
  const progRe = /<programme\s+([^>]*)>([\s\S]*?)<\/programme>/gi;
  let pm;
  while ((pm = progRe.exec(text)) !== null) {
    const attrs = pm[1];
    const chId = extractAttr(attrs, 'channel');
    const startMs = parseXmltvTime(extractAttr(attrs, 'start'));
    const stopMs = parseXmltvTime(extractAttr(attrs, 'stop'));
    if (!chId || !startMs || !stopMs) continue;
    if (stopMs < nowMs - 3600 * 1000 || startMs > nowMs + 12 * 3600 * 1000) continue;

    const title = extractXmlTag(pm[2], 'title');
    if (!title) continue;
    if (!byChannel.has(chId)) byChannel.set(chId, []);
    byChannel.get(chId).push({ title, startMs, stopMs });
  }

  const epgMap = {};
  for (const [chId, list] of byChannel.entries()) {
    list.sort((a, b) => a.startMs - b.startMs);
    const current = list.find((p) => p.startMs <= nowMs && p.stopMs > nowMs) || null;
    const next = list.find((p) => p.startMs > nowMs) || null;
    if (!current && !next) continue;

    const entry = { current, next };
    epgMap[chId.toLowerCase()] = entry;
    const disp = channelNames.get(chId);
    if (disp) {
      epgMap[disp.toLowerCase()] = entry;
    }
  }

  return epgMap;
}

function detectAndParseSource(rawText, sourceUrl = '', contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  const urlStr = String(sourceUrl || '').trim();

  // Direct binary / non-playlist video stream check by Content-Type or extension
  if (
    DIRECT_VIDEO_EXT_RE.test(urlStr) ||
    ct.startsWith('video/') ||
    ct.includes('flv-application')
  ) {
    return {
      kind: 'direct',
      format: 'stream',
      url: urlStr,
      name: urlStr.split('/').pop()?.split('?')[0] || '直连视频流',
    };
  }

  const text = String(rawText || '');

  // Check HLS media/master playlist first so .m3u8 streams aren't misclassified as IPTV lists
  if (/#EXTM3U/i.test(text) && isHlsMediaManifest(text)) {
    return {
      kind: 'direct',
      format: 'hls',
      url: urlStr,
      name: urlStr.split('/').pop()?.split('?')[0] || 'HLS 视频流',
    };
  }

  // Try JSON (Apple CMS JSON or Subscription/TVBox)
  const json = tryParseRelaxedJson(text);
  if (json !== null) {
    const cms = parseAppleCmsJson(json);
    if (cms) return cms;

    const sub = parseSubscription(json);
    if (sub) return sub;
  }

  // Try Apple CMS XML
  const cmsXml = parseAppleCmsXml(text);
  if (cmsXml) return cmsXml;

  // Try M3U IPTV Playlist
  const m3u = parseM3u(text, urlStr);
  if (m3u) return m3u;

  // Try TXT Channel List
  const txt = parseTxtChannels(text);
  if (txt) return txt;

  // Fallback for .m3u8 URLs whose contentType indicated playlist
  if (/\.m3u8(\?|#|$)/i.test(urlStr) || ct.includes('mpegurl')) {
    return {
      kind: 'direct',
      format: 'hls',
      url: urlStr,
      name: urlStr.split('/').pop()?.split('?')[0] || 'HLS 视频流',
    };
  }

  throw new Error('无法识别该播放源格式，请确认是有效的 M3U/TXT 直播源、苹果 CMS 接口、TVBox 配置或直连视频流');
}

function classifyResolution(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w >= 3600 || h >= 2000) return '4K';
  if (w >= 2400 || h >= 1400) return '2K';
  if (w >= 1800 || h >= 1000) return '1080P';
  if (w >= 1260 && h >= 680) return '720P';
  if (h > 0) return `${h}p`;
  return '可用';
}

function parseM3u8QualityInfo(text) {
  const lines = String(text || '').split(/\r?\n/);
  let best = { width: 0, height: 0, pixels: 0, bandwidth: 0, label: '可用' };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!/^#EXT-X-STREAM-INF:/i.test(line)) continue;
    const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const w = resMatch ? Number(resMatch[1]) : 0;
    const h = resMatch ? Number(resMatch[2]) : 0;
    const bw = bwMatch ? Number(bwMatch[1]) : 0;
    const pixels = w * h;

    if (pixels > best.pixels || (pixels === best.pixels && bw > best.bandwidth)) {
      best = {
        width: w,
        height: h,
        pixels,
        bandwidth: bw,
        label: classifyResolution(w, h),
      };
    }
  }

  return best;
}

module.exports = {
  makeId,
  stripJsonCommentsAndTrailingCommas,
  tryParseRelaxedJson,
  isHlsMediaManifest,
  isDirectPlayableUrl,
  parseM3u,
  parseTxtChannels,
  parseAppleCmsJson,
  parseAppleCmsXml,
  parseSubscription,
  parseXmltvEpg,
  detectAndParseSource,
  cleanCmsUrl,
  classifyResolution,
  parseM3u8QualityInfo,
};
