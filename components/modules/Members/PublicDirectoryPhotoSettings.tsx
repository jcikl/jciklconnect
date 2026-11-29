import { useEffect, useId, useRef, useState } from 'react';
import { Button, Card, useToast } from '../../ui/Common';
import { useAuth } from '../../../hooks/useAuth';
import { approvedPhotoBytes, isCurrentPhotoDraft, isPhotoSourceType, MAX_PHOTO_SOURCE_BYTES, readOwnProfilePhoto } from '../../../utils/publicDirectoryPhotoSource.mjs';

const endpoint = '/.netlify/functions/public-directory-photo';
type PhotoStatus = { eligible: boolean; published: boolean; stored: boolean };
type PhotoDraft = { jpeg: Blob; ownerId: string; profileSource?: string };

async function preparePhoto(file: Blob): Promise<Blob> {
  if (!isPhotoSourceType(file.type) || file.size > MAX_PHOTO_SOURCE_BYTES) {
    throw new Error('Choose a JPG, PNG or WebP file under 12 MB.');
  }
  const src = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('This photo could not be opened.');
    const scale = Math.min(1, 384 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('This browser could not prepare the photo.');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.82, 0.66, 0.50]) {
      const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (jpeg?.type === 'image/jpeg' && jpeg.size <= 120 * 1024) return jpeg;
    }
    throw new Error('This photo could not be resized. Try another one.');
  } finally {
    URL.revokeObjectURL(src);
  }
}

