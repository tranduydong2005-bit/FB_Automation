import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Copy,
  Eye,
  Film,
  Image as ImageIcon,
  Link as LinkIcon,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { formatApiError } from '../components/PostFormHelpers';
import { formatBytes, formatDateTime, StatusBadge } from '../components/StatusBadge';
import { mediaApi, type MediaFromUrlInput } from '../lib/api';
import type { MediaAsset, MediaStatus, MediaType } from '../types/api';

const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_VIDEO_SIZE_BYTES = 200 * 1024 * 1024; // 200 MB

const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const VIDEO_MIME_TYPES = new Set(['video/mp4', 'video/quicktime']);

export function MediaPage() {
  const [items, setItems] = useState<MediaAsset[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  const [typeFilter, setTypeFilter] = useState<'' | MediaType>('');
  const [statusFilter, setStatusFilter] = useState<'' | MediaStatus>('ready');

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Upload file local
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);

  // Add from URL modal / panel
  const [urlFormOpen, setUrlFormOpen] = useState(false);
  const [urlMediaType, setUrlMediaType] = useState<MediaType>('image');
  const [urlInput, setUrlInput] = useState('');
  const [urlMimeType, setUrlMimeType] = useState<MediaFromUrlInput['mime_type']>('image/jpeg');
  const [urlSubmitting, setUrlSubmitting] = useState(false);

  // Detail modal
  const [viewingMedia, setViewingMedia] = useState<MediaAsset | null>(null);
  const [viewLoading, setViewLoading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const loadMedia = useCallback(
    async (cursor?: string | null) => {
      const isMore = Boolean(cursor);
      if (isMore) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);

      try {
        const res = await mediaApi.list({
          limit: 20,
          cursor: cursor || undefined,
          media_type: typeFilter || undefined,
          status: statusFilter || undefined,
        });
        setItems((prev) => (isMore ? [...prev, ...res.data.items] : res.data.items));
        setNextCursor(res.data.next_cursor);
      } catch (err) {
        setErrorMsg(formatApiError(err, 'Không tải được danh sách Media'));
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [typeFilter, statusFilter]
  );

  useEffect(() => {
    void loadMedia(null);
  }, [loadMedia]);

  function handleSelectFile(file: File | null) {
    setErrorMsg(null);
    setFeedback(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }

    const mime = file.type.toLowerCase();
    const isImage = IMAGE_MIME_TYPES.has(mime);
    const isVideo = VIDEO_MIME_TYPES.has(mime);

    if (!isImage && !isVideo) {
      setSelectedFile(null);
      setErrorMsg(
        `Định dạng tệp không hỗ trợ (${file.type || 'không rõ'}). Chỉ hỗ trợ JPG, PNG, WebP, GIF, MP4, MOV.`
      );
      return;
    }

    if (isImage && file.size > MAX_IMAGE_SIZE_BYTES) {
      setSelectedFile(null);
      setErrorMsg(
        `Ảnh "${file.name}" (${formatBytes(file.size)}) vượt quá giới hạn tối đa 10 MB.`
      );
      return;
    }

    if (isVideo && file.size > MAX_VIDEO_SIZE_BYTES) {
      setSelectedFile(null);
      setErrorMsg(
        `Video "${file.name}" (${formatBytes(file.size)}) vượt quá giới hạn tối đa 200 MB.`
      );
      return;
    }

    setSelectedFile(file);
  }

  async function handleUploadSubmit(e: FormEvent) {
    e.preventDefault();
    if (!selectedFile) {
      setErrorMsg('Vui lòng chọn tệp ảnh hoặc video trước khi tải lên.');
      return;
    }

    setErrorMsg(null);
    setFeedback(null);
    setUploading(true);
    try {
      const res = await mediaApi.upload(selectedFile);
      setFeedback(`Đã tải lên thành công: ${res.data.media.original_filename || res.data.media.id}`);
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      await loadMedia(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Tải tệp Media thất bại'));
    } finally {
      setUploading(false);
    }
  }

  async function handleFromUrlSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setFeedback(null);

    const trimmed = urlInput.trim();
    if (!trimmed.startsWith('https://')) {
      setErrorMsg('URL nguồn bắt buộc sử dụng HTTPS (https://...).');
      return;
    }

    setUrlSubmitting(true);
    try {
      const res = await mediaApi.fromUrl({
        media_type: urlMediaType,
        remote_url: trimmed,
        mime_type: urlMimeType,
      });
      setFeedback(`Đã thêm Media từ URL: ${res.data.media.id}`);
      setUrlInput('');
      setUrlFormOpen(false);
      await loadMedia(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể tải Media từ URL'));
    } finally {
      setUrlSubmitting(false);
    }
  }

  async function handleViewDetails(mediaId: string) {
    setViewLoading(true);
    setViewingMedia(null);
    try {
      const res = await mediaApi.getDetails(mediaId);
      setViewingMedia(res.data.media);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không tải được chi tiết Media'));
    } finally {
      setViewLoading(false);
    }
  }

  async function handleDelete(item: MediaAsset) {
    const label = item.original_filename || item.remote_url || item.id;
    if (!window.confirm(`Xác nhận xóa media "${label}"?`)) {
      return;
    }
    setErrorMsg(null);
    setFeedback(null);
    setDeletingId(item.id);
    try {
      await mediaApi.remove(item.id);
      setFeedback(`Đã xóa media ${label}.`);
      if (viewingMedia?.id === item.id) {
        setViewingMedia(null);
      }
      await loadMedia(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể xóa Media'));
    } finally {
      setDeletingId(null);
    }
  }

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(`Đã sao chép ID: ${text}`);
    } catch {
      setErrorMsg('Trình duyệt không cho phép truy cập clipboard.');
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Thư viện Media</h1>
          <p className="text-sm text-slate-600">
            Tải lên ảnh (tối đa 10 MB), video (tối đa 200 MB) hoặc nhập từ URL HTTPS an toàn.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setUrlFormOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <LinkIcon className="h-3.5 w-3.5" />
            Thêm từ URL HTTPS
          </button>
          <button
            type="button"
            onClick={() => void loadMedia(null)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {errorMsg}
        </div>
      )}
      {feedback && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {feedback}
        </div>
      )}

      {/* Upload Local File */}
      <form
        onSubmit={handleUploadSubmit}
        className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-slate-900">Tải lên từ máy tính</h2>
            <p className="text-xs text-slate-500">
              Ảnh (JPG, PNG, WebP, GIF ≤ 10 MB) hoặc Video (MP4, MOV ≤ 200 MB).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime"
              onChange={(e) => handleSelectFile(e.target.files?.[0] ?? null)}
              className="block max-w-xs text-xs text-slate-600 file:mr-2 file:rounded-md file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-slate-700 hover:file:bg-slate-200"
            />
            <button
              type="submit"
              disabled={!selectedFile || uploading}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" />
              {uploading ? 'Đang tải lên...' : 'Tải lên'}
            </button>
          </div>
        </div>
        {selectedFile && (
          <div className="mt-2 rounded bg-slate-50 px-3 py-1.5 text-xs text-slate-700">
            Đã chọn: <strong>{selectedFile.name}</strong> ({selectedFile.type},{' '}
            {formatBytes(selectedFile.size)})
          </div>
        )}
      </form>

      {/* From URL Form */}
      {urlFormOpen && (
        <form
          onSubmit={handleFromUrlSubmit}
          className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">Nhập Media từ URL HTTPS</h2>
            <button
              type="button"
              onClick={() => setUrlFormOpen(false)}
              className="text-slate-400 hover:text-slate-700"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Loại Media</label>
              <select
                value={urlMediaType}
                onChange={(e) => {
                  const nextType = e.target.value as MediaType;
                  setUrlMediaType(nextType);
                  setUrlMimeType(nextType === 'video' ? 'video/mp4' : 'image/jpeg');
                }}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs"
              >
                <option value="image">Ảnh (image)</option>
                <option value="video">Video (video)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">MIME Type</label>
              <select
                value={urlMimeType}
                onChange={(e) =>
                  setUrlMimeType(e.target.value as MediaFromUrlInput['mime_type'])
                }
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs"
              >
                {urlMediaType === 'image' ? (
                  <>
                    <option value="image/jpeg">image/jpeg</option>
                    <option value="image/png">image/png</option>
                    <option value="image/webp">image/webp</option>
                    <option value="image/gif">image/gif</option>
                  </>
                ) : (
                  <>
                    <option value="video/mp4">video/mp4</option>
                    <option value="video/quicktime">video/quicktime</option>
                  </>
                )}
              </select>
            </div>
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-700">URL HTTPS</label>
              <input
                type="url"
                required
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="https://cdn.example.com/banner.jpg"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setUrlFormOpen(false)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Hủy
            </button>
            <button
              type="submit"
              disabled={urlSubmitting}
              className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {urlSubmitting ? 'Đang tải về & kiểm tra...' : 'Lưu từ URL'}
            </button>
          </div>
        </form>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-3">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-medium text-slate-600">Loại:</span>
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as '' | MediaType)}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
          >
            <option value="">Tất cả</option>
            <option value="image">Ảnh (image)</option>
            <option value="video">Video</option>
          </select>
        </div>

        <div className="flex items-center gap-2 text-xs">
          <span className="font-medium text-slate-600">Trạng thái:</span>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as '' | MediaStatus)}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
          >
            <option value="ready">Sẵn sàng (ready)</option>
            <option value="deleted">Đã xóa (deleted)</option>
            <option value="">Tất cả</option>
          </select>
        </div>

        <span className="ml-auto text-xs text-slate-500">Đang hiển thị {items.length} mục</span>
      </div>

      {/* Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 font-semibold text-slate-600">
              <tr>
                <th className="px-4 py-3">Tệp / Nguồn</th>
                <th className="px-4 py-3">Loại & MIME</th>
                <th className="px-4 py-3">Dung lượng</th>
                <th className="px-4 py-3">Trạng thái</th>
                <th className="px-4 py-3">Ngày tạo</th>
                <th className="px-4 py-3 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    Đang tải thư viện Media...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    Chưa có tệp Media nào phù hợp bộ lọc.
                  </td>
                </tr>
              ) : (
                items.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2.5">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-600">
                          {item.media_type === 'video' ? (
                            <Film className="h-4 w-4" />
                          ) : (
                            <ImageIcon className="h-4 w-4" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="max-w-xs truncate font-medium text-slate-900">
                            {item.original_filename || item.remote_url || item.id}
                          </div>
                          <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                            <span className="font-mono">{item.id.slice(0, 8)}...</span>
                            <button
                              type="button"
                              onClick={() => void copyText(item.id)}
                              className="text-slate-400 hover:text-slate-700"
                              title="Sao chép Media UUID"
                            >
                              <Copy className="h-3 w-3" />
                            </button>
                            <span>· {item.source_type}</span>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      <div className="font-medium">{item.media_type}</div>
                      <div className="text-[11px] text-slate-500">{item.mime_type}</div>
                    </td>
                    <td className="px-4 py-3 text-slate-700">{formatBytes(item.file_size_bytes)}</td>
                    <td className="px-4 py-3">
                      <StatusBadge
                        label={item.status === 'ready' ? 'ready' : 'deleted'}
                        tone={item.status === 'ready' ? 'green' : 'slate'}
                      />
                    </td>
                    <td className="px-4 py-3 text-slate-600">{formatDateTime(item.created_at)}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleViewDetails(item.id)}
                          className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          <Eye className="h-3 w-3" />
                          Chi tiết
                        </button>
                        {item.status === 'ready' && (
                          <button
                            type="button"
                            disabled={deletingId === item.id}
                            onClick={() => void handleDelete(item)}
                            className="inline-flex items-center gap-1 rounded border border-rose-200 bg-rose-50 px-2 py-1 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" />
                            Xóa
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {nextCursor && (
          <div className="border-t border-slate-200 bg-slate-50 px-4 py-3 text-center">
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => void loadMedia(nextCursor)}
              className="rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {loadingMore ? 'Đang tải thêm...' : 'Tải thêm'}
            </button>
          </div>
        )}
      </div>

      {/* Details Modal */}
      {(viewLoading || viewingMedia) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-lg rounded-xl bg-white p-5 shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-base font-semibold text-slate-900">Chi tiết Media</h3>
              <button
                type="button"
                onClick={() => setViewingMedia(null)}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {viewLoading ? (
              <div className="py-8 text-center text-xs text-slate-500">Đang tải...</div>
            ) : viewingMedia ? (
              <dl className="mt-4 space-y-2 text-xs">
                <div className="grid grid-cols-3 gap-2">
                  <dt className="font-medium text-slate-500">ID</dt>
                  <dd className="col-span-2 break-all font-mono text-slate-900">{viewingMedia.id}</dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="font-medium text-slate-500">Nguồn</dt>
                  <dd className="col-span-2 text-slate-900">{viewingMedia.source_type}</dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="font-medium text-slate-500">Loại / MIME</dt>
                  <dd className="col-span-2 text-slate-900">
                    {viewingMedia.media_type} ({viewingMedia.mime_type})
                  </dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="font-medium text-slate-500">Tên gốc</dt>
                  <dd className="col-span-2 break-all text-slate-900">
                    {viewingMedia.original_filename || '—'}
                  </dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="font-medium text-slate-500">Dung lượng</dt>
                  <dd className="col-span-2 text-slate-900">
                    {formatBytes(viewingMedia.file_size_bytes)}
                  </dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="font-medium text-slate-500">Storage Path</dt>
                  <dd className="col-span-2 break-all font-mono text-slate-800">
                    {viewingMedia.storage_path || '—'}
                  </dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="font-medium text-slate-500">Remote URL</dt>
                  <dd className="col-span-2 break-all text-slate-800">
                    {viewingMedia.remote_url || '—'}
                  </dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="font-medium text-slate-500">SHA-256</dt>
                  <dd className="col-span-2 break-all font-mono text-[11px] text-slate-700">
                    {viewingMedia.sha256_checksum}
                  </dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="font-medium text-slate-500">Trạng thái</dt>
                  <dd className="col-span-2">
                    <StatusBadge
                      label={viewingMedia.status}
                      tone={viewingMedia.status === 'ready' ? 'green' : 'slate'}
                    />
                  </dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="font-medium text-slate-500">Ngày tạo</dt>
                  <dd className="col-span-2 text-slate-900">
                    {formatDateTime(viewingMedia.created_at)}
                  </dd>
                </div>
              </dl>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
