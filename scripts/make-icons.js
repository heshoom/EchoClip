'use strict';

// Draws the EchoClip icon procedurally and writes the PNG / ICO files the app
// needs into assets/. Run with `npm run icons`. No dependencies.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'assets');
const CORAL = [255, 107, 74];
const AMBER = [255, 178, 63];
const INK = [23, 17, 13];

// Bars on a 32-unit grid: [x, width, height], vertically centered.
const BARS_DETAILED = [[5.5, 3, 6], [10, 3, 12], [14.5, 3, 19], [19, 3, 12], [23.5, 3, 6]];
const BARS_SIMPLE = [[5.5, 5, 9], [13.5, 5, 19], [21.5, 5, 9]];

function insideRoundedRect(px, py, x, y, w, h, r) {
  const dx = Math.max(x + r - px, 0, px - (x + w - r));
  const dy = Math.max(y + r - py, 0, py - (y + h - r));
  return dx * dx + dy * dy <= r * r;
}

/** Returns straight-alpha RGBA pixels for a `size` x `size` icon. */
function render(size, bars) {
  const SS = 4;
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let hits = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = ((x + (sx + 0.5) / SS) / size) * 32;
          const v = ((y + (sy + 0.5) / SS) / size) * 32;
          if (!insideRoundedRect(u, v, 0, 0, 32, 32, 8)) continue;
          const onBar = bars.some(([bx, bw, bh]) => insideRoundedRect(u, v, bx, 16 - bh / 2, bw, bh, bw / 2));
          const t = (u + v) / 64;
          const color = onBar ? INK : CORAL.map((c, i) => c + (AMBER[i] - c) * t);
          r += color[0];
          g += color[1];
          b += color[2];
          hits++;
        }
      }
      const o = (y * size + x) * 4;
      if (hits > 0) {
        rgba[o] = Math.round(r / hits);
        rgba[o + 1] = Math.round(g / hits);
        rgba[o + 2] = Math.round(b / hits);
        rgba[o + 3] = Math.round((hits / (SS * SS)) * 255);
      }
    }
  }
  return rgba;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(rgba, size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A 32-bit bitmap in the layout .ico files use for small sizes. */
function encodeIcoBitmap(rgba, size) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // colour rows + mask rows
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const src = ((size - 1 - y) * size + x) * 4; // rows are stored bottom-up
      const dst = (y * size + x) * 4;
      pixels[dst] = rgba[src + 2];
      pixels[dst + 1] = rgba[src + 1];
      pixels[dst + 2] = rgba[src];
      pixels[dst + 3] = rgba[src + 3];
    }
  }
  const mask = Buffer.alloc(Math.ceil(size / 32) * 4 * size);
  return Buffer.concat([header, pixels, mask]);
}

function encodeIco(images) {
  const directory = Buffer.alloc(6 + images.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(images.length, 4);
  let offset = directory.length;
  images.forEach(({ size, data }, i) => {
    const entry = 6 + i * 16;
    directory[entry] = size === 256 ? 0 : size;
    directory[entry + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(data.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  });
  return Buffer.concat([directory, ...images.map((image) => image.data)]);
}

fs.mkdirSync(OUT, { recursive: true });

const big = render(256, BARS_DETAILED);
fs.writeFileSync(path.join(OUT, 'icon.png'), encodePng(big, 256));
fs.writeFileSync(path.join(OUT, 'tray.png'), encodePng(render(16, BARS_SIMPLE), 16));
fs.writeFileSync(path.join(OUT, 'tray@2x.png'), encodePng(render(32, BARS_SIMPLE), 32));

fs.writeFileSync(
  path.join(OUT, 'icon.ico'),
  encodeIco([
    ...[16, 24].map((size) => ({ size, data: encodeIcoBitmap(render(size, BARS_SIMPLE), size) })),
    ...[32, 48, 64].map((size) => ({ size, data: encodeIcoBitmap(render(size, BARS_DETAILED), size) })),
    { size: 256, data: encodePng(big, 256) },
  ])
);

console.log(`Wrote icon.png, icon.ico, tray.png and tray@2x.png to ${OUT}`);
