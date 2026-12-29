import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
const W = 32, H = 32;
const raw = Buffer.alloc((W * 4 + 1) * H);
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0;
  for (let x = 0; x < W; x++) {
    const off = y * (W * 4 + 1) + 1 + x * 4;
    const inner = x >= 7 && x < 25 && y >= 7 && y < 25;
    const core = x >= 13 && x < 19 && y >= 13 && y < 19;
    raw[off] = inner ? (core ? 224 : 249) : 20;
    raw[off + 1] = inner ? (core ? 121 : 115) : 26;
    raw[off + 2] = inner ? (core ? 61 : 53) : 33;
    raw[off + 3] = 255;
  }
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
]);
mkdirSync('desktop/src-tauri/icons', { recursive: true });
writeFileSync('desktop/src-tauri/icons/32x32.png', png);
const header = Buffer.alloc(6); header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4);
const entry = Buffer.alloc(16);
entry[0] = W; entry[1] = H; entry[2] = 0; entry[3] = 0; entry.writeUInt16LE(1, 4); entry.writeUInt16LE(32, 6);
entry.writeUInt32LE(png.length, 8); entry.writeUInt32LE(6 + 16, 12);
writeFileSync('desktop/src-tauri/icons/icon.ico', Buffer.concat([header, entry, png]));
console.log('icons written', png.length);
