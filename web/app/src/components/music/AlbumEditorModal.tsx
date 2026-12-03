import { Disc3, ImagePlus, Trash2, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { resizeImageFileToDataUrl } from '@/data/customAlbumsDb';
import { artistLine } from '@/playback/queue/builder';
import { useCustomAlbums, type AlbumEditorState } from '@/state/customAlbums';

const inputClass =
  'w-full rounded-[10px] border border-(--labelDivider) bg-quaternary px-3 py-2 type-body text-primary placeholder:text-tertiary focus:border-key focus:outline-none';

function AlbumEditorDialog({ modal }: { modal: Exclude<AlbumEditorState, null> }) {
  const navigate = useNavigate();
  const titleId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);

  const albums = useCustomAlbums((s) => s.albums);
  const closeEditor = useCustomAlbums((s) => s.closeEditor);
  const createAlbum = useCustomAlbums((s) => s.createAlbum);
  const updateAlbum = useCustomAlbums((s) => s.updateAlbum);

  const editing = modal.mode === 'edit' ? albums.find((a) => a.id === modal.albumId) : undefined;
  const initialTrack = modal.mode === 'create' ? modal.initialTrack : undefined;

  const [title, setTitle] = useState(() => editing?.title ?? '');
  const [artist, setArtist] = useState(() => editing?.artist ?? '');
  const [year, setYear] = useState(() => editing?.year ?? String(new Date().getFullYear()));
  const [description, setDescription] = useState(() => editing?.description ?? '');
  const [coverDataUrl, setCoverDataUrl] = useState<string | null>(() => editing?.coverDataUrl ?? null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    titleInputRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeEditor();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeEditor]);

  if (modal.mode === 'edit' && !editing) {
    return null;
  }

  const previewCover = coverDataUrl ?? initialTrack?.thumbnail ?? null;

  const handleCoverPick = async (file: File | undefined) => {
    if (!file) return;
    const resized = await resizeImageFileToDataUrl(file);
    setCoverDataUrl(resized);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim() || saving) return;
    setSaving(true);
    try {
      if (modal.mode === 'edit' && editing) {
        await updateAlbum(editing.id, {
          title: title.trim(),
          artist,
          year,
          description,
          coverDataUrl,
        });
        closeEditor();
      } else {
        const created = await createAlbum({
          title: title.trim(),
          artist,
          year,
          description,
          coverDataUrl,
          tracks: initialTrack ? [initialTrack] : [],
        });
        closeEditor();
        if (modal.mode === 'create' && modal.navigateOnCreate !== false) {
          void navigate(`/library/my-album/${encodeURIComponent(created.id)}`);
        }
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-(--z-modal) flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs animate-fade"
      onClick={closeEditor}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="w-[min(460px,95vw)] overflow-hidden rounded-[22px] border border-(--labelDivider) bg-(--systemStandardThickMaterialSover) text-primary shadow-[0_24px_64px_rgba(0,0,0,0.48)] animate-zoom"
        style={{ backdropFilter: 'saturate(200%) blur(28px)' }}
      >
        <div className="flex items-center justify-between border-b border-divider px-5 py-4">
          <h2 id={titleId} className="type-title-2-emphasized text-primary">
            {modal.mode === 'edit' ? 'Edit Album' : 'New Album'}
          </h2>
          <button
            type="button"
            onClick={closeEditor}
            aria-label="Close album dialog"
            className="grid size-8 place-items-center rounded-full text-secondary transition-colors hover:bg-quinary hover:text-primary"
          >
            <X size={17} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4 p-5">
          <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
            <div className="flex flex-none flex-col items-center gap-2">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                aria-label="Choose album cover image"
                className="group/cover relative grid size-[128px] place-items-center overflow-hidden rounded-[14px] border border-(--labelDivider) bg-quaternary text-secondary transition-colors hover:border-key"
              >
                {previewCover ? (
                  <img src={previewCover} alt="" className="size-full object-cover" />
                ) : (
                  <Disc3 size={42} strokeWidth={1.5} className="text-tertiary" aria-hidden="true" />
                )}
                <span className="absolute inset-0 grid place-items-center bg-black/45 opacity-0 transition-opacity group-hover/cover:opacity-100">
                  <span className="flex items-center gap-1.5 rounded-pill bg-black/70 px-2.5 py-1 type-caption-1-emphasized text-white">
                    <ImagePlus size={13} /> {previewCover ? 'Change' : 'Cover'}
                  </span>
                </span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => void handleCoverPick(e.currentTarget.files?.[0])}
              />
              {coverDataUrl && (
                <button
                  type="button"
                  onClick={() => setCoverDataUrl(null)}
                  className="inline-flex items-center gap-1 type-caption-1 text-secondary transition-colors hover:text-key"
                >
                  <Trash2 size={12} /> Remove cover
                </button>
              )}
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-3 w-full">
              <label className="flex flex-col gap-1">
                <span className="type-callout-emphasized text-secondary">Album title</span>
                <input
                  ref={titleInputRef}
                  type="text"
                  required
                  maxLength={120}
                  value={title}
                  onChange={(e) => setTitle(e.currentTarget.value)}
                  placeholder="e.g. Sunday Worship"
                  className={inputClass}
                />
              </label>

              <div className="grid grid-cols-[1fr_92px] gap-2.5">
                <label className="flex flex-col gap-1">
                  <span className="type-callout-emphasized text-secondary">Artist or mood</span>
                  <input
                    type="text"
                    maxLength={80}
                    value={artist}
                    onChange={(e) => setArtist(e.currentTarget.value)}
                    placeholder="e.g. Compilation"
                    className={inputClass}
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="type-callout-emphasized text-secondary">Year</span>
                  <input
                    type="text"
                    maxLength={12}
                    value={year}
                    onChange={(e) => setYear(e.currentTarget.value)}
                    placeholder="2026"
                    className={`${inputClass} tabular-nums`}
                  />
                </label>
              </div>
            </div>
          </div>

          <label className="flex flex-col gap-1">
            <span className="type-callout-emphasized text-secondary">Description (optional)</span>
            <textarea
              rows={2}
              maxLength={320}
              value={description}
              onChange={(e) => setDescription(e.currentTarget.value)}
              placeholder="Notes about this album..."
              className={`${inputClass} resize-none`}
            />
          </label>

          {initialTrack && (
            <p className="rounded-[10px] bg-quinary px-3 py-2 type-callout text-secondary">
              Starts with <span className="type-callout-emphasized text-primary">{initialTrack.title}</span>
              {artistLine(initialTrack) ? ` by ${artistLine(initialTrack)}` : ''}.
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={closeEditor}
              className="rounded-pill bg-quinary px-4 py-2 type-body-emphasized text-primary transition-colors hover:bg-quaternary"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!title.trim() || saving}
              className="rounded-pill bg-pill-bg px-5 py-2 type-body-emphasized text-pill transition-opacity enabled:hover:opacity-90 disabled:opacity-40"
            >
              {saving ? 'Saving...' : modal.mode === 'edit' ? 'Save Changes' : 'Create Album'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function AlbumEditorModalHost() {
  const modal = useCustomAlbums((s) => s.editorModal);
  if (!modal) return null;
  const key = modal.mode === 'edit' ? `edit-${modal.albumId}` : `create-${modal.initialTrack?.videoId ?? 'empty'}`;
  return <AlbumEditorDialog key={key} modal={modal} />;
}
