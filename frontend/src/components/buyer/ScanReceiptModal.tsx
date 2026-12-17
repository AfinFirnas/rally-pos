import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, ScanLine } from 'lucide-react';
import { CLAIM_PATH_PREFIX, NOT_A_CLAIM_QR_MESSAGE, parseClaimTokenFromScan } from '../../features/sales/walkUp';
import { ModalShell } from '../ModalShell';
import { QrCameraScanner } from '../QrCameraScanner';

interface ScanReceiptModalProps {
  isOpen: boolean;
  onClose: () => void;
}

/**
 * In-app "Scan Receipt QR" for visitors already inside the PWA. A valid Claim
 * Receipt QR (or pasted link / code) navigates to /claim/<token>, where the
 * Phase 10 claim flow runs as if the phone camera had opened the link.
 */
export const ScanReceiptModal: React.FC<ScanReceiptModalProps> = ({ isOpen, onClose }) => {
  if (!isOpen) return null;
  return <ScanReceiptBody onClose={onClose} />;
};

const ScanReceiptBody: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const navigate = useNavigate();
  const [manual, setManual] = useState('');
  const [message, setMessage] = useState<string | null>(null);

  const openClaim = (raw: string): boolean => {
    const token = parseClaimTokenFromScan(raw);
    if (!token) {
      setMessage(NOT_A_CLAIM_QR_MESSAGE);
      return false;
    }
    setMessage(null);
    onClose();
    navigate(`${CLAIM_PATH_PREFIX}${encodeURIComponent(token)}`);
    return true;
  };

  return (
    <ModalShell
      isOpen
      onClose={onClose}
      title="Scan Claim Receipt QR"
      subtitle="Point your camera at the Claim Receipt QR the booth shows after payment."
      icon={<ScanLine className="h-4 w-4" />}
    >
      <QrCameraScanner onDecode={openClaim} className="aspect-square max-h-[48vh] w-full" />

      <p
        role="status"
        aria-live="polite"
        className={`mt-3 min-h-[1rem] text-xs font-medium ${message ? 'text-danger' : 'text-ink-muted'}`}
      >
        {message ?? 'Claim QRs expire 3 minutes after the sale.'}
      </p>

      <form
        className="mt-3 border-t border-line pt-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!manual.trim()) {
            setMessage('Paste the claim link or code first.');
            return;
          }
          openClaim(manual);
        }}
      >
        <label htmlFor="scan-receipt-manual" className="mb-1.5 block text-xs font-semibold text-ink">
          Or paste claim link / code
        </label>
        <div className="flex gap-2">
          <input
            id="scan-receipt-manual"
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={manual}
            onChange={(e) => {
              setManual(e.target.value);
              if (message) setMessage(null);
            }}
            placeholder="https://…/claim/…"
            className="tm-input min-h-[44px] min-w-0 flex-1 px-3 text-sm"
          />
          <button
            type="submit"
            className="tm-btn-primary min-h-[44px] shrink-0 gap-1.5 px-4 text-xs"
          >
            Open
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </form>
    </ModalShell>
  );
};
