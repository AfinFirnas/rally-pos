import React from 'react';
import { KyuuconButton } from './KyuuconSignIn';

const GoogleButton: React.FC<{ onClick: () => void }> = ({ onClick }) => (
  <button type="button" onClick={onClick} className="tm-btn-ghost min-h-[44px] w-full gap-2 px-4 py-2.5 text-xs">
    <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M12 5c1.6 0 3 .6 4.1 1.6l3.1-3.1C17.3 1.7 14.8 1 12 1 7.4 1 3.5 3.6 1.6 7.4l3.7 2.8C6.2 7.2 8.9 5 12 5z"
      />
      <path
        fill="#4285F4"
        d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.8-2.4 3.6l3.7 2.9c2.2-2 3.7-5 3.7-8.7z"
      />
      <path
        fill="#FBBC05"
        d="M5.3 14.8c-.2-.8-.4-1.6-.4-2.5s.2-1.7.4-2.5L1.6 7C.6 8.9 0 10.9 0 13s.6 4.1 1.6 6l3.7-2.9z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.2 0 6-1.1 8-3l-3.7-2.9c-1.1.7-2.5 1.2-4.3 1.2-3.1 0-5.8-2.1-6.7-5l-3.7 2.9C3.5 21.4 7.4 24 12 24z"
      />
    </svg>
    <span>Continue with Google</span>
  </button>
);

/** Under the email form: nothing at all, not even "Or", when no other way is on. */
export const AlternativeSignIns: React.FC<{
  google: boolean;
  kyuucon: boolean;
  kyuuconBusy: boolean;
  onGoogle: () => void;
  onKyuucon: () => void;
}> = ({ google, kyuucon, kyuuconBusy, onGoogle, onKyuucon }) => {
  if (!google && !kyuucon) return null;
  return (
    <>
      <div className="my-4 flex items-center gap-3">
        <div className="h-px flex-1 bg-line" />
        <span className="text-[11px] font-medium text-ink-dim">Or</span>
        <div className="h-px flex-1 bg-line" />
      </div>
      <div className="space-y-2.5">
        {google && <GoogleButton onClick={onGoogle} />}
        {kyuucon && <KyuuconButton onClick={onKyuucon} busy={kyuuconBusy} />}
      </div>
    </>
  );
};
