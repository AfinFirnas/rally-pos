import React, { useRef, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { digitalApi } from '../digitalApi';

const RETRY_AFTER_MS = 60_000;

interface PreviewImageProps {
  photoId: string | null;
  src: string | null;
  alt: string;
  className?: string;
  style?: React.CSSProperties;
  eager?: boolean;
  onLoad?: () => void;
}

/**
 * A photo preview. Links expire after 5 minutes, so an image that loads late
 * (scrolled to, or shown again) fetches itself a fresh one.
 */
export const PreviewImage: React.FC<PreviewImageProps> = ({ photoId, src, alt, className = '', style, eager, onLoad }) => {
  const [fresh, setFresh] = useState<{ insteadOf: string | null; url: string } | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const lastRetry = useRef(0);
  const url = fresh && fresh.insteadOf === src ? fresh.url : src;

  const handleError = () => {
    if (!photoId || Date.now() - lastRetry.current < RETRY_AFTER_MS) {
      setFailedUrl(url);
      return;
    }
    lastRetry.current = Date.now();
    digitalApi.getPhotoPreviewLink(photoId).then(
      (link) => setFresh({ insteadOf: src, url: link.url }),
      () => setFailedUrl(url)
    );
  };

  if (!url || failedUrl === url) {
    return (
      <span role="img" aria-label={alt} className={`flex items-center justify-center bg-raised text-ink-dim ${className}`} style={style}>
        <ImageOff className="h-5 w-5" aria-hidden="true" />
      </span>
    );
  }
  return (
    <img
      src={url}
      alt={alt}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      draggable={false}
      onError={handleError}
      onLoad={onLoad}
      className={className}
      style={style}
    />
  );
};
