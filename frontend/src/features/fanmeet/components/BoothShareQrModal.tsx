import React, { useRef } from 'react';
import { Link } from 'react-router-dom';
import { Check, Copy, Download, ExternalLink, QrCode } from 'lucide-react';
import { ModalShell } from '../../../components/ModalShell';
import { downloadText } from '../../../lib/csv';
import { useCopyFeedback } from '../../../lib/useCopyFeedback';
import { fanmeetPath, fanmeetUrl } from '../fanmeetContracts';
import { QrImage } from '../../../components/QrImage';

export interface BoothShareQrModalProps {
  eventId: string;
  boothId: string;
  boothNumber: string;
  brandName: string;
  /** The page works, but only says that the ranking is private. */
  isPrivate: boolean;
  onClose: () => void;
}

/** e.g. "fanmeet-qr-a-01.svg" */
export function tableQrFilename(boothNumber: string): string {
  return `fanmeet-qr-${boothNumber.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'booth'}.svg`;
}

/** Link and printable vector QR of the booth's fanmeet page. */
export const BoothShareQrModal: React.FC<BoothShareQrModalProps> = ({
  eventId,
  boothId,
  boothNumber,
  brandName,
  isPrivate,
  onClose,
}) => {
  const qrRef = useRef<SVGSVGElement>(null);
  const { copiedKey, copy } = useCopyFeedback();
  const url = fanmeetUrl(eventId, boothId);

  const downloadQr = () => {
    if (!qrRef.current) return;
    downloadText(
      tableQrFilename(boothNumber),
      new XMLSerializer().serializeToString(qrRef.current),
      'image/svg+xml;charset=utf-8'
    );
  };

  return (
    <ModalShell
      isOpen
      onClose={onClose}
      title="Share / Table QR"
      subtitle={`Fans scan this at your table to open ${brandName}’s fanmeet page.`}
      icon={<QrCode className="h-4 w-4" />}
      footer={
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={downloadQr} className="tm-btn-primary min-h-[44px] flex-1 gap-2 whitespace-nowrap px-4 text-sm">
            <Download className="h-4 w-4" aria-hidden="true" />
            Download SVG
          </button>
          <Link to={fanmeetPath(eventId, boothId)} className="tm-btn-ghost min-h-[44px] flex-1 gap-2 whitespace-nowrap px-4 text-sm">
            <ExternalLink className="h-4 w-4" aria-hidden="true" />
            Open page
          </Link>
        </div>
      }
    >
      {isPrivate && (
        <p role="note" className="mb-4 rounded-xl border border-gold/50 bg-gold/15 px-3 py-2 text-xs text-ink">
          Your ranking is private, so visitors will only see that it is. Choose Public Top 3, 10 or 20 to show it.
        </p>
      )}

      {/* Always black on white, with a full quiet zone, so any phone can read it. */}
      <div className="mx-auto w-full max-w-[260px] rounded-2xl bg-white p-2">
        <QrImage
          ref={qrRef}
          value={url}
          size={1024}
          level="M"
          marginSize={4}
          bgColor="#ffffff"
          fgColor="#000000"
          title={`Fanmeet page of booth ${boothNumber}`}
          className="h-auto w-full"
        />
      </div>
      <p className="mt-2 text-center text-xs text-ink-muted">
        Booth {boothNumber} &middot; {brandName}
      </p>

      <div className="mt-4 flex gap-2">
        <input
          type="text"
          readOnly
          value={url}
          aria-label="Fanmeet page link"
          onFocus={(e) => e.currentTarget.select()}
          className="tm-input min-h-[44px] min-w-0 flex-1 px-3 text-xs"
        />
        <button type="button" onClick={() => void copy(url)} className="tm-btn-ghost min-h-[44px] shrink-0 gap-1.5 px-3.5 text-xs">
          {copiedKey ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
          <span aria-live="polite">{copiedKey ? 'Copied' : 'Copy link'}</span>
        </button>
      </div>
    </ModalShell>
  );
};
