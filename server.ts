import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Request, Response } from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;
const WAYBACK_FAKEURL_PREFIX =
  'https://web.archive.org/web/20120523122213/http://wayback-fakeurl.archive.org/yt/';
const MAX_IDS_PER_REQUEST = 50;
const LOOKUP_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 10000;

interface VideoLookupItem {
  id: string;
  title: string;
  waybackUrl: string;
  snapshotUrl: string | null;
  archiveTimestamp: string | null;
  status: 'archived_video' | 'archived_page' | 'not_found';
  source: 'fakeurl' | 'watch_page' | 'none';
  contentType?: string | null;
  error?: string;
}

function makeValidFileName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .replace(/\.+$/, '')
    .trim();
  return cleaned || 'wayback_video';
}

function isAllowedArchiveHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    return parsed.hostname === 'web.archive.org' || parsed.hostname === 'archive.org';
  } catch {
    return false;
  }
}

async function fetchWithTimeout(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'yt-wayback-scraper-web/1.1 (+https://web.archive.org)',
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

function extractSingleVideoId(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed) return null;

  if (VIDEO_ID_RE.test(trimmed)) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      const v = parsed.searchParams.get('v');
      if (v && VIDEO_ID_RE.test(v)) return v;
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (
        segments.length >= 2 &&
        (segments[0] === 'shorts' || segments[0] === 'embed' || segments[0] === 'v' || segments[0] === 'live')
      ) {
        if (VIDEO_ID_RE.test(segments[1])) return segments[1];
      }
    } else if (host === 'youtu.be') {
      const seg = parsed.pathname.split('/').filter(Boolean)[0];
      if (seg && VIDEO_ID_RE.test(seg)) return seg;
    } else if (host === 'web.archive.org') {
      const ytMatch = trimmed.match(/\/yt\/([A-Za-z0-9_-]{11})/);
      if (ytMatch) return ytMatch[1];
      const vMatch = trimmed.match(/[?&]v=([A-Za-z0-9_-]{11})/);
      if (vMatch) return vMatch[1];
    }
  } catch {
    // Not a full URL — match trailing 11-char YouTube ID pattern as fallback only for partial links
    const match = trimmed.match(/(?:v=|youtu\.be\/|\/yt\/)([A-Za-z0-9_-]{11})/);
    if (match) return match[1];
  }

  return null;
}

function extractPlaylistId(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  try {
    const parsed = new URL(trimmed);
    const listParam = parsed.searchParams.get('list');
    if (listParam && PLAYLIST_ID_RE.test(listParam)) {
      return listParam;
    }
  } catch {
    const match = trimmed.match(/[?&]list=([A-Za-z0-9_-]{10,64})/);
    if (match) return match[1];
  }
  return null;
}

async function fetchPlaylistVideoIds(playlistId: string): Promise<string[]> {
  if (!PLAYLIST_ID_RE.test(playlistId)) return [];
  const url = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`;
  const res = await fetchWithTimeout(url, 12000);
  if (!res.ok) {
    throw new Error(`Unable to fetch playlist (HTTP ${res.status})`);
  }
  const html = await res.text();
  const seen = new Set<string>();
  const re = /"videoId":"([A-Za-z0-9_-]{11})"/g;
  let match: RegExpExecArray | null = re.exec(html);
  while (match !== null) {
    seen.add(match[1]);
    if (seen.size >= MAX_IDS_PER_REQUEST) break;
    match = re.exec(html);
  }
  return Array.from(seen);
}

async function fetchVideoTitle(videoId: string, watchSnapshotUrl: string | null): Promise<string> {
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(
      videoId
    )}&format=json`;
    const res = await fetchWithTimeout(oembedUrl, 4500);
    if (res.ok) {
      const data = (await res.json()) as { title?: string };
      if (data.title && typeof data.title === 'string') {
        return data.title.trim();
      }
    }
  } catch {
    // Expected for deleted or private videos
  }

  if (watchSnapshotUrl && isAllowedArchiveHost(watchSnapshotUrl)) {
    try {
      const res = await fetchWithTimeout(watchSnapshotUrl, 5500);
      if (res.ok) {
        const html = await res.text();
        const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
        if (titleMatch && titleMatch[1]) {
          const decoded = titleMatch[1]
            .replace(/\s*-\s*YouTube\s*$/i, '')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&#x27;/g, "'")
            .trim();
          if (decoded && decoded.toLowerCase() !== 'youtube') {
            return decoded;
          }
        }
      }
    } catch {
      // Ignore snapshot title fetch errors
    }
  }

  return `Archived Video (${videoId})`;
}

interface CdxMatch {
  timestamp: string;
  original: string;
  mimetype: string;
}

