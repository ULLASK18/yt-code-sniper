import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3456);

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Global monitor state
const state = {
  running: false,
  status: 'idle', // idle | connecting | live | error | ended
  statusMessage: 'Ready. Paste a YouTube Live URL to start.',
  videoId: null,
  streamTitle: null,
  channelName: null,
  pollIntervalMs: 600,
  messagesScanned: 0,
  codesSniped: 0,
  snipedCodes: [], // newest first, max 200
  seenMessageIds: new Set(),
  seenCodes: new Set(),
  filters: {
    modsOnly: false,
    allowedAuthors: '',
    skipBacklog: true,
    stripSpaces: false,
    autoCopy: true,
    useHyphenated: true,
    useAlphanumeric: true,
    useKeywordPrefix: true,
    uppercaseOnly: true,
    customRegex: '',
    minLength: 8,
    maxLength: 48,
    excludeWords: 'https,http,youtube,discord,twitch,1080p,720p,60fps,2024,2025,2026',
  },
  abortController: null,
  isFirstBatch: true,
};

const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function getPublicState() {
  return {
    running: state.running,
    status: state.status,
    statusMessage: state.statusMessage,
    videoId: state.videoId,
    streamTitle: state.streamTitle,
    channelName: state.channelName,
    pollIntervalMs: state.pollIntervalMs,
    messagesScanned: state.messagesScanned,
    codesSniped: state.codesSniped,
    snipedCodes: state.snipedCodes,
    filters: state.filters,
  };
}

function extractVideoIdOrUrl(input) {
  const trimmed = (input || '').trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return `https://www.youtube.com/watch?v=${trimmed}`;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.hostname === 'youtu.be') {
        const id = u.pathname.replace(/^\//, '').split('/')[0];
        return id ? `https://www.youtube.com/watch?v=${id}` : trimmed;
      }
      if (u.pathname.startsWith('/live/')) {
        const id = u.pathname.split('/')[2];
        return id ? `https://www.youtube.com/watch?v=${id}` : trimmed;
      }
      return trimmed;
    } catch {
      return null;
    }
  }
  return null;
}

async function fetchLiveChatBootstrap(targetUrl, signal) {
  const res = await fetch(targetUrl, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal,
  });

  if (!res.ok) {
    throw new Error(`Failed to load YouTube page (HTTP ${res.status})`);
  }

  const html = await res.text();

  const apiKeyMatch = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/);
  if (!apiKeyMatch) {
    throw new Error('Could not find YouTube InnerTube API key on page.');
  }
  const apiKey = apiKeyMatch[1];

  const clientVerMatch = html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/);
  const clientVersion = clientVerMatch ? clientVerMatch[1] : '2.20250101.00.00';

  const videoIdMatch =
    html.match(/"videoId"\s*:\s*"([a-zA-Z0-9_-]{11})"/) ||
    targetUrl.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
  const videoId = videoIdMatch ? videoIdMatch[1] : null;

  const titleMatch = html.match(/<title>(.*?)<\/title>/i);
  const streamTitle = titleMatch
    ? titleMatch[1].replace(/\s*-\s*YouTube\s*$/i, '').trim()
    : 'YouTube Live Stream';

  const authorMatch = html.match(/"ownerChannelName"\s*:\s*"([^"]+)"/);
  const channelName = authorMatch ? authorMatch[1] : null;

  // Find live chat continuation token
  let continuation = null;
  const liveChatMatch = html.match(
    /"liveChatRenderer"\s*:\s*\{[\s\S]*?"continuation"\s*:\s*"([^"]+)"/
  );
  if (liveChatMatch) {
    continuation = liveChatMatch[1];
  } else {
    const reloadMatch = html.match(
      /"reloadContinuationData"\s*:\s*\{\s*"continuation"\s*:\s*"([^"]+)"/
    );
    if (reloadMatch) continuation = reloadMatch[1];
  }

  if (!continuation) {
    throw new Error(
      'Live chat is not available for this video (stream may be offline, ended, or have chat disabled).'
    );
  }

  return { apiKey, clientVersion, continuation, videoId, streamTitle, channelName };
}

