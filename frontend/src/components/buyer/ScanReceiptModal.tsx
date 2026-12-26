import React, { useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, ScanLine } from 'lucide-react';
import {
  CLAIM_PATH_PREFIX,
  NOT_A_CLAIM_QR_MESSAGE,
  parseClaimTokenFromScan,
} from '../../features/sales/walkUp';
import { ModalShell } from '../ModalShell';
import { QrCameraScanner } from '../QrCameraScanner';

interface ScanReceiptModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const DEFAULT_HINT_MESSAGE = 'Claim QRs expire 15 minutes after the sale.';
const EMPTY_INPUT_MESSAGE = 'Paste the claim link or code first.';
const CAMERA_FALLBACK_TEXT = 'Paste the claim link below instead.';

/**
 * In-app "Scan Receipt QR" modal for visitors inside the PWA.
 * Decoding a valid Claim Receipt QR (or pasting its link/code) navigates to /claim/<token>.
 */
export const ScanReceiptModal: React.FC<ScanReceiptModalProps> = ({ isOpen, onClose }) => {
  if (!isOpen) return null;
  return <ScanReceiptBody onClose={onClose} />;
};

const ScanReceiptBody: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const navigate = useNavigate();
  const [manualInput, setManualInput] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const openClaim = useCallback(
    (raw: string): boolean => {
      const token = parseClaimTokenFromScan(raw);
      if (!token) {
        setErrorMessage(NOT_A_CLAIM_QR_MESSAGE);
        return false;
      }
      setErrorMessage(null);
      onClose();
      navigate(`${CLAIM_PATH_PREFIX}${encodeURIComponent(token)}`);
      return true;
    },
    [navigate, onClose]
  );

  const handleManualSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!manualInput.trim()) {
      setErrorMessage(EMPTY_INPUT_MESSAGE);
      return;
    }
    openClaim(manualInput);
  };

  const handleManualChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setManualInput(e.target.value);
    if (errorMessage) setErrorMessage(null);
  };

  return (
    <ModalShell
      isOpen
      onClose={onClose}
      title="Scan Claim Receipt QR"
      subtitle="Point your camera at the Claim Receipt QR the booth shows after payment."
      icon={<ScanLine className="h-4 w-4" />}
    >
      <QrCameraScanner
        onDecode={openClaim}
        className="aspect-square max-h-[48vh] w-full"
        fallbackActionText={CAMERA_FALLBACK_TEXT}
      />

      <p
        role="status"
        aria-live="polite"
        className={`mt-3 min-h-[1rem] text-xs font-medium ${errorMessage ? 'text-danger' : 'text-ink-muted'}`}
      >
        {errorMessage ?? DEFAULT_HINT_MESSAGE}
      </p>

      <form className="mt-3 border-t border-line pt-3" noValidate onSubmit={handleManualSubmit}>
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
            value={manualInput}
            onChange={handleManualChange}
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