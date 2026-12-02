import * as stylex from '@stylexjs/stylex';
import { useEffect, useState } from 'react';
import { colors, radius, space } from '../theme/tokens.stylex';

const styles = stylex.create({
  frame: { backgroundColor: colors.paper, padding: space.xs, borderRadius: radius.sm, lineHeight: 0, flexShrink: 0 },
  img: (size: number) => ({ width: size, height: size }),
});

/** A QR code drawn from `text`, or one given as a picture (`image`: a data URI, such as the one WhatsApp makes to link a
 * phone). */
export function Qr({
  text = '',
  image,
  size = 96,
  label = '',
}: {
  text?: string;
  image?: string;
  size?: number;
  label?: string;
}) {
  const [drawn, setDrawn] = useState('');
  useEffect(() => {
    // the encoder loads the first time a code is drawn
    if (!image)
      void import('qrcode')
        .then(({ default: QRCode }) => QRCode.toDataURL(text, { width: size * 2.5, margin: 1 }))
        .then(setDrawn);
  }, [text, image, size]);
  const src = image ?? drawn;
  return <div {...stylex.props(styles.frame)}>{src && <img {...stylex.props(styles.img(size))} src={src} alt={label} />}</div>;
}
