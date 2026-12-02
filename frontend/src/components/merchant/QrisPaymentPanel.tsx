import React, { useMemo, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Zap } from 'lucide-react';
import { formatIdr } from '../../lib/ledgerEngine';
import { buildDynamicQris, parseQris } from '../../lib/qris';

interface QrisPaymentPanelProps {
  /** Brand's static EMVCo QRIS string (tenants.qris_payload), if set. */
  staticPayload: string | null | undefined;
  /** Device-local uploaded QRIS image, if any. */
  imageUrl: string | null;
  amountIdr: number;
  brandName: string;
}

/**
 * QRIS shown in "Awaiting QRIS Payment".
 *
 * With a valid stored payload: a DYNAMIC code (Tag 01 = 12, Tag 54 = cart
 * total) so the buyer only scans and enters their PIN, plus a 1-tap static
 * fallback for banks that reject client-built dynamic codes. Without one: the
 * uploaded image exactly as before. QR codes always sit on a white quiet zone
 * so they scan on the dark skies too.
 */
export const QrisPaymentPanel: React.FC<QrisPaymentPanelProps> = ({
  staticPayload,
  imageUrl,
  amountIdr,
  brandName,
}) => {
  const [useStatic, setUseStatic] = useState(false);

  const dynamic = useMemo(() => {
    if (!staticPayload) return null;
    const parsed = parseQris(staticPayload);
    if (!parsed.ok) return null;
    try {
      return { payload: buildDynamicQris(staticPayload, amountIdr), merchantName: parsed.merchantName };
    } catch {
      return null;
    }
  }, [staticPayload, amountIdr]);

  if (!dynamic) {
    return imageUrl ? (
      <img
        src={imageUrl}
        alt={`${brandName} QRIS code`}
        className="mx-auto mt-3 max-h-56 rounded-xl bg-white p-2"
      />
    ) : (
      <p className="mt-2 rounded-lg border border-warning-500/30 bg-warning-500/10 px-2.5 py-1.5 text-center text-xs font-medium text-warning-200">
        Show your QRIS standee. Add a QRIS image in Booth Setup to display it here.
      </p>
    );
  }

  const showStaticImage = useStatic && Boolean(imageUrl);
  const qrValue = useStatic ? (staticPayload as string) : dynamic.payload;

  return (
    <div className="mt-3 flex flex-col items-center gap-2">
      {showStaticImage ? (
        <img
          src={imageUrl as string}
          alt={`${brandName} static QRIS code`}
          className="max-h-56 rounded-xl bg-white p-2"
        />
      ) : (
        // White quiet zone: QR scanners need dark modules on a light field.
        <div className="rounded-xl bg-white p-3 shadow-sm" data-testid="qris-qr">
          <QRCodeSVG
            value={qrValue}
            size={208}
            level="M"
            bgColor="#FFFFFF"
            fgColor="#000000"
            marginSize={2}
            title={
              useStatic
                ? `${dynamic.merchantName} static QRIS`
                : `${dynamic.merchantName} QRIS for ${formatIdr(amountIdr)}`
            }
          />
        </div>
      )}

      {useStatic ? (
        <p className="text-center text-xs text-ink-muted">
          Static QR · buyer types <strong className="tabular-nums text-ink">{formatIdr(amountIdr)}</strong>{' '}
          before paying
        </p>
      ) : (
        <p className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-1 text-center text-[11px] font-semibold text-accent-strong">
          <Zap className="h-3 w-3" aria-hidden="true" />
          <span className="tabular-nums">{formatIdr(amountIdr)}</span> pre-filled · Buyer just scans &amp; enters PIN
        </p>
      )}
      <p className="text-[11px] text-ink-dim">{dynamic.merchantName}</p>

      <button
        type="button"
        aria-pressed={useStatic}
        onClick={() => setUseStatic((v) => !v)}
        className="tm-btn-ghost min-h-[32px] px-3 py-1 text-[11px]"
      >
        {useStatic ? 'Use Dynamic QR (amount pre-filled)' : 'Use Static QR Fallback'}
      </button>
    </div>
  );
};
