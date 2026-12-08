// A video for Chromium's fake camera (--use-file-for-fake-video-capture), so the page tests can drive the pages' QR
// scanners end to end. Writes a .y4m file (uncompressed 4:2:0, grey only) by hand: no ffmpeg needed. Each shot is a
// QR code of `text`, drawn on a grey background as a screen seen by a camera would be, and held for `tenths` × 0.1 s.
// Chromium plays the file in a loop.
import { writeFileSync } from 'node:fs';
import qrcode from 'qrcode-generator';

const W = 640;
const H = 480;

/** `shots`: [{ text, tenths }]. Returns the path written. */
export const writeFakeCamera = (path, shots) => {
  const header = Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`);
  const chroma = Buffer.alloc((W / 2) * (H / 2) * 2, 128); // U and V: no colour
  const parts = [header];
  for (const { text, tenths } of shots) {
    const qr = qrcode(0, 'M');
    qr.addData(text, 'Byte');
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 4;
    const px = Math.floor(440 / (n + 2 * quiet)); // whole pixels per module, the code about 440 pixels across
    if (px < 2) throw new Error(`fake camera: a QR code of ${n} modules is too dense for ${W}x${H}`);
    const side = (n + 2 * quiet) * px;
    const x0 = (W - side) >> 1;
    const y0 = (H - side) >> 1;
    const luma = Buffer.alloc(W * H, 110);
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const r = Math.floor(y / px) - quiet;
        const c = Math.floor(x / px) - quiet;
        const dark = r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
        luma[(y0 + y) * W + x0 + x] = dark ? 25 : 230;
      }
    }
    const frame = Buffer.concat([Buffer.from('FRAME\n'), luma, chroma]);
    for (let i = 0; i < tenths; i++) parts.push(frame);
  }
  writeFileSync(path, Buffer.concat(parts));
  return path;
};

/** Chromium switches that give the page `path` as its camera, with permission already granted. */
export const fakeCameraArgs = (path) => ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${path}`];
