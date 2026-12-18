const http = require('http');
const https = require('https');
const zlib = require('zlib');
const net = require('net');
const dns = require('dns').promises;
const { URL } = require('url');

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const MAX_REDIRECTS = 5;
const MAX_TEXT_BYTES = 15 * 1024 * 1024; // 15 MB cap for playlists / JSON / M3U8

function isPrivateIp(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1' || ip === '::' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) {
    return true;
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function assertNotPrivateTarget(urlObj, blockPrivate) {
  if (!blockPrivate) return;
  const host = urlObj.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.local')) {
    const err = new Error('禁止访问内网或保留地址');
    err.statusCode = 403;
    throw err;
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      const err = new Error('禁止访问内网或保留地址');
      err.statusCode = 403;
      throw err;
    }
    return;
  }
  try {
    const records = await dns.lookup(host, { all: true });
    if (records.some((r) => isPrivateIp(r.address))) {
      const err = new Error('禁止访问内网或保留地址');
      err.statusCode = 403;
      throw err;
    }
  } catch (err) {
    if (err.statusCode === 403) throw err;
  }
}

function isValidHttpUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function getProxyUrl(targetUrl, customOutboundProxy) {
  const raw =
    customOutboundProxy ||
    (targetUrl.protocol === 'https:'
      ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy);
  if (!raw || !raw.trim()) return null;
  try {
    const p = new URL(raw.trim());
    if (p.protocol === 'http:' || p.protocol === 'https:') return p;
    return null;
  } catch {
    return null;
  }
}

function createTunnelSocket(proxyUrl, targetUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const transport = proxyUrl.protocol === 'https:' ? https : http;
    const port = targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80);
    const req = transport.request({
      host: proxyUrl.hostname,
      port: proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${targetUrl.hostname}:${port}`,
      headers: {
        Host: `${targetUrl.hostname}:${port}`,
      },
      timeout: timeoutMs,
    });

    req.on('connect', (res, socket) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        resolve(socket);
      } else {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with status ${res.statusCode}`));
      }
    });
    req.on('timeout', () => {
      req.destroy(new Error('Proxy CONNECT timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

async function openUpstreamRequest(targetUrl, options = {}) {
  const { headers = {}, timeoutMs = 12000, outboundProxy = '', rejectUnauthorized = false } = options;
  const proxyUrl = getProxyUrl(targetUrl, outboundProxy);
  const reqHeaders = {
    Accept: '*/*',
    'Accept-Encoding': 'gzip, deflate, br',
  };
  let hasUa = false;
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null || v === '') continue;
    if (k.toLowerCase() === 'user-agent') hasUa = true;
    reqHeaders[k] = v;
  }
  if (!hasUa) {
    reqHeaders['User-Agent'] = DEFAULT_UA;
  }

  if (proxyUrl && targetUrl.protocol === 'http:') {
    const transport = proxyUrl.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = transport.request(
        {
          hostname: proxyUrl.hostname,
          port: proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80),
          method: 'GET',
          path: targetUrl.toString(),
          headers: { ...reqHeaders, Host: targetUrl.host },
          timeout: timeoutMs,
        },
        (res) => resolve({ req, res })
      );
      req.on('timeout', () => req.destroy(new Error('Request timeout')));
      req.on('error', reject);
      req.end();
    });
  }

  let socket = null;
  if (proxyUrl && targetUrl.protocol === 'https:') {
    socket = await createTunnelSocket(proxyUrl, targetUrl, timeoutMs);
  }

  const transport = targetUrl.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        method: 'GET',
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: reqHeaders,
        timeout: timeoutMs,
        rejectUnauthorized,
        ...(socket ? { socket, agent: false } : {}),
      },
      (res) => resolve({ req, res })
    );
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', (err) => {
      if (socket && !socket.destroyed) socket.destroy();
      reject(err);
    });
    req.end();
  });
}

function decompressBuffer(buffer, contentEncoding) {
  const enc = String(contentEncoding || '').toLowerCase().trim();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buffer);
    if (enc === 'deflate') return zlib.inflateSync(buffer);
    if (enc === 'br') return zlib.brotliDecompressSync(buffer);
  } catch {
    // Fallback to raw buffer if upstream mislabeled encoding
  }
  return buffer;
}

