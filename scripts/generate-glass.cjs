// Run once after changing optics. The PNGs are checked in and embedded by Rust.
// Node 22+, no browser or runtime dependencies.
const { deflateSync, crc32 } = require("node:zlib");
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const out = path.resolve(__dirname, "../ui/glass");
mkdirSync(out, { recursive:true });

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}
function chunk(type, data) {
  const payload = Buffer.concat([Buffer.from(type), data]);
  return Buffer.concat([u32(data.length), payload, u32(crc32(payload))]);
}
function png(w, h, rgb) {
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a","hex"),
    chunk("IHDR", Buffer.concat([u32(w),u32(h),Buffer.from([8,2,0,0,0])])),
    chunk("IDAT", deflateSync(rgb,{level:9})),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const { min, max, sin, cos, PI, atan, asin, tan, hypot } = Math;
const channel = n => min(255, max(0, Math.round(127.5 + n)));
function lens(shape, w, h, radius) {
  const row = w * 3 + 1;
  const pixels = Buffer.alloc(row * h);
  const rim = min(radius, h * .31);
  for (let y = .5; y < h; y++) {
    let i = (y - .5) * row + 1;
    for (let x = .5; x < w; x++) {
      // Nearest normal of the rounded rectangle. A sinusoidal slope keeps
      // the boundary smooth. The panel also bends light across the controls.
      let nx = min(w-radius, max(radius, x)) - x;
      let ny = min(h-radius, max(radius, y)) - y;
      const len = hypot(nx, ny);
      const depth = (radius - len) / rim;
      const slope = depth > 0 && depth < 1
        ? (shape === "panel" ? .40 : 1.45) * sin(PI * depth) / len : 0;
      nx *= slope;
      ny *= slope;
      if (shape === "panel" && depth > 0) {
        const u = x / w, v = y / h;
        const weight = min(1, depth) * sin(PI * u) ** .42 * sin(PI * v) ** .46;
        nx += weight * 1.12 * sin(PI * (4.8 * u + 2 * v));
        ny += weight * .94 * cos(PI * (4.9 * u - 1.6 * v));
      }
      // Air to glass (index 1.5). Encode the ray offset as R and G.
      const magnitude = hypot(nx, ny);
      const incidence = atan(magnitude);
      const refracted = asin(sin(incidence) / 1.5);
      const shift = magnitude ? 230 * tan(incidence - refracted) / magnitude : 0;
      pixels[i++] = channel(nx * shift);
      pixels[i++] = channel(ny * shift);
      pixels[i++] = 128;
    }
  }
  writeFileSync(path.join(out, shape + ".png"), png(w,h,pixels));
}
lens("pill", 180, 34, 17);
lens("round", 52, 52, 26);
lens("panel", 160, 88, 14);
