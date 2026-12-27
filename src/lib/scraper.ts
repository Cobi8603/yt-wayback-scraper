export type ConvertMode = 'video' | 'audio';

export const WAYBACK_FAKEURL_PREFIX =
  'https://web.archive.org/web/20120523122213/http://wayback-fakeurl.archive.org/yt/';

export const DEFAULT_OUTPUT_PATH = './videos';

export const RESOLUTIONS = [
  'Resolution...',
  '144p',
  '240p',
  '360p',
  '480p',
  '720p',
  '1080p',
  '1440p',
  '2160p',
] as const;

export const RESOLUTION_SUFFIXES = [
  '_',
  '[144p]',
  '[240p]',
  '[360p]',
  '[480p]',
  '[720p]',
  '[1080p]',
  '[1440p]',
  '[2160p]',
] as const;

export const RESOLUTION_SCALES = [
  '',
  '256:144',
  '426:240',
  '640:360',
  '854:480',
  '1280:720',
  '1920:1080',
  '2560:1440',
  '3840:2160',
] as const;

export const VIDEO_FILETYPES = [
  'Filetype...',
  '3g2',
  '3gp',
  'avi',
  'flv',
  'mkv',
  'mov',
  'mp4',
  'mpeg',
  'ogv',
  'webm',
  'wmv',
] as const;

export const AUDIO_FILETYPES = [
  'Filetype...',
  'aac',
  'aiff',
  'flac',
  'm4a',
  'm4r',
  'mmf',
  'mp3',
  'ogg',
  'opus',
  'wav',
  'wma',
] as const;

export interface VideoLookupItem {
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

export interface LookupResponse {
  items: VideoLookupItem[];
  totalSubmitted: number;
  isPlaylist: boolean;
  warnings: string[];
  error?: string;
}

export interface ConversionOptions {
  mode: ConvertMode;
  resolutionIndex: number;
  videoTypeIndex: number;
  audioTypeIndex: number;
  outputPath: string;
}

export function makeValidFileName(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_').replace(/\.+$/, '').trim();
  return cleaned || 'wayback_video';
}

export function getResolutionSuffix(opts: ConversionOptions): string {
  if (opts.mode === 'video') {
    return RESOLUTION_SUFFIXES[opts.resolutionIndex] ?? '_';
  }
  return '_';
}

export function getScaleFilter(opts: ConversionOptions): string {
  if (opts.mode === 'video' && opts.resolutionIndex > 0) {
    const dim = RESOLUTION_SCALES[opts.resolutionIndex];
    return dim ? `-vf scale=${dim} ` : '';
  }
  return '';
}

export function getSelectedExtension(opts: ConversionOptions): string {
  if (opts.mode === 'video') {
    return opts.videoTypeIndex > 0 ? VIDEO_FILETYPES[opts.videoTypeIndex] : '';
  }
  return opts.audioTypeIndex > 0 ? AUDIO_FILETYPES[opts.audioTypeIndex] : '';
}

export function isDefaultConversion(opts: ConversionOptions): boolean {
  if (opts.mode === 'video') {
    return opts.resolutionIndex === 0 && opts.videoTypeIndex === 0;
  }
  return opts.audioTypeIndex === 0;
}

export function buildYtDlpCommand(urls: string[], opts: ConversionOptions): string {
  const safePath = (opts.outputPath || DEFAULT_OUTPUT_PATH).replace(/"/g, '');
  const joinedUrls = urls.map((u) => `"${u}"`).join(' ');
  if (isDefaultConversion(opts)) {
    return `yt-dlp --verbose -ci -o "${safePath}/%(title)s.%(ext)s" ${joinedUrls}`;
  }
  const ext = getSelectedExtension(opts);
  const resSuffix = getResolutionSuffix(opts);
  const vf = getScaleFilter(opts);
  const extPart = ext ? `.${ext}` : '.%(ext)s';
  return `yt-dlp --exec "ffmpeg -i ./tmp/%(id)s.%(ext)s ${vf}\"${safePath}/%(id)s${resSuffix}${extPart}\"" --verbose -ci -o "./tmp/%(id)s.%(ext)s" ${joinedUrls}`;
}

export function formatArchiveTimestamp(ts: string | null): string {
  if (!ts || ts.length < 8) return '';
  const y = ts.slice(0, 4);
  const m = ts.slice(4, 6);
  const d = ts.slice(6, 8);
  return `${y}-${m}-${d}`;
}
