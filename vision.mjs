import { inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const SHADE_RAMP = " .:-=+*#%@";

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Zero-dependency decoder for standard 8-bit non-interlaced PNG buffers.
 * Supports color types 0 (Gray), 2 (RGB), 3 (Indexed), 4 (Gray+Alpha), 6 (RGBA).
 */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) return null;

    const data = buf.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (length < 13) return null;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filter = data[11];
      interlace = data[12];
      if (compression !== 0 || filter !== 0 || interlace !== 0 || bitDepth !== 8) {
        return null;
      }
      if (width === 0 || height === 0 || width > 4096 || height > 4096) {
        return null;
      }
    } else if (type === "PLTE") {
      palette = Buffer.from(data);
    } else if (type === "tRNS") {
      trns = Buffer.from(data);
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  if (!width || !height || idatChunks.length === 0) return null;

  let channels;
  if (colorType === 0) channels = 1;
  else if (colorType === 2) channels = 3;
  else if (colorType === 3) channels = 1;
  else if (colorType === 4) channels = 2;
  else if (colorType === 6) channels = 4;
  else return null;

  const compressed = Buffer.concat(idatChunks);
  let raw;
  try {
    raw = inflateSync(compressed, { maxOutputLength: (width * channels + 1) * height + 1024 });
  } catch {
    return null;
  }

  const rowLen = width * channels;
  if (raw.length < (rowLen + 1) * height) return null;

  const recon = new Uint8Array(rowLen * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowLen + 1)];
    const srcBase = y * (rowLen + 1) + 1;
    const dstBase = y * rowLen;
    const prevBase = (y - 1) * rowLen;

    for (let x = 0; x < rowLen; x++) {
      const val = raw[srcBase + x];
      const a = x >= channels ? recon[dstBase + x - channels] : 0;
      const b = y > 0 ? recon[prevBase + x] : 0;
      const c = x >= channels && y > 0 ? recon[prevBase + x - channels] : 0;

      if (filter === 0) recon[dstBase + x] = val;
      else if (filter === 1) recon[dstBase + x] = (val + a) & 0xff;
      else if (filter === 2) recon[dstBase + x] = (val + b) & 0xff;
      else if (filter === 3) recon[dstBase + x] = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon[dstBase + x] = (val + paethPredictor(a, b, c)) & 0xff;
      else return null;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const dst = i * 4;
    if (colorType === 6) {
      const src = i * 4;
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src + 1];
      rgba[dst + 2] = recon[src + 2];
      rgba[dst + 3] = recon[src + 3];
    } else if (colorType === 2) {
      const src = i * 3;
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src + 1];
      rgba[dst + 2] = recon[src + 2];
      rgba[dst + 3] = 255;
    } else if (colorType === 0) {
      const v = recon[i];
      rgba[dst] = v;
      rgba[dst + 1] = v;
      rgba[dst + 2] = v;
      rgba[dst + 3] = 255;
    } else if (colorType === 4) {
      const src = i * 2;
      const v = recon[src];
      rgba[dst] = v;
      rgba[dst + 1] = v;
      rgba[dst + 2] = v;
      rgba[dst + 3] = recon[src + 1];
    } else if (colorType === 3) {
      if (!palette) return null;
      const idx = recon[i];
      const pOff = idx * 3;
      rgba[dst] = pOff < palette.length ? palette[pOff] : 0;
      rgba[dst + 1] = pOff + 1 < palette.length ? palette[pOff + 1] : 0;
      rgba[dst + 2] = pOff + 2 < palette.length ? palette[pOff + 2] : 0;
      rgba[dst + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { width, height, rgba };
}

function rgbHex(r, g, b) {
  return (
    "#" +
    [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")
  );
}

function sampleBackground(width, height, rgba) {
  const buckets = new Map();
  let transparentCount = 0;
  let total = 0;

  const samplePx = (x, y) => {
    const i = (y * width + x) * 4;
    total++;
    const a = rgba[i + 3];
    if (a < 128) {
      transparentCount++;
      return;
    }
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const key = `${r >> 3},${g >> 3},${b >> 3}`;
    const entry = buckets.get(key) || { count: 0, sr: 0, sg: 0, sb: 0 };
    entry.count++;
    entry.sr += r;
    entry.sg += g;
    entry.sb += b;
    buckets.set(key, entry);
  };

  const stepX = Math.max(1, Math.floor(width / 32));
  const stepY = Math.max(1, Math.floor(height / 32));
  for (let x = 0; x < width; x += stepX) {
    samplePx(x, 0);
    samplePx(x, height - 1);
  }
  for (let y = 0; y < height; y += stepY) {
    samplePx(0, y);
    samplePx(width - 1, y);
  }

  if (transparentCount > total * 0.25) {
    return { r: 0, g: 0, b: 0, isTransparent: true, threshold: 0 };
  }

  let best = { count: 0, sr: 24, sg: 28, sb: 36 };
  for (const entry of buckets.values()) {
    if (entry.count > best.count) best = entry;
  }

  const r = best.count ? best.sr / best.count : 24;
  const g = best.count ? best.sg / best.count : 28;
  const b = best.count ? best.sb / best.count : 36;

  // Estimate border variance to handle subtle gradients or noise
  let maxDist = 0;
  let dists = [];
  const checkPx = (x, y) => {
    const i = (y * width + x) * 4;
    if (rgba[i + 3] < 128) return;
    const d = Math.hypot(rgba[i] - r, rgba[i + 1] - g, rgba[i + 2] - b);
    if (d < 60) dists.push(d);
    if (d > maxDist) maxDist = d;
  };
  for (let x = 0; x < width; x += stepX) {
    checkPx(x, 0);
    checkPx(x, height - 1);
  }
  dists.sort((a, b2) => a - b2);
  const p75 = dists.length ? dists[Math.floor(dists.length * 0.75)] : 0;
  const threshold = Math.max(18, Math.min(48, Math.round(p75 * 1.6 + 14)));

  return { r, g, b, isTransparent: false, threshold };
}

function countConnectedIslands(width, height, fg) {
  const gw = 64;
  const gh = 64;
  const grid = new Uint8Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor((gy * height) / gh);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor((gx * width) / gw);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / gw));
      let hits = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) {
          hits += fg[row + x];
          count++;
        }
      }
      if (hits > 0 && hits / count >= 0.08) {
        grid[gy * gw + gx] = 1;
      }
    }
  }

  const visited = new Uint8Array(gw * gh);
  const queue = new Int32Array(gw * gh);
  let islands = 0;
  for (let i = 0; i < gw * gh; i++) {
    if (!grid[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    let area = 0;
    while (head < tail) {
      const cur = queue[head++];
      area++;
      const cx = cur % gw;
      const cy = (cur - cx) / gw;
      for (const [dx, dy] of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const ni = ny * gw + nx;
        if (grid[ni] && !visited[ni]) {
          visited[ni] = 1;
          queue[tail++] = ni;
        }
      }
    }
    if (area >= 6) islands++;
  }
  return islands;
}

function buildShadedAscii(width, height, fg, lum, p5, p95, cols, rows) {
  const span = Math.max(12, p95 - p5);
  const border = "+" + "-".repeat(cols) + "+";
  const lines = [border];

  for (let r = 0; r < rows; r++) {
    const y0 = Math.floor((r * height) / rows);
    const y1 = Math.max(y0 + 1, Math.floor(((r + 1) * height) / rows));
    let line = "|";
    for (let c = 0; c < cols; c++) {
      const x0 = Math.floor((c * width) / cols);
      const x1 = Math.max(x0 + 1, Math.floor(((c + 1) * width) / cols));
      let fgSum = 0;
      let fgCount = 0;
      let total = 0;
      for (let y = y0; y < y1; y++) {
        const off = y * width;
        for (let x = x0; x < x1; x++) {
          const idx = off + x;
          total++;
          if (fg[idx]) {
            fgCount++;
            fgSum += lum[idx];
          }
        }
      }
      if (fgCount === 0 || fgCount / total < 0.16) {
        line += " ";
      } else {
        const mean = fgSum / fgCount;
        const norm = Math.max(0, Math.min(1, (mean - p5) / span));
        const rampIdx = 1 + Math.min(SHADE_RAMP.length - 2, Math.floor(norm * (SHADE_RAMP.length - 1)));
        line += SHADE_RAMP[rampIdx];
      }
    }
    lines.push(line + "|");
  }
  lines.push(border);
  return lines.join("\n");
}

function buildBrailleContours(width, height, fg, lum, cols, rows) {
  const pw = cols * 2;
  const ph = rows * 4;
  const downFg = new Uint8Array(pw * ph);
  const downLum = new Float32Array(pw * ph);

  for (let py = 0; py < ph; py++) {
    const y0 = Math.floor((py * height) / ph);
    const y1 = Math.max(y0 + 1, Math.floor(((py + 1) * height) / ph));
    for (let px = 0; px < pw; px++) {
      const x0 = Math.floor((px * width) / pw);
      const x1 = Math.max(x0 + 1, Math.floor(((px + 1) * width) / pw));
      let fgCount = 0;
      let fgLum = 0;
      let total = 0;
      for (let y = y0; y < y1; y++) {
        const off = y * width;
        for (let x = x0; x < x1; x++) {
          const idx = off + x;
          total++;
          if (fg[idx]) {
            fgCount++;
            fgLum += lum[idx];
          }
        }
      }
      const di = py * pw + px;
      if (fgCount / total >= 0.25) {
        downFg[di] = 1;
        downLum[di] = fgLum / fgCount;
      }
    }
  }

  const edges = new Uint8Array(pw * ph);
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const i = y * pw + x;
      if (!downFg[i]) continue;
      let isEdge = false;
      const l = x > 0 ? i - 1 : i;
      const r = x + 1 < pw ? i + 1 : i;
      const u = y > 0 ? i - pw : i;
      const d = y + 1 < ph ? i + pw : i;

      if (!downFg[l] || !downFg[r] || !downFg[u] || !downFg[d]) {
        isEdge = true;
      } else {
        const gx = Math.abs(downLum[r] - downLum[l]);
        const gy = Math.abs(downLum[d] - downLum[u]);
        if (gx + gy > 46) isEdge = true;
      }
      if (isEdge) edges[i] = 1;
    }
  }

  const bitMap = [
    [0x01, 0x08],
    [0x02, 0x10],
    [0x04, 0x20],
    [0x40, 0x80],
  ];

  const border = "+" + "-".repeat(cols) + "+";
  const lines = [border];
  for (let row = 0; row < rows; row++) {
    let line = "|";
    for (let col = 0; col < cols; col++) {
      let mask = 0;
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          if (edges[(row * 4 + dy) * pw + (col * 2 + dx)]) {
            mask |= bitMap[dy][dx];
          }
        }
      }
      line += mask === 0 ? " " : String.fromCharCode(0x2800 + mask);
    }
    lines.push(line + "|");
  }
  lines.push(border);
  return lines.join("\n");
}

