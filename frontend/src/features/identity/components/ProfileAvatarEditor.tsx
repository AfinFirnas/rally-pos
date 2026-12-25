import React, { useCallback, useState } from 'react';
import { Camera, Loader2, Trash2, Upload } from 'lucide-react';
import { useAppActions, useSession } from '../../../context/AppContext';
import { UserAvatar } from '../../../components/UserAvatar';
import { useSquareImageFile } from '../../../components/SquareImagePicker';

/** Upload / remove the signed-in user's 1:1 profile photo (PATCH /api/auth/me). */
function useProfileAvatar() {
  const { currentUser } = useSession();
  const { updateProfile } = useAppActions();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const save = useCallback(
    async (next: string | null) => {
      setSaveError(null);
      setSaving(true);
      try {
        await updateProfile({ avatar_url: next });
      } catch (err) {
        setSaveError(
          err instanceof Error && err.message ? err.message : 'Could not update your photo.'
        );
      } finally {
        setSaving(false);
      }
    },
    [updateProfile]
  );

  const file = useSquareImageFile(save);
  const busy = saving || file.processing;
  return {
    currentUser,
    avatarUrl: currentUser?.avatar_url ?? null,
    input: file.input,
    pick: () => {
      setSaveError(null);
      file.setError(null);
      file.pick();
    },
    remove: () => {
      file.setError(null);
      void save(null);
    },
    busy,
    error: file.error ?? saveError,
  };
}

const secondaryBtn =
  'inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-line bg-raised px-2.5 py-1 text-xs font-semibold text-ink-muted transition hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-60';
const removeBtn =
  'inline-flex min-h-[32px] items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-ink-dim transition hover:bg-danger/10 hover:text-danger disabled:cursor-not-allowed disabled:opacity-60';

/**
 * Large avatar for the /profile identity header: clicking (or hovering) the
 * photo reveals a camera overlay that opens the picker; Remove sits below.
 */
export const ProfileAvatarHero: React.FC = () => {
  const { currentUser, avatarUrl, input, pick, remove, busy, error } = useProfileAvatar();
  if (!currentUser) return null;

  return (
    <div className="flex flex-col items-center gap-1.5">
      {input}
      <button
        type="button"
        onClick={pick}
        disabled={busy}
        title={avatarUrl ? 'Change profile photo' : 'Add a profile photo'}
        aria-label={avatarUrl ? 'Change profile photo' : 'Add a profile photo'}
        className="group relative rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/60 disabled:cursor-wait"
      >
        <UserAvatar
          name={currentUser.username}
          src={avatarUrl}
          className="h-16 w-16 rounded-2xl border border-line-strong"
          initialClassName="text-2xl"
        />
        <span
          className={`absolute inset-0 items-center justify-center rounded-2xl bg-scrim/60 ${
            busy ? 'flex' : 'hidden group-hover:flex group-focus-visible:flex'
          }`}
        >
          {busy ? (
            <Loader2 className="h-5 w-5 animate-spin text-on-brand" />
          ) : (
            <Camera className="h-5 w-5 text-on-brand" />
          )}
        </span>
      </button>
      {avatarUrl ? (
        <button type="button" onClick={remove} disabled={busy} className={`${removeBtn} min-h-[24px] px-1.5 py-0.5 text-[11px]`}>
          Remove
        </button>
      ) : (
        <button type="button" onClick={pick} disabled={busy} className={`${removeBtn} min-h-[24px] px-1.5 py-0.5 text-[11px] hover:bg-raised hover:text-ink`}>
          Add photo
        </button>
      )}
      {error && (
        <p role="alert" className="max-w-[14rem] text-center text-[11px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
};

/** Settings modal row: avatar preview with Upload / Remove buttons. */
export const ProfileAvatarSetting: React.FC = () => {
  const { currentUser, avatarUrl, input, pick, remove, busy, error } = useProfileAvatar();
  if (!currentUser) return null;

  return (
    <div className="py-3.5">
      {input}
      <p className="text-sm font-semibold text-ink">Profile Photo</p>
      <p className="mt-0.5 text-xs text-ink-dim">
        Shown in the navbar, on your profile, meetup cards and leaderboards (hidden while you are
        anonymous). Auto-cropped to a 256&times;256 square.
      </p>
      <div className="mt-2.5 flex items-center gap-3">
        <UserAvatar
          name={currentUser.username}
          src={avatarUrl}
          className="h-12 w-12 rounded-full border border-line-strong"
          initialClassName="text-base"
        />
        <button type="button" onClick={pick} disabled={busy} className={secondaryBtn}>
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
          {avatarUrl ? 'Replace Photo' : 'Upload Photo'}
        </button>
        {avatarUrl && (
          <button type="button" onClick={remove} disabled={busy} className={removeBtn}>
            <Trash2 className="h-3.5 w-3.5" />
            Remove
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
};
