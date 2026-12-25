#!/usr/bin/env node
// Generate extension/icons/icon-{16,48,128}.png with zero dependencies.
//
// The icon PNGs are binary, so they cannot travel through every channel the
// source can (e.g. text-only uploads). Run `npm run icons` after cloning if
// extension/icons/ is missing or empty; the browser refuses to load an
// unpacked extension whose manifest icons do not exist.
//
// Draws a simple bookmark glyph (rounded-top ribbon with a bottom notch) in
// white on a blue rounded square, supersampled 4x for smooth edges, encoded
// as RGBA PNG via node:zlib + manual chunk/CRC writing.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'extension', 'icons');

/* ---------------- PNG encoding ---------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); // width
  ihdr.writeUInt32BE(size, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  // ihdr[10..12]: compression, filter, interlace = 0
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------------- Drawing (normalized 0..1 coords) ---------------- */

const BG = [37, 99, 235]; // blue-600
const FG = [255, 255, 255];

function insideRoundedRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function insideBookmark(x, y) {
  // Ribbon: x in [0.34, 0.66], top y=0.20 (slightly rounded), bottom edge
  // y=0.80 with a triangular notch rising to y=0.62 at the center.
  if (x < 0.34 || x > 0.66 || y < 0.20 || y > 0.80) return false;
  if (y < 0.24 && !insideRoundedRect(x, y, 0.34, 0.20, 0.66, 0.30, 0.04)) return false;
  const notchHalfWidth = 0.16;
  const distFromCenter = Math.abs(x - 0.50);
  if (distFromCenter < notchHalfWidth) {
    const notchTop = 0.80 - (1 - distFromCenter / notchHalfWidth) * 0.18;
    if (y > notchTop) return false;
  }
  return true;
}

function renderIcon(size) {
  const SS = 4; // supersample factor
  const rgba = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bgHits = 0;
      let fgHits = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
          if (insideBookmark(x, y)) fgHits++;
          else if (insideRoundedRect(x, y, 0.04, 0.04, 0.96, 0.96, 0.20)) bgHits++;
        }
      }
      const total = SS * SS;
      const alpha = (bgHits + fgHits) / total;
      const i = (py * size + px) * 4;
      if (alpha === 0) continue; // transparent
      // Composite FG over BG, then un-premultiply against coverage.
      for (let c = 0; c < 3; c++) {
        rgba[i + c] = Math.round((FG[c] * fgHits + BG[c] * bgHits) / (fgHits + bgHits));
      }
      rgba[i + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, rgba);
}

/* ---------------- Main ---------------- */

fs.mkdirSync(outDir, { recursive: true });
for (const size of [16, 48, 128]) {
  const file = path.join(outDir, `icon-${size}.png`);
  fs.writeFileSync(file, renderIcon(size));
  console.log(`wrote ${path.relative(root, file)}`);
}