function parseRunsText(runs) {
  if (!Array.isArray(runs)) return '';
  return runs
    .map((r) => {
      if (typeof r.text === 'string') return r.text;
      if (r.emoji?.shortcuts?.[0]) return r.emoji.shortcuts[0];
      return '';
    })
    .join('');
}

function parseChatItem(action) {
  // Handle regular messages, super chats, and pinned banners
  if (action.addChatItemAction?.item) {
    const item = action.addChatItemAction.item;
    const renderer =
      item.liveChatTextMessageRenderer || item.liveChatPaidMessageRenderer;
    if (!renderer) return null;

    const id = renderer.id || crypto.randomUUID();
    const author = renderer.authorName?.simpleText || 'Unknown';
    const message = parseRunsText(renderer.message?.runs);
    const badges = renderer.authorBadges || [];
    let isOwner = false;
    let isModerator = false;
    let isVerified = false;
    let isMember = false;

    for (const b of badges) {
      const iconType = b.liveChatAuthorBadgeRenderer?.icon?.iconType || '';
      const tooltip = (b.liveChatAuthorBadgeRenderer?.tooltip || '').toLowerCase();
      if (iconType === 'OWNER' || tooltip.includes('owner')) isOwner = true;
      if (iconType === 'MODERATOR' || tooltip.includes('moderator')) isModerator = true;
      if (iconType === 'VERIFIED' || tooltip.includes('verified')) isVerified = true;
      if (b.liveChatAuthorBadgeRenderer?.customThumbnail || tooltip.includes('member')) {
        isMember = true;
      }
    }

    return {
      id,
      author,
      message,
      isOwner,
      isModerator,
      isVerified,
      isMember,
      isPinned: false,
      timestamp: Date.now(),
    };
  }

  if (action.addBannerToLiveChatCommand?.bannerRenderer?.liveChatBannerRenderer) {
    const banner = action.addBannerToLiveChatCommand.bannerRenderer.liveChatBannerRenderer;
    const renderer = banner.contents?.liveChatTextMessageRenderer;
    if (!renderer) return null;
    return {
      id: `pin-${renderer.id || crypto.randomUUID()}`,
      author: renderer.authorName?.simpleText || 'Pinned',
      message: parseRunsText(renderer.message?.runs),
      isOwner: true,
      isModerator: true,
      isVerified: true,
      isMember: false,
      isPinned: true,
      timestamp: Date.now(),
    };
  }

  return null;
}

