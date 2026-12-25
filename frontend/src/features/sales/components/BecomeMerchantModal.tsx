import React, { useId, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AtSign, CheckCircle2, QrCode, Store, Upload, X, Zap } from 'lucide-react';
import { useAppActions, useSession } from '../../../context/AppContext';
import { normalizeQrisInput, parseQris } from '../qris';
import { MAX_QRIS_IMAGE_BYTES, saveQrisImage } from '../../../lib/qrisImage';
import { loadQrScanner, type Html5Qrcode } from '../../../lib/qrScanner';
import { soundFeedback } from '../../../lib/soundFeedback';
import { ModalShell } from '../../../components/ModalShell';

interface BecomeMerchantModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const inputClass =
  'min-h-[44px] w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2.5 text-sm text-ink placeholder-ink-dim focus:border-brand focus:outline-none';

/**
 * Register as Tenant (Phase 11): a one-time, account-level brand setup.
 * No event, booth number or ticket code here: booths are added per event from
 * /events ("Join as Booth"), reusing this brand's menu and QRIS.
 */
export const BecomeMerchantModal: React.FC<BecomeMerchantModalProps> = ({ isOpen, onClose }) => {
  if (!isOpen) return null;
  return <RegisterTenantForm onClose={onClose} />;
};

const RegisterTenantForm: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { currentUser } = useSession();
  const { createTenantProfile } = useAppActions();
  const navigate = useNavigate();
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const fileScanMountId = `tenant-qris-scan-${reactId}`;

  const [brandName, setBrandName] = useState('');
  const [bio, setBio] = useState('');
  const [socialHandle, setSocialHandle] = useState('');
  const [qrisInput, setQrisInput] = useState('');
  const [qrisImage, setQrisImage] = useState<string | null>(null);
  const [qrisNote, setQrisNote] = useState<string | null>(null);
  const [decoding, setDecoding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const qrisPayload = normalizeQrisInput(qrisInput);
  const parsedQris = useMemo(() => (qrisPayload ? parseQris(qrisPayload) : null), [qrisPayload]);
  const qrisError = parsedQris && !parsedQris.ok ? parsedQris.error : null;

  if (!currentUser) return null;

  const handleQrisImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setQrisNote(null);
    if (!file.type.startsWith('image/')) {
      setQrisNote('Please choose an image file (PNG / JPG).');
      return;
    }
    if (file.size > MAX_QRIS_IMAGE_BYTES) {
      setQrisNote('Image is too large (max 1.5 MB). Try a smaller screenshot.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setQrisImage(typeof reader.result === 'string' ? reader.result : null);
    reader.readAsDataURL(file);

    // Decode the EMVCo string on the device (no network).
    setDecoding(true);
    let scanner: Html5Qrcode | null = null;
    try {
      scanner = new (await loadQrScanner())(fileScanMountId, false);
      const text = normalizeQrisInput(await scanner.scanFile(file, false));
      const parsed = parseQris(text);
      if (parsed.ok) {
        setQrisInput(text);
      } else {
        setQrisNote(`That image's QR is not a valid QRIS code (${parsed.error})`);
      }
    } catch {
      setQrisNote('Could not read a QR from this image. Paste the QRIS string instead, or skip for now.');
    } finally {
      setDecoding(false);
      try {
        scanner?.clear();
      } catch {
        // nothing rendered
      }
    }
  };

  const clearQris = () => {
    setQrisInput('');
    setQrisImage(null);
    setQrisNote(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (brandName.trim().length < 2) {
      setError('Please enter a Brand / Booth Name (at least 2 characters).');
      document.getElementById('tenant-brand')?.focus();
      return;
    }
    if (qrisError) {
      setError('Fix or clear the QRIS string first (you can add it later in Booth Setup).');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      await soundFeedback.unlockAudioContext();
      const { tenant } = await createTenantProfile({
        brandName: brandName.trim(),
        bio: bio.trim() || undefined,
        qrisPayload: parsedQris?.ok ? qrisPayload : undefined,
        socialHandle: socialHandle.trim() || undefined,
      });
      // The QRIS image stays device-local (same as Booth Setup), keyed by brand.
      if (qrisImage) saveQrisImage(tenant.id, qrisImage);
      await soundFeedback.playSuccessChime();
      onClose();
      navigate('/events');
    } catch (err) {
      await soundFeedback.playErrorTone();
      setError(err instanceof Error ? err.message : 'Unable to create your Tenant profile.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalShell
      isOpen
      onClose={onClose}
      title="Register as Tenant"
      subtitle="Set up your brand once, then join any event as a booth."
      icon={<Store className="h-4 w-4" />}
      widthClass="max-w-lg"
      footer={
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] rounded-xl border border-line-strong px-4 py-2 text-xs font-semibold text-ink-soft hover:bg-raised"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="register-tenant-form"
            disabled={submitting || decoding}
            className="tm-disabled inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-brand px-5 py-2 text-xs font-bold text-on-brand transition hover:bg-brand-hover"
          >
            <Store className="h-3.5 w-3.5" />
            <span>{submitting ? 'Creating…' : 'Create Tenant Profile'}</span>
          </button>
        </div>
      }
    >
      {error && (
        <div
          role="alert"
          className="mb-4 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-xs font-medium text-ink"
        >
          {error}
        </div>
      )}

      <form id="register-tenant-form" onSubmit={handleSubmit} noValidate className="space-y-4">
        <div>
          <label htmlFor="tenant-brand" className="mb-1.5 block text-xs font-semibold text-ink">
            Brand / Booth Name <span className="text-danger">*</span>
          </label>
          <input
            id="tenant-brand"
            type="text"
            value={brandName}
            maxLength={100}
            required
            autoComplete="organization"
            onChange={(e) => {
              setBrandName(e.target.value);
              if (error) setError(null);
            }}
            placeholder="e.g. Tsukimi Doujin Circle"
            className={inputClass}
          />
        </div>

        <div>
          <label htmlFor="tenant-bio" className="mb-1.5 block text-xs font-semibold text-ink">
            Booth Summary <span className="font-normal text-ink-muted">(optional)</span>
          </label>
          <textarea
            id="tenant-bio"
            rows={2}
            maxLength={500}
            value={bio}
            onChange={(e) => setBio(e.target.value)}
            placeholder="Artbooks, holo keychains, acrylic standees & commissions…"
            className="w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2 text-sm text-ink placeholder-ink-dim focus:border-brand focus:outline-none"
          />
        </div>

        <div>
          <label htmlFor="tenant-social" className="mb-1.5 block text-xs font-semibold text-ink">
            Social / Portfolio Handle <span className="font-normal text-ink-muted">(optional)</span>
          </label>
          <div className="relative">
            <AtSign
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-dim"
              aria-hidden="true"
            />
            <input
              id="tenant-social"
              type="text"
              value={socialHandle}
              maxLength={120}
              onChange={(e) => setSocialHandle(e.target.value)}
              placeholder="@tsukimi.circle or portfolio link"
              className={`${inputClass} pl-10`}
            />
          </div>
        </div>

        {/* Optional QRIS payment setup */}
        <fieldset className="space-y-2 rounded-xl border border-line bg-recess p-3">
          <legend className="flex items-center gap-1.5 px-1 text-xs font-semibold text-ink">
            <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
            QRIS Payment Setup <span className="font-normal text-ink-muted">(optional)</span>
          </legend>
          <p id="tenant-qris-help" className="text-[11px] text-ink-muted">
            Upload your static QRIS image (decoded on this device) or paste the QRIS string. You can
            also add or change it later in Booth Setup.
          </p>

          {parsedQris?.ok ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p
                role="status"
                className="inline-flex min-w-0 items-center gap-1 rounded-full bg-accent-soft px-2.5 py-1 text-[11px] font-semibold text-accent-strong"
              >
                <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">Dynamic QRIS ready · {parsedQris.merchantName}</span>
              </p>
              <button
                type="button"
                onClick={clearQris}
                className="inline-flex min-h-[36px] items-center gap-1 rounded-lg px-2 text-[11px] font-semibold text-ink-muted hover:text-ink"
              >
                <X className="h-3 w-3" aria-hidden="true" />
                Clear
              </button>
            </div>
          ) : (
            <>
              <label className="inline-flex min-h-[40px] cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs font-semibold text-ink hover:border-line-strong">
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                {decoding ? 'Reading QRIS…' : 'Upload QRIS image'}
                <input
                  type="file"
                  accept="image/*"
                  onChange={(e) => void handleQrisImage(e)}
                  className="sr-only"
                  disabled={decoding}
                />
              </label>
              <textarea
                value={qrisInput}
                onChange={(e) => {
                  setQrisInput(e.target.value);
                  setQrisNote(null);
                }}
                rows={2}
                spellCheck={false}
                aria-label="QRIS string"
                aria-describedby="tenant-qris-help"
                aria-invalid={Boolean(qrisError)}
                placeholder="or paste 000201010211…6304XXXX"
                className="tm-input w-full rounded-lg px-2.5 py-2 font-mono text-[11px]"
              />
            </>
          )}
          {qrisImage && (
            <img
              src={qrisImage}
              alt="Your QRIS code"
              className="h-16 w-16 rounded-lg bg-white object-contain p-1"
            />
          )}
          {(qrisError || qrisNote) && (
            <p role="alert" className="text-[11px] font-medium text-danger">
              {qrisError ?? qrisNote}
            </p>
          )}
        </fieldset>

        <div className="flex items-start gap-2 rounded-xl border border-line bg-recess/70 p-3 text-xs text-ink-soft">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
          <span>
            This unlocks the <strong className="text-ink">Visitor / Tenant</strong> switcher. Next,
            open <strong className="text-ink">Events</strong> and tap{' '}
            <strong className="text-ink">Join as Booth</strong> with the Booth Event Ticket Code from
            the organizer.
          </span>
        </div>
      </form>
      {/* Off-screen mount the image decoder draws its working canvas into. */}
      <div id={fileScanMountId} className="hidden" aria-hidden="true" />
    </ModalShell>
  );
};