function analyzeQuadrants(width, height, fg) {
  const hw = Math.floor(width / 2);
  const hh = Math.floor(height / 2);
  const specs = [
    ["TL", 0, 0, hw, hh],
    ["TR", hw, 0, width, hh],
    ["BL", 0, hh, hw, height],
    ["BR", hw, hh, width, height],
  ];
  return specs.map(([label, x0, y0, x1, y1]) => {
    let hits = 0;
    let total = 0;
    for (let y = y0; y < y1; y++) {
      const off = y * width;
      for (let x = x0; x < x1; x++) {
        hits += fg[off + x];
        total++;
      }
    }
    const pct = total ? (hits / total) * 100 : 0;
    return `${label}:${pct.toFixed(1)}%`;
  });
}

/**
 * Decodes a PNG buffer and produces quantitative visual telemetry plus
 * shaded ASCII and Braille edge-contour maps so text-only LLM pipelines
 * can inspect framing, clipping, holes, orientation, and colors.
 */
export function inspectPngBuffer(buf, { isQuadHint = false } = {}) {
  const decoded = decodePng(buf);
  if (!decoded) {
    return "Visual inspect: unable to decode PNG (non-8-bit or interlaced).";
  }

  const { width, height, rgba } = decoded;
  const totalPx = width * height;
  const bg = sampleBackground(width, height, rgba);

  const fg = new Uint8Array(totalPx);
  const lum = new Float32Array(totalPx);
  const colorBuckets = new Map();

  let fgCount = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let sumX = 0;
  let sumY = 0;
  let sumLum = 0;
  let touchTop = false;
  let touchBottom = false;
  let touchLeft = false;
  let touchRight = false;

  const fgLums = [];
  const sampleStride = Math.max(1, Math.floor(totalPx / 12000));

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      const p = idx * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const a = rgba[p + 3];
      const yLum = 0.299 * r + 0.587 * g + 0.114 * b;
      lum[idx] = yLum;

      let isFg = false;
      if (bg.isTransparent) {
        isFg = a >= 128;
      } else {
        const dist = Math.hypot(r - bg.r, g - bg.g, b - bg.b);
        isFg = a >= 64 && dist > bg.threshold;
      }

      if (isFg) {
        fg[idx] = 1;
        fgCount++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        sumX += x;
        sumY += y;
        sumLum += yLum;
        if (y <= 1) touchTop = true;
        if (y >= height - 2) touchBottom = true;
        if (x <= 1) touchLeft = true;
        if (x >= width - 2) touchRight = true;

        if (fgCount % sampleStride === 0) fgLums.push(yLum);

        if ((idx & 3) === 0) {
          const key = `${Math.round(r / 24) * 24},${Math.round(g / 24) * 24},${Math.round(b / 24) * 24}`;
          const entry = colorBuckets.get(key) || { count: 0, sr: 0, sg: 0, sb: 0 };
          entry.count++;
          entry.sr += r;
          entry.sg += g;
          entry.sb += b;
          colorBuckets.set(key, entry);
        }
      }
    }
  }

  const coveragePct = (fgCount / totalPx) * 100;
  const bgLabel = bg.isTransparent ? "transparent" : rgbHex(bg.r, bg.g, bg.b);

  if (fgCount === 0 || coveragePct < 0.2) {
    return `Visual inspect (${width}x${height}, bg=${bgLabel}): WARNING EMPTY/BLANK FRAME (subject ${coveragePct.toFixed(2)}%). Check camera framing or geometry placement.`;
  }

  fgLums.sort((a, b) => a - b);
  const p5 = fgLums.length ? fgLums[Math.floor(fgLums.length * 0.05)] : 0;
  const p95 = fgLums.length ? fgLums[Math.floor(fgLums.length * 0.95)] : 255;
  const meanLum = sumLum / fgCount;

  const bboxW = maxX - minX + 1;
  const bboxH = maxY - minY + 1;
  const aspect = (bboxW / Math.max(1, bboxH)).toFixed(2);
  const cx = ((sumX / fgCount / width) * 100).toFixed(0);
  const cy = ((sumY / fgCount / height) * 100).toFixed(0);

  const clipped = [];
  if (touchTop) clipped.push("top");
  if (touchBottom) clipped.push("bottom");
  if (touchLeft) clipped.push("left");
  if (touchRight) clipped.push("right");

  const warnings = [];
  if (coveragePct < 5) warnings.push("VERY_SMALL_SUBJECT");
  if (coveragePct > 85) warnings.push("OVERFILLED_FRAME");
  if (clipped.length > 0 && !isQuadHint) warnings.push(`CLIPPED(${clipped.join(",")})`);
  if (p95 - p5 < 20) warnings.push("LOW_CONTRAST");

  const islands = countConnectedIslands(width, height, fg);
  const topColors = [...colorBuckets.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map((e) => {
      const share = ((e.count / Math.max(1, fgCount / 4)) * 100).toFixed(0);
      return `${rgbHex(e.sr / e.count, e.sg / e.count, e.sb / e.count)}(~${share}%)`;
    })
    .join(", ");

  const quadFill = analyzeQuadrants(width, height, fg).join(" ");

  const asciiCols = isQuadHint ? 60 : 48;
  const asciiRows = isQuadHint ? 26 : 20;
  const brailleCols = isQuadHint ? 44 : 40;
  const brailleRows = isQuadHint ? 12 : 11;

  const shaded = buildShadedAscii(width, height, fg, lum, p5, p95, asciiCols, asciiRows);
  const contours = buildBrailleContours(width, height, fg, lum, brailleCols, brailleRows);

  const headerLines = [
    `Visual inspect (${width}x${height}, bg=${bgLabel}, subject=${coveragePct.toFixed(1)}%, islands=${islands}${warnings.length ? `, FLAGS=${warnings.join("|")}` : ", framing=OK"})`,
    `bbox: x=${((minX / width) * 100).toFixed(0)}%..${((maxX / width) * 100).toFixed(0)}% y=${((minY / height) * 100).toFixed(0)}%..${((maxY / height) * 100).toFixed(0)}% (w/h=${aspect}, center=${cx}%,${cy}%) | quads: ${quadFill}`,
    `tone: lum p5=${p5.toFixed(0)} mean=${meanLum.toFixed(0)} p95=${p95.toFixed(0)} | colors: ${topColors || "n/a"}`,
    `Shaded view (space=bg, dark->light: .:-=+*#%@):`,
    shaded,
    `Edge/hole contours (Braille ${brailleCols * 2}x${brailleRows * 4}):`,
    contours,
  ];

  return headerLines.join("\n");
}
