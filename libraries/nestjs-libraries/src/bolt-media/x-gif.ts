// Bolt Advantage: get an animated GIF ready for X. Re-encoding one takes
// minutes on a NAS, and enlarging it can push it past X's size limit, so a GIF
// X already accepts goes up untouched and a bigger one is only ever shrunk.
import sharp from 'sharp';

// https://docs.x.com/x-api/media/quickstart/best-practices
export const X_GIF_MAX_BYTES = 15 * 1024 * 1024;
export const X_GIF_MAX_WIDTH = 1280;
export const X_GIF_MAX_HEIGHT = 1080;
const SMALLER_SIDES = [720, 480, 320];

/** The GIF to upload, or null when it can't be made small enough. */
export async function gifForX(source: Buffer, maxBytes = X_GIF_MAX_BYTES): Promise<Buffer | null> {
  const meta = await sharp(source, { animated: true }).metadata();
  const width = meta.width || 0;
  const height = meta.pageHeight || meta.height || 0;
  const fits = width <= X_GIF_MAX_WIDTH && height <= X_GIF_MAX_HEIGHT;
  if (fits && source.length <= maxBytes) return source;

  const longest = Math.max(width, height);
  const sizes = [
    ...(fits ? [] : [{ width: X_GIF_MAX_WIDTH, height: X_GIF_MAX_HEIGHT }]),
    ...SMALLER_SIDES.filter((side) => side < longest).map((side) => ({ width: side, height: side })),
  ];
  // Shrinking by area roughly shrinks the file the same way: skip sizes that
  // have no real chance, each try is slow. The smallest one is always tried.
  for (const [i, size] of sizes.entries()) {
    const scale = Math.min(size.width / width, size.height / height, 1);
    if (i < sizes.length - 1 && source.length * scale * scale > maxBytes * 1.2) continue;
    const out = await sharp(source, { animated: true })
      .resize({ ...size, fit: 'inside', withoutEnlargement: true })
      .gif({ effort: 3 })
      .toBuffer();
    if (out.length <= maxBytes) return out;
  }
  return null;
}
