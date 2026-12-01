import React, { useEffect, useState } from 'react';

interface UserAvatarProps {
  /** Handle used for the letter-initial fallback and the alt text. */
  name: string;
  /** users.avatar_url; null / missing / broken shows the initial. */
  src?: string | null;
  /** Size, shape and border classes, e.g. "h-8 w-8 rounded-full border border-line". */
  className?: string;
  /** Classes for the fallback initial (font size). */
  initialClassName?: string;
  /** Decorative avatars next to a visible name should pass alt="" (the default). */
  alt?: string;
}

/**
 * 1:1 profile photo with the letter initial as fallback (also when the image
 * fails to load). Neutral raised surface so it sits in the 20% chrome layer.
 */
export const UserAvatar: React.FC<UserAvatarProps> = ({
  name,
  src,
  className = 'h-8 w-8 rounded-full border border-line',
  initialClassName = 'text-xs',
  alt = '',
}) => {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);

  const initial = (name.trim().slice(0, 1) || '?').toUpperCase();
  const showImage = Boolean(src) && !failed;

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden bg-raised font-semibold text-ink ${className}`}
    >
      {showImage ? (
        <img
          src={src ?? undefined}
          alt={alt}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <span aria-hidden={alt === '' ? true : undefined} className={initialClassName}>
          {initial}
        </span>
      )}
    </span>
  );
};
