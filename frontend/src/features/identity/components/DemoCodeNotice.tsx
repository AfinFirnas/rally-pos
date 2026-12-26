import React from 'react';

/** Demo Mode has no inbox, so the code is on the screen. */
export const DemoCodeNotice: React.FC<{ code: string }> = ({ code }) => (
  <p
    data-testid="demo-otp-notice"
    className="mt-3 rounded-xl border border-dashed border-line-strong bg-raised px-3.5 py-2 text-xs text-ink-muted"
  >
    Demo Mode sends no email. Your code is{' '}
    <strong className="font-mono text-sm tracking-widest text-ink">{code}</strong>
  </p>
);