function readStreamWithLimit(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy(new Error(`Response exceeded ${maxBytes} bytes limit`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

async function fetchWithRedirects(rawUrl, options = {}) {
  let currentUrl = new URL(rawUrl);
  const {
    headers = {},
    timeoutMs = 12000,
    outboundProxy = '',
    blockPrivate = process.env.PUBLIC_MODE === '1' || process.env.BLOCK_PRIVATE_PROXY === '1',
  } = options;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!outboundProxy) {
      await assertNotPrivateTarget(currentUrl, blockPrivate);
    }
    const { req, res } = await openUpstreamRequest(currentUrl, {
      headers,
      timeoutMs,
      outboundProxy,
    });

    const status = res.statusCode || 0;
    if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
      res.resume();
      req.destroy();
      const nextUrl = new URL(res.headers.location, currentUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new Error(`Blocked redirect to non-HTTP protocol: ${nextUrl.protocol}`);
      }
      currentUrl = nextUrl;
      continue;
    }

    return { req, res, finalUrl: currentUrl.toString() };
  }

  throw new Error('Too many redirects');
}

/**
 * Fetch an upstream resource into memory (text/JSON/M3U/XML) with redirect & gzip handling.
 */
async function fetchUpstreamBuffer(rawUrl, options = {}) {
  if (!isValidHttpUrl(rawUrl)) {
    throw new Error('仅支持 http:// 或 https:// 协议的链接');
  }
  const maxBytes = options.maxBytes || MAX_TEXT_BYTES;
  const { res, finalUrl } = await fetchWithRedirects(rawUrl, options);
  const rawBuffer = await readStreamWithLimit(res, maxBytes);
  const bodyBuffer = decompressBuffer(rawBuffer, res.headers['content-encoding']);

  return {
    status: res.statusCode || 200,
    headers: res.headers,
    finalUrl,
    bodyBuffer,
    text: bodyBuffer.toString('utf8'),
  };
}

/**
 * Inspect an upstream source URL safely: if headers indicate a binary media stream
 * (MP4, FLV, TS, etc.), close the socket immediately without buffering the media body.
 */
async function fetchSourcePreview(rawUrl, options = {}) {
  if (!isValidHttpUrl(rawUrl)) {
    throw new Error('仅支持 http:// 或 https:// 协议的链接');
  }
  const maxBytes = options.maxBytes || MAX_TEXT_BYTES;
  const { req, res, finalUrl } = await fetchWithRedirects(rawUrl, options);
  const status = res.statusCode || 200;
  const contentType = String(res.headers['content-type'] || '').toLowerCase();
  const isMediaExt = /\.(mp4|flv|ts|mkv|webm|mov)(\?|#|$)/i.test(finalUrl);
  const isPlaylistCt = contentType.includes('mpegurl') || contentType.includes('m3u');
  const isMediaCt =
    !isPlaylistCt &&
    (contentType.startsWith('video/') ||
      contentType.startsWith('audio/') ||
      contentType.includes('flv-application') ||
      (contentType.includes('octet-stream') && isMediaExt));

  if (status >= 200 && status < 400 && (isMediaCt || isMediaExt)) {
    res.destroy();
    req.destroy();
    return {
      status,
      headers: res.headers,
      finalUrl,
      contentType,
      isBinaryStream: true,
      text: '',
    };
  }

  const rawBuffer = await readStreamWithLimit(res, maxBytes);
  const bodyBuffer = decompressBuffer(rawBuffer, res.headers['content-encoding']);

  return {
    status,
    headers: res.headers,
    finalUrl,
    contentType,
    isBinaryStream: false,
    text: bodyBuffer.toString('utf8'),
  };
}

/**
 * Rewrite relative and absolute segment/playlist/key URIs inside an HLS M3U8 manifest
 * so every subsequent request routes cleanly through our local proxy.
 */
function rewriteM3u8(content, baseUrl, buildProxyUrl) {
  const lines = String(content || '').split(/\r?\n/);
  const rewritten = lines.map((rawLine) => {
    const line = rawLine.trim();
    if (!line) return rawLine;

    if (line.startsWith('#')) {
      return rawLine.replace(/URI="([^"]+)"/gi, (full, uriValue) => {
        try {
          const abs = new URL(uriValue, baseUrl).toString();
          return `URI="${buildProxyUrl(abs)}"`;
        } catch {
          return full;
        }
      });
    }

    try {
      const abs = new URL(line, baseUrl).toString();
      return buildProxyUrl(abs);
    } catch {
      return rawLine;
    }
  });

  return rewritten.join('\n');
}