export function PublicDirectoryPhotoSettings({ ownerId }: { ownerId: string }) {
  const { user, member, isDevMode } = useAuth();
  const { showToast } = useToast();
  const [status, setStatus] = useState<PhotoStatus | null>(null);
  const [lookupFailed, setLookupFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<PhotoDraft | null>(null);
  const [preview, setPreview] = useState<{ draft: PhotoDraft; src: string } | null>(null);
  const [consentedDraft, setConsentedDraft] = useState<PhotoDraft | null>(null);
  const [previewReady, setPreviewReady] = useState<PhotoDraft | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [selectionError, setSelectionError] = useState('');
  const activeSelection = useRef<AbortController | null>(null);
  const [inputVersion, setInputVersion] = useState(0);
  const fileId = useId();
  const ownsProfile = !isDevMode && user?.uid === ownerId && member?.id === ownerId;
  const profileSource = ownsProfile ? member?.general?.avatarUrl || '' : '';
  const currentDraft = ownsProfile && isCurrentPhotoDraft(draft, ownerId, profileSource) ? draft : null;
  const currentPreview = preview?.draft === currentDraft ? preview : null;
  const approvedJpeg = approvedPhotoBytes(currentPreview, previewReady, consentedDraft);

  useEffect(() => {
    setDraft(null);
    setConsentedDraft(null);
    setPreviewReady(null);
    setPreparing(false);
    setSelectionError('');
    setInputVersion(version => version + 1);
    return () => {
      activeSelection.current?.abort();
      activeSelection.current = null;
    };
  }, [ownerId, ownsProfile, profileSource]);

  useEffect(() => {
    if (!currentDraft) { setPreview(null); return; }
    const src = URL.createObjectURL(currentDraft.jpeg);
    setPreview({ draft: currentDraft, src });
    return () => URL.revokeObjectURL(src);
  }, [currentDraft]);

  useEffect(() => {
    if (!ownsProfile || !user) return;
    const controller = new AbortController();
    setStatus(null);
    setLookupFailed(false);
    void user.getIdToken()
      .then(token => fetch(endpoint + '?mode=status', {
        headers: { Authorization: `Bearer ${token}` }, signal: controller.signal, cache: 'no-store',
      }))
      .then(async response => {
        if (!response.ok || !response.headers.get('Content-Type')?.includes('application/json')) throw new Error('Unavailable');
        const value: PhotoStatus = await response.json();
        if (!controller.signal.aborted) setStatus(value);
      })
      .catch(() => { if (!controller.signal.aborted) setLookupFailed(true); });
    return () => controller.abort();
  }, [ownsProfile, user, member?.privacy?.shareCardInternationally]);

  if (!ownsProfile || !user) return null;

  const selectPhoto = async (load: (signal: AbortSignal) => Promise<Blob>, source?: string) => {
    if (busy || !status?.eligible) return;
    activeSelection.current?.abort();
    const controller = new AbortController();
    activeSelection.current = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    setDraft(null);
    setConsentedDraft(null);
    setPreviewReady(null);
    setSelectionError('');
    setPreparing(true);
    try {
      const input = await load(controller.signal);
      if (activeSelection.current !== controller) return;
      if (controller.signal.aborted) throw new Error('Photo preparation timed out.');
      const jpeg = await preparePhoto(input);
      if (activeSelection.current !== controller) return;
      if (controller.signal.aborted) throw new Error('Photo preparation timed out.');
      setDraft({ jpeg, ownerId, profileSource: source });
    } catch {
      // Avoid echoing a private source URL or a fetch error that may include one.
      if (activeSelection.current === controller) {
        setSelectionError(source !== undefined
          ? 'Could not load your profile photo. Choose the same photo as a file instead.'
          : 'Could not prepare that photo. Choose a JPG, PNG or WebP under 12 MB.');
      }
    } finally {
      clearTimeout(timeout);
      if (activeSelection.current === controller) {
        activeSelection.current = null;
        setPreparing(false);
      }
    }
  };

  const update = async (remove: boolean) => {
    if (busy || preparing || (!remove && (!status?.eligible || !approvedJpeg))) return;
    setBusy(true);
    try {
      // Publish the same converted bytes that the member approved in the preview.
      const body = remove ? undefined : approvedJpeg || undefined;
      const token = await user.getIdToken();
      const response = await fetch(endpoint, {
        method: remove ? 'DELETE' : 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(remove ? {} : { 'Content-Type': 'image/jpeg', 'X-Public-Photo-Consent': 'yes' }),
        },
        body,
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.published !== !remove || result?.stored !== !remove) {
        throw new Error(result?.error || 'Public directory photos are unavailable. Try again.');
      }
      setStatus(previous => ({ eligible: previous?.eligible ?? false, published: !remove, stored: !remove }));
      setDraft(null);
      setConsentedDraft(null);
      setPreviewReady(null);
      setInputVersion(version => version + 1);
      showToast(remove ? 'Public photo removed' : 'Photo published to the guest directory', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Public photo could not be updated.', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="p-4 space-y-3">
      <h3 className="font-semibold text-slate-800">Public Business Connect Photo</h3>
      <p className="text-sm text-slate-600">
        Choose your current profile photo or a file. Publishing creates a separate public copy; later profile photo changes
        will not update it. Anyone can view or save the public copy. Remove public photo stops new views in this directory,
        but cannot recall saved copies. Hiding your business card alone may only pause visibility.
      </p>
      {lookupFailed ? <p role="status" className="text-sm text-slate-600">Public photo settings are temporarily unavailable.</p>
        : !status ? <p role="status" className="text-sm text-slate-600">Checking photo status…</p>
        : <p role="status" className="text-sm text-slate-600">
          {status.published ? 'Published.' : 'No photo is published.'}
          {!status.eligible && ' You need an eligible public Business Connect listing to publish a photo.'}
        </p>}
      {status?.eligible && <>
        {profileSource && <Button size="sm" disabled={busy} onClick={() => {
          setInputVersion(version => version + 1);
          void selectPhoto(signal => readOwnProfilePhoto(profileSource, signal), profileSource);
        }}>Use my profile photo</Button>}
        <label className="block text-sm font-medium" htmlFor={fileId}>Or choose a photo file (JPG, PNG or WebP)</label>
        <input className="block text-sm max-w-full" key={inputVersion} id={fileId} type="file" accept="image/jpeg,image/png,image/webp"
          disabled={busy} onChange={event => {
            const selected = event.target.files?.[0];
            if (selected) void selectPhoto(async () => selected);
          }} />
        {preparing && <p role="status" className="text-sm text-slate-600">Preparing photo preview…</p>}
        {selectionError && <p role="status" className="text-sm text-slate-600">{selectionError}</p>}
        {currentPreview && <>
          <img src={currentPreview.src} onLoad={() => setPreviewReady(currentPreview.draft)} alt="Preview of your selected public photo" className="h-24 w-24 rounded-lg object-contain" />
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={consentedDraft === currentPreview.draft} disabled={busy || preparing || previewReady !== currentPreview.draft}
              onChange={event => setConsentedDraft(event.target.checked ? currentPreview.draft : null)} />
            <span>I have permission to share this previewed photo and want it visible to anyone in the public directory.</span>
          </label>
        </>}
      </>}
      <div className="flex flex-wrap gap-2">
        {status?.eligible && <Button size="sm" disabled={busy || preparing || !approvedJpeg} onClick={() => void update(false)}>{status.published ? 'Replace public photo' : 'Publish photo'}</Button>}
        {status?.stored && <Button size="sm" disabled={busy || preparing} onClick={() => void update(true)}>Remove public photo</Button>}
      </div>
    </Card>
  );
}
