import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, MouseEvent } from 'react';
import {
  ClipboardPaste,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import {
  AUDIO_FILETYPES,
  DEFAULT_OUTPUT_PATH,
  RESOLUTIONS,
  VIDEO_FILETYPES,
  buildYtDlpCommand,
  formatArchiveTimestamp,
  getResolutionSuffix,
  getSelectedExtension,
  isDefaultConversion,
} from './lib/scraper';
import type { ConvertMode, LookupResponse, VideoLookupItem } from './lib/scraper';

const STORAGE_KEY_OUTPUT_PATH = 'yt_wayback_output_path';

interface ModalState {
  title: string;
  message: string;
  command?: string;
  links?: Array<{ label: string; href: string }>;
}

interface DirectoryHandleLike {
  name: string;
}

declare global {
  interface Window {
    showDirectoryPicker?: () => Promise<DirectoryHandleLike>;
  }
}

export default function App() {
  const [urlInput, setUrlInput] = useState('');
  const [skipSelection, setSkipSelection] = useState(false);
  const [items, setItems] = useState<VideoLookupItem[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastClickedIndex, setLastClickedIndex] = useState<number | null>(null);

  const [mode, setMode] = useState<ConvertMode>('video');
  const [resolutionIndex, setResolutionIndex] = useState(0);
  const [videoTypeIndex, setVideoTypeIndex] = useState(0);
  const [audioTypeIndex, setAudioTypeIndex] = useState(0);

  const [outputPath, setOutputPath] = useState(DEFAULT_OUTPUT_PATH);
  const [isLoading, setIsLoading] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState(DEFAULT_OUTPUT_PATH);
  const [downloadHistory, setDownloadHistory] = useState<string[]>([]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY_OUTPUT_PATH);
      if (saved) {
        setOutputPath(saved);
        setPathDraft(saved);
      }
    } catch {
      // Ignore storage access errors
    }
  }, []);

  const persistOutputPath = (nextPath: string) => {
    const cleaned = nextPath.trim() || DEFAULT_OUTPUT_PATH;
    setOutputPath(cleaned);
    setPathDraft(cleaned);
    try {
      window.localStorage.setItem(STORAGE_KEY_OUTPUT_PATH, cleaned);
    } catch {
      // Ignore storage access errors
    }
  };

  const conversionOptions = {
    mode,
    resolutionIndex,
    videoTypeIndex,
    audioTypeIndex,
    outputPath,
  };

  const triggerBrowserDownload = (item: VideoLookupItem) => {
    const params = new URLSearchParams({
      id: item.id,
      title: item.title,
    });
    const ext = getSelectedExtension(conversionOptions);
    if (ext) params.set('ext', ext);
    if (mode === 'video' && resolutionIndex > 0) {
      params.set('res', getResolutionSuffix(conversionOptions));
    }

    const link = document.createElement('a');
    link.href = `/api/download?${params.toString()}`;
    link.rel = 'noopener noreferrer';
    link.download = `${item.title}.${ext || 'mp4'}`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    setDownloadHistory((prev) => [
      `${item.title} | ${item.id} (${ext || 'original'})`,
      ...prev.filter((entry) => !entry.includes(`| ${item.id} `)),
    ]);
  };

  const handleDownloadTargets = async (targets: VideoLookupItem[]) => {
    if (targets.length === 0) {
      setModal({
        title: 'No Videos Selected',
        message: 'Select one or more archived videos from the list before downloading.',
      });
      return;
    }

    const downloadable = targets.filter((t) => t.status === 'archived_video');
    const pageOnly = targets.filter((t) => t.status === 'archived_page');
    const missing = targets.filter((t) => t.status === 'not_found');

    const command = buildYtDlpCommand(
      targets.map((t) => t.waybackUrl),
      conversionOptions
    );
    const hasConversion = !isDefaultConversion(conversionOptions);

    if (downloadable.length === 0) {
      setModal({
        title: 'No Direct Video Stream Found',
        message:
          pageOnly.length > 0
            ? 'No direct Wayback Machine video file was found, but archived YouTube watch page snapshot(s) exist below.'
            : 'None of the selected videos were found on the Wayback Machine.',
        links: pageOnly
          .filter((p) => p.snapshotUrl)
          .map((p) => ({
            label: `${p.title} | ${p.id}`,
            href: p.snapshotUrl as string,
          })),
        command,
      });
      return;
    }

    setIsDownloading(true);
    try {
      for (const item of downloadable) {
        triggerBrowserDownload(item);
      }

      if (hasConversion || pageOnly.length > 0 || missing.length > 0) {
        const notes: string[] = [];
        notes.push(
          `Started browser download for ${downloadable.length} archived video${downloadable.length === 1 ? '' : 's'}.`
        );
        if (hasConversion) {
          notes.push(
            'Because ffmpeg conversion runs locally on desktop, use the command below with yt-dlp and ffmpeg to re-encode to the exact selected format/resolution.'
          );
        }
        if (pageOnly.length > 0) {
          notes.push(`${pageOnly.length} item(s) only had archived watch page snapshots.`);
        }
        if (missing.length > 0) {
          notes.push(`${missing.length} item(s) had no Wayback Machine archive.`);
        }

        setModal({
          title: 'Download Started',
          message: notes.join(' '),
          command,
          links: pageOnly
            .filter((p) => p.snapshotUrl)
            .map((p) => ({
              label: `${p.title} | ${p.id}`,
              href: p.snapshotUrl as string,
            })),
        });
      }
    } finally {
      setIsDownloading(false);
    }
  };

  const runLookup = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setModal({
        title: 'Invalid URL',
        message: 'Please enter a valid Youtube URL and try again.',
      });
      return;
    }

    setIsLoading(true);
    setItems([]);
    setSelectedIds(new Set());
    setLastClickedIndex(null);

    try {
      const response = await fetch('/api/lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: trimmed }),
      });

      const data = (await response.json()) as LookupResponse;
      if (!response.ok || data.error) {
        setModal({
          title: 'Lookup Error',
          message: data.error || 'Could not query the Wayback Machine.',
        });
        return;
      }

      setItems(data.items);

      const archivedVideos = data.items.filter((i) => i.status === 'archived_video');
      const archivedAny = data.items.filter((i) => i.status !== 'not_found');

      if (archivedAny.length === 0) {
        setModal({
          title: data.isPlaylist ? 'No archived videos found' : 'No archived video found',
          message: data.isPlaylist
            ? 'Deleted videos from this playlist were not found on the Wayback Machine.'
            : 'Deleted video was not found on the Wayback Machine.',
        });
        return;
      }

      if (skipSelection && archivedVideos.length > 0) {
        await handleDownloadTargets(archivedVideos);
      } else if (data.warnings.length > 0) {
        setModal({
          title: 'Lookup Notice',
          message: data.warnings.join(' '),
        });
      }
    } catch {
      setModal({
        title: 'Network Error',
        message: 'Could not reach the server to check the Wayback Machine. Please try again.',
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleSubmit = () => {
    void runLookup(urlInput);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSubmit();
    }
  };

  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setUrlInput(text);
      }
    } catch {
      setModal({
        title: 'Clipboard Unavailable',
        message: 'Your browser blocked clipboard access. Press Ctrl+V (or Cmd+V) in the URL box.',
      });
    }
  };

  const handleUploadClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const lines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const joined = lines.join(', ');
      setUrlInput(joined);
      await runLookup(text);
    } catch {
      setModal({
        title: 'File Error',
        message: 'Could not read the selected .txt file.',
      });
    } finally {
      e.target.value = '';
    }
  };

  const handleItemClick = (index: number, item: VideoLookupItem, e: MouseEvent<HTMLButtonElement>) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (e.shiftKey && lastClickedIndex !== null) {
        const start = Math.min(lastClickedIndex, index);
        const end = Math.max(lastClickedIndex, index);
        for (let i = start; i <= end; i += 1) {
          next.add(items[i].id);
        }
      } else if (e.ctrlKey || e.metaKey) {
        if (next.has(item.id)) {
          next.delete(item.id);
        } else {
          next.add(item.id);
        }
      } else {
        if (next.has(item.id) && next.size === 1) {
          next.clear();
        } else {
          next.clear();
          next.add(item.id);
        }
      }
      return next;
    });
    setLastClickedIndex(index);
  };

  const handleDownloadSelected = () => {
    const selected = items.filter((item) => selectedIds.has(item.id));
    void handleDownloadTargets(selected);
  };

  const handleDownloadAll = () => {
    void handleDownloadTargets(items);
  };

  const handleCheckUpdate = async () => {
    try {
      const res = await fetch('/api/check-ytdlp', { method: 'POST' });
      const data = (await res.json()) as { message?: string };
      setModal({
        title: 'yt-dlp Update Check',
        message:
          data.message ||
          'This web version checks the Wayback Machine directly. Run yt-dlp -U on desktop to update yt-dlp.',
        command: 'yt-dlp -U',
      });
    } catch {
      setModal({
        title: 'yt-dlp Update Check',
        message: 'This web version checks the Wayback Machine directly over HTTPS.',
        command: 'yt-dlp -U',
      });
    }
  };

  const handleBrowse = async () => {
    if (window.showDirectoryPicker) {
      try {
        const handle = await window.showDirectoryPicker();
        persistOutputPath(handle.name);
        return;
      } catch {
        // User cancelled or picker blocked inside iframe
      }
    }
    setEditingPath(true);
    setPathDraft(outputPath);
  };

  const handleOpenFolder = () => {
    setModal({
      title: 'Output Path',
      message:
        downloadHistory.length > 0
          ? `Files downloaded in this browser are saved to your browser Downloads folder (configured label: ${outputPath}). Recent downloads:`
          : `Files downloaded in this browser are saved to your browser Downloads folder (configured label: ${outputPath}).`,
      links: undefined,
    });
  };

  const handleCopyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div className="min-h-screen w-full bg-[#dbeafe] flex items-center justify-center p-3 sm:p-6">
      <main className="relative w-full max-w-[963px] bg-[#f0f8ff] shadow-xl border border-slate-300 text-slate-900">
        {/* Top bar: logo + update button */}
        <div className="flex items-start justify-between px-5 sm:px-10 pt-5 sm:pt-8 pb-4">
          <img
            src="/wayback_logo.png"
            alt="Youtube Wayback Scraper"
            className="w-[240px] sm:w-[303px] h-auto object-contain select-none"
          />

          <div className="flex items-center gap-2 pt-0">
            <button
              type="button"
              onClick={handleCheckUpdate}
              title="Update yt-dlp / Archive Engine Info"
              aria-label="Update yt-dlp"
              className="w-10 h-10 flex items-center justify-center border border-[#87cefa] bg-white/80 hover:bg-sky-50 text-sky-700 cursor-pointer transition-colors"
            >
              <RefreshCw className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* URL Input Bar + Submit */}
        <div className="px-5 sm:px-10">
          <div className="flex flex-col sm:flex-row items-stretch">
            <div className="flex-1 min-h-[44px] bg-white border border-slate-300 flex items-center gap-1.5 px-2.5 py-1.5">
              <input
                type="text"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Input the url(s)/ID(s) of deleted Youtube videos or a playlist containing deleted videos."
                className="flex-1 min-w-0 bg-transparent text-[15px] text-slate-900 placeholder:text-slate-400 outline-none"
                aria-label="YouTube URL or video ID input"
              />
              <button
                type="button"
                onClick={handlePaste}
                className="shrink-0 h-[26px] px-2 flex items-center gap-1 bg-white border border-slate-300 hover:bg-slate-50 text-xs text-slate-800 cursor-pointer"
              >
                <ClipboardPaste className="w-3.5 h-3.5" />
                <span>Paste</span>
              </button>
              <button
                type="button"
                onClick={handleUploadClick}
                className="shrink-0 h-[26px] px-2 flex items-center gap-1 bg-white border border-slate-300 hover:bg-slate-50 text-xs text-slate-800 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Upload</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,text/plain"
                onChange={handleFileChange}
                className="hidden"
                aria-label="Upload text file of YouTube URLs or IDs"
              />
            </div>

            <button
              type="button"
              onClick={handleSubmit}
              disabled={isLoading}
              className="sm:w-[99px] h-[44px] bg-[#4682b4] hover:bg-[#3b6f9b] disabled:bg-[#7aa3c5] text-white font-bold text-base cursor-pointer shrink-0 transition-colors"
            >
              {isLoading ? 'Checking' : 'Submit'}
            </button>
          </div>

          {/* Skip selection checkbox */}
          <div className="flex justify-center mt-3 mb-3">
            <label className="inline-flex items-center gap-2 text-[13px] text-slate-800 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={skipSelection}
                onChange={(e) => setSkipSelection(e.target.checked)}
                className="w-4 h-4 accent-[#4682b4]"
              />
              <span>Skip selection and automatically download all available deleted videos.</span>
            </label>
          </div>

          {/* Multi-select ListBox */}
          <div
            role="listbox"
            aria-label="Archived videos found"
            aria-multiselectable="true"
            className="w-full h-[180px] overflow-y-auto bg-white border border-slate-400 text-[15px]"
          >
            {isLoading ? (
              <div className="h-full flex items-center justify-center text-slate-500 text-sm px-4">
                Checking the Wayback Machine for archived snapshots...
              </div>
            ) : items.length === 0 ? (
              <div className="h-full flex items-center justify-center text-slate-400 text-sm px-4 text-center">
                Found archived video names and IDs will appear here after you click Submit.
              </div>
            ) : (
              items.map((item, idx) => {
                const isSelected = selectedIds.has(item.id);
                const dateLabel = formatArchiveTimestamp(item.archiveTimestamp);
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={(e) => handleItemClick(idx, item, e)}
                    className={`w-full text-left px-3 py-1.5 flex items-center justify-between gap-3 border-b border-slate-100 cursor-pointer ${
                      isSelected
                        ? 'bg-[#0078d7] text-white'
                        : 'bg-white text-slate-900 hover:bg-sky-50'
                    }`}
                  >
                    <span className="truncate font-normal">
                      {item.title} | {item.id}
                    </span>
                    <span
                      className={`shrink-0 flex items-center gap-2 text-xs ${
                        isSelected ? 'text-sky-100' : 'text-slate-500'
                      }`}
                    >
                      {dateLabel && <span>{dateLabel}</span>}
                      {item.status === 'archived_video' && (
                        <span
                          className={
                            isSelected ? 'text-white font-semibold' : 'text-emerald-700 font-semibold'
                          }
                        >
                          Video archived
                        </span>
                      )}
                      {item.status === 'archived_page' && (
                        <span
                          className={
                            isSelected ? 'text-amber-100 font-semibold' : 'text-amber-700 font-semibold'
                          }
                        >
                          Page only
                        </span>
                      )}
                      {item.status === 'not_found' && (
                        <span className={isSelected ? 'text-rose-100' : 'text-rose-600'}>
                          Not found
                        </span>
                      )}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          {/* Convert To toolbar */}
          <div className="flex flex-wrap items-center justify-end gap-2 mt-2 mb-2.5">
            <span className="text-[15px] text-slate-800 mr-1">Convert To:</span>

            <select
              aria-label="Conversion mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as ConvertMode)}
              className="h-[30px] px-2 bg-white border border-slate-400 text-[15px] text-slate-900"
            >
              <option value="video">Video</option>
              <option value="audio">Audio</option>
            </select>

            {mode === 'video' ? (
              <>
                <select
                  aria-label="Video filetype"
                  value={videoTypeIndex}
                  onChange={(e) => setVideoTypeIndex(Number(e.target.value))}
                  className="h-[30px] px-2 bg-white border border-slate-400 text-[15px] text-slate-900"
                >
                  {VIDEO_FILETYPES.map((ft, idx) => (
                    <option key={ft} value={idx}>
                      {ft}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Video resolution"
                  value={resolutionIndex}
                  onChange={(e) => setResolutionIndex(Number(e.target.value))}
                  className="h-[30px] px-2 bg-white border border-slate-400 text-[15px] text-slate-900"
                >
                  {RESOLUTIONS.map((res, idx) => (
                    <option key={res} value={idx}>
                      {res}
                    </option>
                  ))}
                </select>
              </>
            ) : (
              <select
                aria-label="Audio filetype"
                value={audioTypeIndex}
                onChange={(e) => setAudioTypeIndex(Number(e.target.value))}
                className="h-[30px] px-2 bg-white border border-slate-400 text-[15px] text-slate-900"
              >
                {AUDIO_FILETYPES.map((ft, idx) => (
                  <option key={ft} value={idx}>
                    {ft}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Download Selected / Download All buttons */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6 mb-4">
            <button
              type="button"
              onClick={handleDownloadSelected}
              disabled={isDownloading || items.length === 0}
              className="h-[34px] bg-[#2e8b57] hover:bg-[#267349] disabled:bg-[#7fb397] text-white font-bold text-xs tracking-wide border border-[#236b43] flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download Selected</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadAll}
              disabled={isDownloading || items.length === 0}
              className="h-[34px] bg-[#2e8b57] hover:bg-[#267349] disabled:bg-[#7fb397] text-white font-bold text-xs tracking-wide border border-[#236b43] flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download All</span>
            </button>
          </div>
        </div>

        {/* Fixed3D divider */}
        <div className="mx-2.5 border-t border-slate-300 border-b border-b-white my-3" />

        {/* Output Path Section */}
        <div className="px-5 sm:px-10 pt-2 pb-6">
          <div className="text-[15px] text-slate-900 mb-1.5">Output Path:</div>
          <div className="flex flex-col sm:flex-row items-stretch">
            <div className="flex-1 min-h-[44px] bg-[#f0f0f0] border border-slate-300 flex items-center gap-2 px-3 py-1.5">
              {editingPath ? (
                <input
                  type="text"
                  value={pathDraft}
                  onChange={(e) => setPathDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      persistOutputPath(pathDraft);
                      setEditingPath(false);
                    }
                  }}
                  onBlur={() => {
                    persistOutputPath(pathDraft);
                    setEditingPath(false);
                  }}
                  autoFocus
                  aria-label="Edit output path label"
                  className="flex-1 min-w-0 bg-white border border-slate-400 px-2 py-0.5 text-[15px] text-slate-900 outline-none"
                />
              ) : (
                <input
                  type="text"
                  value={outputPath}
                  readOnly
                  aria-label="Output path"
                  className="flex-1 min-w-0 bg-transparent text-[15px] text-slate-800 outline-none"
                />
              )}

              <button
                type="button"
                onClick={handleOpenFolder}
                className="shrink-0 h-[26px] px-2.5 flex items-center gap-1 bg-[#f0f0f0] border border-slate-500 hover:bg-slate-200 text-xs text-slate-900 cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>Open</span>
              </button>
            </div>

            <button
              type="button"
              onClick={handleBrowse}
              className="sm:w-[99px] h-[44px] bg-[#c0c0c0] hover:bg-[#b0b0b0] text-slate-900 font-bold text-base cursor-pointer shrink-0 transition-colors"
            >
              Browse...
            </button>
          </div>
        </div>
      </main>

      {/* Dialog modal (replaces WinForms MessageBox.Show) */}
      {modal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-title"
        >
          <div className="w-full max-w-lg bg-[#f0f8ff] border border-slate-400 shadow-2xl">
            <div className="flex items-center justify-between bg-[#4682b4] text-white px-4 py-2">
              <h2 id="modal-title" className="font-bold text-sm">
                {modal.title}
              </h2>
              <button
                type="button"
                onClick={() => {
                  setModal(null);
                  setCopiedCmd(false);
                }}
                aria-label="Close dialog"
                className="p-0.5 hover:bg-white/20 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-3 text-sm text-slate-800">
              <p className="leading-relaxed">{modal.message}</p>

              {modal.title === 'Output Path' && downloadHistory.length > 0 && (
                <ul className="max-h-36 overflow-y-auto bg-white border border-slate-300 divide-y divide-slate-100 text-xs">
                  {downloadHistory.map((entry) => (
                    <li key={entry} className="px-2.5 py-1.5 truncate">
                      {entry}
                    </li>
                  ))}
                </ul>
              )}

              {modal.links && modal.links.length > 0 && (
                <ul className="max-h-36 overflow-y-auto bg-white border border-slate-300 divide-y divide-slate-100">
                  {modal.links.map((link) => (
                    <li key={link.href} className="px-2.5 py-1.5 flex items-center justify-between gap-2">
                      <span className="truncate text-xs">{link.label}</span>
                      <a
                        href={link.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shrink-0 inline-flex items-center gap-1 text-xs font-semibold text-[#4682b4] hover:underline"
                      >
                        <span>Open Archive</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </li>
                  ))}
                </ul>
              )}

              {modal.command && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-600">
                      Equivalent local yt-dlp command:
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyCommand(modal.command as string)}
                      className="inline-flex items-center gap-1 text-xs text-[#4682b4] hover:underline cursor-pointer"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{copiedCmd ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <pre className="p-2.5 bg-slate-900 text-slate-100 text-xs overflow-x-auto whitespace-pre-wrap break-all">
                    {modal.command}
                  </pre>
                </div>
              )}

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setModal(null);
                    setCopiedCmd(false);
                  }}
                  className="px-5 py-1.5 bg-[#4682b4] hover:bg-[#3b6f9b] text-white font-semibold text-xs cursor-pointer"
                >
                  OK
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
