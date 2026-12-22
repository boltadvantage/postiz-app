import sharp from 'sharp';
import { gifForX } from './x-gif';

async function gif(width: number, height: number, frames = 3) {
  const raw = Buffer.alloc(width * height * 3 * frames);
  // fixed noise: a repeating pattern compresses far better than a real picture
  let seed = 1;
  for (let i = 0; i < raw.length; i++) raw[i] = (seed = (seed * 48271) % 2147483647) & 255;
  return sharp(raw, { raw: { width, height: height * frames, channels: 3, pageHeight: height } as any }).gif({ effort: 1 }).toBuffer();
}
const size = async (b: Buffer) => {
  const m = await sharp(b, { animated: true }).metadata();
  return { width: m.width, height: m.pageHeight, pages: m.pages };
};

describe('gifForX', () => {
  it('uploads a GIF X accepts exactly as it is', async () => {
    const source = await gif(200, 200);
    expect(await gifForX(source)).toBe(source);
  });

  it('shrinks oversized dimensions and keeps every frame', async () => {
    const out = await gifForX(await gif(1400, 700));
    expect(await size(out!)).toEqual({ width: 1280, height: 640, pages: 3 });
  });

  it('shrinks a file that is too heavy, never enlarging it', async () => {
    const source = await gif(600, 600);
    const max = Math.floor(source.length * 0.8);
    const out = await gifForX(source, max);
    expect(out!.length).toBeLessThanOrEqual(max);
    expect((await size(out!)).width).toBeLessThan(600);
    expect((await size(out!)).pages).toBe(3);
  });

  it('gives up when nothing fits', async () => {
    expect(await gifForX(await gif(400, 400), 100)).toBeNull();
  });
});
