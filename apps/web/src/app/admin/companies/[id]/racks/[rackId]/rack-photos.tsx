'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  confirmUploadSchema,
  problemMessage,
  rackPhotoMimeError,
  type RackDetail,
} from '@weavestream/shared';
import { inferMime } from '@weavestream/shared/browser';
import { Btn, ErrorBanner, Field, Icon, Input, Sheet, useToast } from '@/components/ui';
import { PhotoEmptyState, PhotoGrid } from '@/components/photos/photo-gallery';
import { PhotoTile } from '@/components/photos/photo-tile';
import { apiFetch } from '@/lib/api';
import { buildPhotosHref } from '@/lib/photo-query';
import type { UploadSummary } from '@/lib/server-api/uploads';
import { describeUploadError, preflightFile, uploadFile } from '@/lib/upload-client';
import { PhotoDeleteChip } from '../../photos/photo-delete-chip';
import styles from './rack.module.css';

type Props = { rack: RackDetail; canWrite: boolean };
type PhotoPage = { items: UploadSummary[]; nextCursor: string | null };
type Draft = { file: File; caption: string; error?: string };

export function RackPhotos({ rack, canWrite }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Btn kind="outline" icon={Icon.image} onClick={() => setOpen(true)}>
        Photos{rack.photoCount !== undefined && ` (${rack.photoCount})`}
      </Btn>
      {open && (
        <PhotoSheet
          rack={rack}
          canWrite={canWrite && !rack.archivedAt}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

function PhotoSheet({ rack, canWrite, close }: Props & { close: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [progress, setProgress] = useState('');
  const [version, setVersion] = useState(0);
  const busy = !!progress;
  const reload = () => setVersion((v) => v + 1);

  async function upload() {
    if (!canWrite || busy || !drafts.length) return;
    const failed: Draft[] = [];
    try {
      for (const [index, draft] of drafts.entries()) {
        const { file, caption } = draft;
        const error = rackPhotoMimeError(inferMime(file)) ?? preflightFile(file);
        if (error) {
          failed.push({ ...draft, error });
          continue;
        }
        const checked = confirmUploadSchema.shape.rackCaption.safeParse(
          caption.trim() || undefined,
        );
        if (!checked.success) {
          failed.push({ ...draft, error: checked.error.issues[0]?.message ?? 'Check the caption.' });
          continue;
        }
        const label = `Uploading ${index + 1} of ${drafts.length}`;
        setProgress(label);
        try {
          await uploadFile({
            companyId: rack.companyId,
            file,
            attachTo: { type: 'rack', id: rack.id },
            rackCaption: checked.data,
            onProgress: ({ percent }) => setProgress(`${label} · ${percent}%`),
          });
        } catch (err) {
          failed.push({ ...draft, error: describeUploadError(err, file.name) });
        }
      }
      setDrafts(failed);
      const count = drafts.length - failed.length;
      if (count) {
        toast.push(count === 1 ? 'Photo added.' : `${count} photos added.`, 'default');
        reload();
        router.refresh();
      }
    } finally {
      setProgress('');
    }
  }

  return (
    <Sheet
      open
      side="right"
      width="min(100vw, 478px)"
      ariaLabel="Rack photos"
      onClose={() => {
        if (!busy) close();
      }}
    >
      <header className={styles.sheetHeader}>
        <h2>Rack photos</h2>
        <Btn kind="outline" disabled={busy} onClick={close}>
          Close
        </Btn>
      </header>
      <div className={styles.sheetBody}>
        <div className={styles.between}>
          <strong className={styles.clip} title={rack.name}>
            {rack.name}
          </strong>
          {canWrite && (
            <>
              <input
                ref={input}
                hidden
                type="file"
                multiple
                accept="image/*"
                aria-label="Choose photos"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  setDrafts((old) => [...old, ...files.map((file) => ({ file, caption: '' }))]);
                  event.target.value = '';
                }}
              />
              <Btn
                kind="outline"
                icon={Icon.plus}
                disabled={busy}
                onClick={() => input.current?.click()}
              >
                Add photos
              </Btn>
            </>
          )}
        </div>
        {canWrite &&
          drafts.map(({ file, caption, error }, i) => (
            <div className={styles.stackSmall} key={i}>
              <div className={styles.between}>
                <span className={styles.clip} title={file.name}>
                  {file.name}
                </span>
                <Btn
                  kind="ghost"
                  disabled={busy}
                  onClick={() => setDrafts(drafts.filter((_, index) => index !== i))}
                >
                  Remove
                </Btn>
              </div>
              <Field label="Caption (optional)" htmlFor={`photo-caption-${i}`}>
                <Input
                  id={`photo-caption-${i}`}
                  value={caption}
                  disabled={busy}
                  placeholder="Front, rear or shelf detail"
                  onChange={(e) =>
                    setDrafts(
                      drafts.map((row, index) =>
                        index === i ? { file, caption: e.target.value } : row,
                      ),
                    )
                  }
                />
              </Field>
              {error && <ErrorBanner title={error} />}
            </div>
          ))}
        {canWrite && drafts.length > 0 && (
          <Btn kind="primary" disabled={busy} onClick={upload}>
            {progress || (drafts.length === 1 ? 'Upload photo' : `Upload ${drafts.length} photos`)}
          </Btn>
        )}
        <RackGallery key={version} rack={rack} canWrite={canWrite && !busy} onDeleted={reload} />
      </div>
    </Sheet>
  );
}

function RackGallery({ rack, canWrite, onDeleted }: Props & { onDeleted: () => void }) {
  const [items, setItems] = useState<UploadSummary[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [request, setRequest] = useState<{ cursor?: string }>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const path = buildPhotosHref(`/companies/${rack.companyId}/photos`, {
      attachedToType: 'rack',
      attachedToId: rack.id,
      cursor: request.cursor,
    });
    async function load() {
      try {
        const { ok, data, problem } = await apiFetch<PhotoPage>(path, { signal });
        if (signal.aborted) return;
        if (!ok || !data) {
          setError(problemMessage(problem) ?? 'Could not load rack photos.');
          return;
        }
        setItems((old) => (request.cursor ? [...old, ...data.items] : data.items));
        setNext(data.nextCursor);
      } catch {
        if (!signal.aborted) setError('Unable to reach the server.');
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [rack.companyId, rack.id, request]);

  return (
    <>
      {items.length > 0 && (
        <PhotoGrid>
          {items.map((photo) => (
            <PhotoTile
              key={photo.id}
              photo={photo}
              actions={
                canWrite && <PhotoDeleteChip photo={photo} state="rack" onDeleted={onDeleted} />
              }
            />
          ))}
        </PhotoGrid>
      )}
      {loading && <p role="status">Loading photos…</p>}
      {error && <ErrorBanner title={error} />}
      {!loading && !error && !items.length && (
        <PhotoEmptyState message="No photos on this rack yet." />
      )}
      {!loading && (error || next) && (
        <Btn
          kind="outline"
          onClick={() => {
            setError('');
            setLoading(true);
            setRequest({ cursor: next ?? undefined });
          }}
        >
          {error ? 'Try again' : 'Load more'}
        </Btn>
      )}
    </>
  );
}