function isM3u8Response(finalUrl, contentType, firstChunk) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('mpegurl') || ct.includes('m3u8')) return true;
  if (/\.m3u8?(\?|#|$)/i.test(finalUrl)) return true;
  if (firstChunk && /^\s*#EXTM3U/i.test(firstChunk.toString('utf8', 0, Math.min(firstChunk.length, 256)))) {
    return true;
  }
  return false;
}

/**
 * Stream/rewrite proxy handler for `/api/proxy`.
 */
async function proxyStream(req, res, targetUrl, options = {}) {
  const {
    outboundProxy = '',
    selfPort = 8080,
    customHeaders = {},
    blockPrivate = process.env.PUBLIC_MODE === '1' || process.env.BLOCK_PRIVATE_PROXY === '1',
  } = options;

  if (!isValidHttpUrl(targetUrl)) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '无效的目标 URL，仅支持 http/https' }));
    return;
  }

  const parsed = new URL(targetUrl);
  if (
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
    Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) === Number(selfPort) &&
    parsed.pathname.startsWith('/api/proxy')
  ) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '禁止代理递归循环' }));
    return;
  }

  const upstreamHeaders = { ...customHeaders };
  if (req.headers.range) {
    upstreamHeaders.Range = req.headers.range;
  }

  let upstream;
  try {
    upstream = await fetchWithRedirects(targetUrl, {
      headers: upstreamHeaders,
      timeoutMs: 20000,
      outboundProxy,
      blockPrivate,
    });
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(err.statusCode || 502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify({ error: err.statusCode === 403 ? err.message : `上游连接失败: ${err.message}` }));
    }
    return;
  }

  const { req: upstreamReq, res: upstreamRes, finalUrl } = upstream;
  const status = upstreamRes.statusCode || 200;
  const contentType = upstreamRes.headers['content-type'] || '';

  const abortUpstream = () => {
    if (!upstreamRes.destroyed) upstreamRes.destroy();
    if (!upstreamReq.destroyed) upstreamReq.destroy();
  };
  req.on('close', abortUpstream);

  // Peek if playlist / m3u8 by URL or Content-Type before piping
  const looksLikePlaylist = isM3u8Response(finalUrl, contentType, null);
  const contentLen = Number(upstreamRes.headers['content-length'] || 0);

  if (looksLikePlaylist && status >= 200 && status < 400 && contentLen <= MAX_TEXT_BYTES) {
    try {
      const rawBuf = await readStreamWithLimit(upstreamRes, MAX_TEXT_BYTES);
      const bodyBuf = decompressBuffer(rawBuf, upstreamRes.headers['content-encoding']);
      const text = bodyBuf.toString('utf8');

      if (/^\s*#EXTM3U/i.test(text)) {
        const extraParams = [];
        if (customHeaders['user-agent']) {
          extraParams.push(`ua=${encodeURIComponent(customHeaders['user-agent'])}`);
        }
        if (customHeaders.referer) {
          extraParams.push(`ref=${encodeURIComponent(customHeaders.referer)}`);
        }
        const suffix = extraParams.length ? `&${extraParams.join('&')}` : '';
        const rewritten = rewriteM3u8(
          text,
          finalUrl,
          (absUrl) => `/api/proxy?url=${encodeURIComponent(absUrl)}${suffix}`
        );

        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache',
        });
        res.end(rewritten);
        return;
      }

      // Not actually an #EXTM3U playlist; send as-is
      res.writeHead(status, {
        'Content-Type': contentType || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': bodyBuf.length,
      });
      res.end(bodyBuf);
      return;
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `读取播放列表失败: ${err.message}` }));
      }
      return;
    }
  }

  // Binary stream pass-through (TS segments, MP4 with Range, HTTP-FLV live streams)
  const respHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    'Cache-Control': 'no-cache',
  };

  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    if (upstreamRes.headers[h]) {
      respHeaders[h] = upstreamRes.headers[h];
    }
  }
  if (!respHeaders['content-type']) {
    if (/\.ts(\?|#|$)/i.test(finalUrl)) respHeaders['content-type'] = 'video/mp2t';
    else if (/\.flv(\?|#|$)/i.test(finalUrl)) respHeaders['content-type'] = 'video/x-flv';
    else if (/\.mp4(\?|#|$)/i.test(finalUrl)) respHeaders['content-type'] = 'video/mp4';
    else respHeaders['content-type'] = 'application/octet-stream';
  }

  res.writeHead(status, respHeaders);
  upstreamRes.pipe(res);
  upstreamRes.on('error', () => {
    if (!res.writableEnded) res.end();
  });
}

module.exports = {
  DEFAULT_UA,
  isValidHttpUrl,
  fetchUpstreamBuffer,
  fetchSourcePreview,
  rewriteM3u8,
  proxyStream,
};