async function queryWaybackCdx(targetUrl: string): Promise<CdxMatch | null> {
  const cdxUrl =
    `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(targetUrl)}` +
    '&output=json&limit=3&fl=timestamp,original,statuscode,mimetype&filter=statuscode:200';
  try {
    const res = await fetchWithTimeout(cdxUrl, 7500);
    if (!res.ok) return null;
    const rows = (await res.json()) as unknown;
    if (!Array.isArray(rows) || rows.length < 2) return null;
    const row = rows[1];
    if (!Array.isArray(row) || row.length < 4) return null;
    const timestamp = String(row[0] ?? '');
    const original = String(row[1] ?? '');
    const mimetype = String(row[3] ?? '');
    if (!/^\d{8,14}$/.test(timestamp)) return null;
    return { timestamp, original, mimetype };
  } catch {
    return null;
  }
}

interface WaybackAvailableResponse {
  archived_snapshots?: {
    closest?: {
      available?: boolean;
      url?: string;
      timestamp?: string;
      status?: string;
    };
  };
}

async function queryWaybackAvailable(targetUrl: string): Promise<{ url: string; timestamp: string } | null> {
  const apiUrl = `https://archive.org/wayback/available?url=${encodeURIComponent(targetUrl)}`;
  try {
    const res = await fetchWithTimeout(apiUrl, 6500);
    if (!res.ok) return null;
    const data = (await res.json()) as WaybackAvailableResponse;
    const closest = data.archived_snapshots?.closest;
    if (closest?.available && closest.url && isAllowedArchiveHost(closest.url)) {
      return {
        url: closest.url.replace(/^http:\/\//i, 'https://'),
        timestamp: closest.timestamp ?? '',
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function lookupVideoOnWayback(videoId: string): Promise<VideoLookupItem> {
  const waybackUrl = `${WAYBACK_FAKEURL_PREFIX}${videoId}`;
  const fakeTarget = `http://wayback-fakeurl.archive.org/yt/${videoId}`;
  const watchTarget = `https://www.youtube.com/watch?v=${videoId}`;

  const [fakeCdx, watchAvail] = await Promise.all([
    queryWaybackCdx(fakeTarget),
    queryWaybackAvailable(watchTarget),
  ]);

  if (fakeCdx) {
    const rawSnapshotUrl = `https://web.archive.org/web/${fakeCdx.timestamp}id_/${fakeTarget}`;
    const title = await fetchVideoTitle(videoId, watchAvail?.url ?? null);
    return {
      id: videoId,
      title,
      waybackUrl,
      snapshotUrl: rawSnapshotUrl,
      archiveTimestamp: fakeCdx.timestamp,
      status: 'archived_video',
      source: 'fakeurl',
      contentType: fakeCdx.mimetype || null,
    };
  }

  // Fallback check on wayback/available for fakeurl
  const fakeAvail = await queryWaybackAvailable(fakeTarget);
  if (fakeAvail) {
    const title = await fetchVideoTitle(videoId, watchAvail?.url ?? null);
    return {
      id: videoId,
      title,
      waybackUrl,
      snapshotUrl: fakeAvail.url,
      archiveTimestamp: fakeAvail.timestamp || null,
      status: 'archived_video',
      source: 'fakeurl',
      contentType: 'video/mp4',
    };
  }

  if (watchAvail) {
    const title = await fetchVideoTitle(videoId, watchAvail.url);
    return {
      id: videoId,
      title,
      waybackUrl,
      snapshotUrl: watchAvail.url,
      archiveTimestamp: watchAvail.timestamp || null,
      status: 'archived_page',
      source: 'watch_page',
      contentType: 'text/html',
    };
  }

  return {
    id: videoId,
    title: `Unavailable (${videoId})`,
    waybackUrl,
    snapshotUrl: null,
    archiveTimestamp: null,
    status: 'not_found',
    source: 'none',
    contentType: null,
  };
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function runNext(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runNext());
  await Promise.all(workers);
  return results;
}

function createApp(): express.Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      mode: 'web-wayback-http',
      timestamp: new Date().toISOString(),
    });
  });

  app.post('/api/lookup', async (req: Request, res: Response) => {
    const body = req.body as { input?: unknown };
    const rawInput = typeof body?.input === 'string' ? body.input.trim() : '';

    if (!rawInput) {
      res.status(400).json({
        items: [],
        totalSubmitted: 0,
        isPlaylist: false,
        warnings: [],
        error: 'Please enter a valid Youtube URL and try again.',
      });
      return;
    }

    const warnings: string[] = [];
    const playlistId =
      rawInput.includes('playlist') || rawInput.includes('list=')
        ? extractPlaylistId(rawInput)
        : null;
    const isPlaylist = Boolean(playlistId && !rawInput.includes(',') && !rawInput.includes('\n'));

    let videoIds: string[] = [];

    if (isPlaylist && playlistId) {
      try {
        videoIds = await fetchPlaylistVideoIds(playlistId);
        if (videoIds.length === 0) {
          warnings.push('No video IDs could be extracted from that playlist page.');
        } else if (videoIds.length >= MAX_IDS_PER_REQUEST) {
          warnings.push(`Playlist lookup capped at the first ${MAX_IDS_PER_REQUEST} videos.`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Could not load playlist';
        res.status(502).json({
          items: [],
          totalSubmitted: 0,
          isPlaylist: true,
          warnings: [message],
          error: 'Could not read that YouTube playlist. Try pasting video URLs or IDs directly.',
        });
        return;
      }
    } else {
      const tokens = rawInput
        .split(/[\s,;]+/)
        .map((t) => t.trim())
        .filter(Boolean);

      const seen = new Set<string>();
      for (const token of tokens) {
        const id = extractSingleVideoId(token);
        if (id) {
          seen.add(id);
        }
      }
      videoIds = Array.from(seen);

      if (videoIds.length === 0) {
        res.status(400).json({
          items: [],
          totalSubmitted: 0,
          isPlaylist: false,
          warnings: [],
          error: 'Please enter a valid Youtube URL and try again.',
        });
        return;
      }

      if (videoIds.length > MAX_IDS_PER_REQUEST) {
        warnings.push(`Only the first ${MAX_IDS_PER_REQUEST} video IDs were checked.`);
        videoIds = videoIds.slice(0, MAX_IDS_PER_REQUEST);
      }
    }

    try {
      const items = await runWithConcurrency(videoIds, LOOKUP_CONCURRENCY, lookupVideoOnWayback);
      res.json({
        items,
        totalSubmitted: videoIds.length,
        isPlaylist,
        warnings,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Wayback Machine lookup failed';
      res.status(502).json({
        items: [],
        totalSubmitted: videoIds.length,
        isPlaylist,
        warnings,
        error: message,
      });
    }
  });

  app.get('/api/download', async (req: Request, res: Response) => {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    const title = typeof req.query.title === 'string' ? req.query.title.trim() : id;
    const rawExt = typeof req.query.ext === 'string' ? req.query.ext.trim().toLowerCase() : '';
    const rawRes = typeof req.query.res === 'string' ? req.query.res.trim() : '';

    if (!VIDEO_ID_RE.test(id)) {
      res.status(400).json({ error: 'Invalid YouTube video ID.' });
      return;
    }

    const fakeTarget = `http://wayback-fakeurl.archive.org/yt/${id}`;
    const cdx = await queryWaybackCdx(fakeTarget);
    const downloadUrl = cdx
      ? `https://web.archive.org/web/${cdx.timestamp}id_/${fakeTarget}`
      : `https://web.archive.org/web/20120523122213id_/http://wayback-fakeurl.archive.org/yt/${id}`;

    if (!isAllowedArchiveHost(downloadUrl)) {
      res.status(400).json({ error: 'Disallowed archive URL.' });
      return;
    }

    try {
      const upstream = await fetchWithTimeout(downloadUrl, 25000);
      if (!upstream.ok || !upstream.body) {
        res.status(404).json({
          error: 'No downloadable archived media stream found on the Wayback Machine for this ID.',
        });
        return;
      }

      const contentType = upstream.headers.get('content-type') || 'video/mp4';
      const inferredExt = contentType.includes('webm')
        ? 'webm'
        : contentType.includes('flv')
          ? 'flv'
          : contentType.includes('mpeg')
            ? 'mp3'
            : 'mp4';

      const safeExt = /^[a-z0-9]{2,5}$/.test(rawExt) ? rawExt : inferredExt;
      const safeRes = /^\[[0-9]{3,4}p\]$/.test(rawRes) ? rawRes : '';
      const filename = `${makeValidFileName(title)}${safeRes}.${safeExt}`;

      res.setHeader('Content-Type', contentType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${filename.replace(/"/g, '')}"`
      );
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }

      const reader = upstream.body.getReader();
      req.on('close', () => {
        reader.cancel().catch(() => {});
      });

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          res.write(Buffer.from(value));
        }
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : 'Download stream failed';
        res.status(502).json({ error: message });
      } else {
        res.end();
      }
    }
  });

  app.post('/api/check-ytdlp', (_req: Request, res: Response) => {
    res.json({
      message:
        'This web port queries the Internet Archive Wayback Machine directly over HTTPS (no local yt-dlp.exe binary is required). For local format conversion with yt-dlp and ffmpeg, run: yt-dlp -U',
    });
  });

  return app;
}

async function startServer(): Promise<void> {
  const app = createApp();
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, HOST, () => {
    console.log(`Youtube Wayback Scraper server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
