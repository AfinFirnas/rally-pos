import { memo } from 'react';
import { QRCodeSVG } from 'qrcode.react';

/** Vector QR code. Encoded and drawn again only when one of its own props changes. */
export const QrImage = memo(QRCodeSVG);
QrImage.displayName = 'QrImage';
