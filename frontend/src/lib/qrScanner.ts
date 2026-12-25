/**
 * The QR reader (html5-qrcode) is one of the biggest libraries in the app and
 * only runs once somebody opens a camera or picks a QR image, so it is
 * downloaded then.
 */
export type { Html5Qrcode } from 'html5-qrcode';

export async function loadQrScanner() {
  return (await import('html5-qrcode')).Html5Qrcode;
}