function extractCodes(text, filters) {
  if (!text) return [];
  const found = new Set();
  const excluded = new Set(
    (filters.excludeWords || '')
      .split(',')
      .map((w) => w.trim().toUpperCase())
      .filter(Boolean)
  );

  const minLen = Number(filters.minLength) || 4;
  const maxLen = Number(filters.maxLength) || 64;

  const tryAdd = (raw) => {
    const cleaned = raw.trim().replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
    if (cleaned.length < minLen || cleaned.length > maxLen) return;
    if (excluded.has(cleaned.toUpperCase())) return;
    // Ignore pure numbers unless hyphenated
    if (/^\d+$/.test(cleaned)) return;
    found.add(cleaned);
  };

  // 1. Hyphenated or Underscore token codes e.g. ABCD-EFGH-1234 or mfp_gift_fyapqXbUim6iuR3EVSt3Y
  if (filters.useHyphenated) {
    const re = /\b[A-Za-z0-9]{2,12}(?:[-_][A-Za-z0-9]{2,32}){1,5}\b/g;
    for (const m of text.matchAll(re)) {
      if ((/[A-Za-z]/.test(m[0]) && /\d/.test(m[0])) || m[0] === m[0].toUpperCase()) {
        tryAdd(m[0]);
      }
    }
  }

  // 2. Alphanumeric mixed codes e.g. Z90YBXFBLKY or high-entropy mixed-case tokens
  if (filters.useAlphanumeric) {
    const re = filters.uppercaseOnly
      ? /\b(?:(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{4,48}|(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{10,48})\b/g
      : /\b(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{4,48}\b/g;
    for (const m of text.matchAll(re)) {
      tryAdd(m[0]);
    }
  }

  // 3. Keyword-prefixed codes e.g. "code: MYPROMO" or "redeem FREEGIFT"
  if (filters.useKeywordPrefix) {
    const re = /\b(?:code|key|redeem|claim|promo|gift|pin|voucher)\s*(?:is|:|=|-|->)?\s*([A-Za-z0-9_-]{4,32})\b/gi;
    for (const m of text.matchAll(re)) {
      if (m[1]) tryAdd(m[1]);
    }
  }

  // 4. Custom regex
  if (filters.customRegex && filters.customRegex.trim()) {
    try {
      const re = new RegExp(filters.customRegex.trim(), 'g');
      for (const m of text.matchAll(re)) {
        tryAdd(m[1] || m[0]);
      }
    } catch {
      // Ignore invalid regex during typing
    }
  }

  return Array.from(found);
}

function copyToSystemClipboard(text) {
  return new Promise((resolve) => {
    try {
      const proc = spawn('clip', [], { windowsHide: true });
      proc.on('error', () => resolve(false));
      proc.on('close', (code) => resolve(code === 0));
      proc.stdin.end(text, 'utf8');
    } catch {
      resolve(false);
    }
  });
}

function processChatItem(msg, { isBacklog = false } = {}) {
  if (!msg || !msg.message) return;
  if (state.seenMessageIds.has(msg.id)) return;

  state.seenMessageIds.add(msg.id);
  if (state.seenMessageIds.size > 5000) {
    const first = state.seenMessageIds.values().next().value;
    state.seenMessageIds.delete(first);
  }

  state.messagesScanned += 1;
  broadcast('chat', msg);

  if (isBacklog && state.filters.skipBacklog) {
    return;
  }

  const allowedList = (state.filters.allowedAuthors || '')
    .split(',')
    .map((a) => a.trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean);
  const authorNorm = (msg.author || '').trim().replace(/^@/, '').toLowerCase();
  const isAllowedAuthor = allowedList.includes(authorNorm);

  if (allowedList.length > 0 && state.filters.modsOnly) {
    if (!msg.isOwner && !msg.isModerator && !msg.isPinned && !isAllowedAuthor) return;
  } else if (allowedList.length > 0) {
    if (!isAllowedAuthor) return;
  } else if (state.filters.modsOnly && !msg.isOwner && !msg.isModerator && !msg.isPinned) {
    return;
  }

  const textToScan = state.filters.stripSpaces
    ? msg.message.replace(/\s+/g, '')
    : msg.message;
  const codes = extractCodes(textToScan, state.filters);
  for (const code of codes) {
    const key = code.toUpperCase();
    if (state.seenCodes.has(key)) continue;
    state.seenCodes.add(key);

    const entry = {
      id: crypto.randomUUID(),
      code,
      author: msg.author,
      message: msg.message,
      isOwner: msg.isOwner,
      isModerator: msg.isModerator,
      isPinned: msg.isPinned,
      timestamp: Date.now(),
    };

    state.snipedCodes.unshift(entry);
    if (state.snipedCodes.length > 200) {
      state.snipedCodes.pop();
    }
    state.codesSniped += 1;

    if (state.filters.autoCopy) {
      copyToSystemClipboard(code);
      entry.autoCopied = true;
    }

    broadcast('code', entry);
  }

  broadcast('stats', {
    messagesScanned: state.messagesScanned,
    codesSniped: state.codesSniped,
  });
}

async function runMonitorLoop(targetUrl) {
  const controller = new AbortController();
  state.abortController = controller;
  state.running = true;
  state.status = 'connecting';
  state.statusMessage = 'Connecting to YouTube Live Chat...';
  state.isFirstBatch = true;
  broadcast('status', getPublicState());

  try {
    const boot = await fetchLiveChatBootstrap(targetUrl, controller.signal);
    state.videoId = boot.videoId;
    state.streamTitle = boot.streamTitle;
    state.channelName = boot.channelName;
    state.status = 'live';
    state.statusMessage = `Sniping live chat: ${boot.streamTitle}`;
    broadcast('status', getPublicState());

    let continuation = boot.continuation;

    while (state.running && !controller.signal.aborted && continuation) {
      const chatRes = await fetch(
        `https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=${boot.apiKey}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
          },
          body: JSON.stringify({
            context: {
              client: {
                clientName: 'WEB',
                clientVersion: boot.clientVersion,
              },
            },
            continuation,
          }),
          signal: controller.signal,
        }
      );

      if (!chatRes.ok) {
        throw new Error(`YouTube chat API returned HTTP ${chatRes.status}`);
      }

      const data = await chatRes.json();
      const liveChatCont = data?.continuationContents?.liveChatContinuation;

      if (!liveChatCont) {
        state.status = 'ended';
        state.statusMessage = 'Live stream or chat has ended.';
        state.running = false;
        broadcast('status', getPublicState());
        break;
      }

      const actions = liveChatCont.actions || [];
      for (const action of actions) {
        const parsed = parseChatItem(action);
        if (parsed) {
          processChatItem(parsed, { isBacklog: state.isFirstBatch });
        }
      }
      state.isFirstBatch = false;

      // Get next continuation
      const conts = liveChatCont.continuations || [];
      const nextObj =
        conts[0]?.invalidationContinuationData ||
        conts[0]?.timedContinuationData ||
        conts[0]?.reloadContinuationData;

      continuation = nextObj?.continuation || null;
      const ytTimeout = Number(nextObj?.timeoutMs || 1000);
      const waitMs = Math.max(300, Math.min(ytTimeout, state.pollIntervalMs));

      await new Promise((resolve) => {
        const t = setTimeout(resolve, waitMs);
        controller.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true }
        );
      });
    }
  } catch (err) {
    if (controller.signal.aborted) {
      state.status = 'idle';
      state.statusMessage = 'Stopped.';
    } else {
      state.status = 'error';
      state.statusMessage = err?.message || 'Unknown error';
    }
    state.running = false;
    broadcast('status', getPublicState());
  }
}

function stopMonitor() {
  state.running = false;
  if (state.abortController) {
    state.abortController.abort();
    state.abortController = null;
  }
  state.status = 'idle';
  state.statusMessage = 'Stopped.';
  broadcast('status', getPublicState());
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'GET' && reqUrl.pathname === '/') {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  if (req.method === 'GET' && reqUrl.pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    sseClients.add(res);
    res.write(`event: init\ndata: ${JSON.stringify(getPublicState())}\n\n`);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'GET' && reqUrl.pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getPublicState()));
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/start') {
    try {
      const body = await readJsonBody(req);
      const targetUrl = extractVideoIdOrUrl(body.url);
      if (!targetUrl) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Please enter a valid YouTube Live URL or Video ID.' }));
        return;
      }
      if (body.filters) {
        state.filters = { ...state.filters, ...body.filters };
      }
      if (body.pollIntervalMs) {
        state.pollIntervalMs = Math.max(250, Math.min(5000, Number(body.pollIntervalMs)));
      }
      stopMonitor();
      state.seenMessageIds.clear();
      runMonitorLoop(targetUrl);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/stop') {
    stopMonitor();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/filters') {
    try {
      const body = await readJsonBody(req);
      state.filters = { ...state.filters, ...body };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, filters: state.filters }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/clear') {
    state.snipedCodes = [];
    state.seenCodes.clear();
    state.codesSniped = 0;
    broadcast('init', getPublicState());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/simulate') {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const randCode = Array.from({ length: 11 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    const samples = [
      { author: 'StreamMod', message: `FAST! ${randCode}`, isModerator: true },
      { author: 'HostChannel', message: `Drop: ${randCode} go go go!`, isOwner: true },
      { author: 'GiveawayBot', message: `Claim now: ${randCode}`, isModerator: true },
      { author: 'Viewer123', message: `${randCode}`, isModerator: false },
    ];
    const pick = samples[Math.floor(Math.random() * samples.length)];
    processChatItem(
      {
        id: `sim-${crypto.randomUUID()}`,
        author: pick.author,
        message: pick.message,
        isOwner: Boolean(pick.isOwner),
        isModerator: Boolean(pick.isModerator),
        isVerified: false,
        isMember: false,
        isPinned: false,
        timestamp: Date.now(),
      },
      { isBacklog: false }
    );
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`YT Live Code Sniper running at http://127.0.0.1:${PORT}`);
});
