/* Compact offline QR Code generator (byte mode, ECC level M, versions 1-10). Zero network calls. */
(function (global) {
  'use strict';
  // Reed-Solomon GF(256) tables (primitive polynomial 0x11d)
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x; EXP[i + 255] = x; LOG[x] = i;
    x <<= 1; if (x & 0x100) x ^= 0x11d;
  }
  function gfMul(a, b) { return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]; }
  function rsGenerator(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly;
  }
  function rsRemainder(data, degree) {
    const gen = rsGenerator(degree);
    const rem = new Array(degree).fill(0);
    for (const byte of data) {
      const factor = byte ^ rem[0];
      rem.shift();
      rem.push(0);
      for (let i = 0; i < degree; i++) rem[i] ^= gfMul(gen[i + 1], factor);
    }
    return rem;
  }
  // [eccPerBlock, numBlocksGroup1, dataCodewordsGroup1, numBlocksGroup2, dataCodewordsGroup2] for ECC M
  const ECC_M = {
    1: [10, 1, 16, 0, 0],
    2: [16, 1, 28, 0, 0],
    3: [26, 1, 44, 0, 0],
    4: [18, 2, 32, 0, 0],
    5: [24, 2, 43, 0, 0],
    6: [16, 4, 27, 0, 0],
    7: [18, 4, 31, 0, 0],
    8: [22, 2, 38, 2, 39],
    9: [22, 3, 36, 2, 37],
    10: [26, 4, 43, 1, 44],
  };
  const ALIGN_POS = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
    6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
  };

  function encode(text) {
    const bytes = Array.from(new TextEncoder().encode(String(text)));
    let version = 1;
    while (version <= 10) {
      const spec = ECC_M[version];
      const dataCap = spec[1] * spec[2] + spec[3] * spec[4];
      const charCountBits = version < 10 ? 8 : 16;
      if (4 + charCountBits + bytes.length * 8 <= dataCap * 8) break;
      version++;
    }
    if (version > 10) throw new Error('URL 过长，无法生成二维码');

    const spec = ECC_M[version];
    const eccLen = spec[0];
    const dataCap = spec[1] * spec[2] + spec[3] * spec[4];
    const bits = [];
    const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    pushBits(4, 4); // byte mode
    pushBits(bytes.length, version < 10 ? 8 : 16);
    for (const b of bytes) pushBits(b, 8);
    const capBits = dataCap * 8;
    pushBits(0, Math.min(4, capBits - bits.length));
    while (bits.length % 8 !== 0) bits.push(0);
    const dataCodewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0; for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      dataCodewords.push(v);
    }
    let padToggle = 0;
    while (dataCodewords.length < dataCap) { dataCodewords.push(padToggle ? 0x11 : 0xec); padToggle ^= 1; }

    // Split into blocks & interleave
    const blocks = [];
    let offset = 0;
    for (let b = 0; b < spec[1]; b++) { blocks.push(dataCodewords.slice(offset, offset + spec[2])); offset += spec[2]; }
    for (let b = 0; b < spec[3]; b++) { blocks.push(dataCodewords.slice(offset, offset + spec[4])); offset += spec[4]; }
    const eccBlocks = blocks.map(b => rsRemainder(b, eccLen));
    const result = [];
    const maxDataLen = Math.max(spec[2], spec[4]);
    for (let i = 0; i < maxDataLen; i++) {
      for (const block of blocks) if (i < block.length) result.push(block[i]);
    }
    for (let i = 0; i < eccLen; i++) {
      for (const eb of eccBlocks) result.push(eb[i]);
    }

    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Array(size).fill(0));
    const reserved = Array.from({ length: size }, () => new Array(size).fill(false));

    const setFn = (r, c, dark) => {
      if (r >= 0 && r < size && c >= 0 && c < size) {
        modules[r][c] = dark ? 1 : 0;
        reserved[r][c] = true;
      }
    };
    // Finder patterns + separators
    const drawFinder = (r, c) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const rr = r + dr, cc = c + dc;
          const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const dark = inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setFn(rr, cc, dark);
        }
      }
    };
    drawFinder(0, 0); drawFinder(0, size - 7); drawFinder(size - 7, 0);
    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      setFn(6, i, i % 2 === 0);
      setFn(i, 6, i % 2 === 0);
    }
    // Alignment patterns
    const ap = ALIGN_POS[version];
    for (const r of ap) {
      for (const c of ap) {
        if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
            setFn(r + dr, c + dc, dark);
          }
        }
      }
    }
    // Reserve format info areas (draw placeholder dark modules, real bits drawn after masking)
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) { setFn(8, i, false); setFn(i, 8, false); }
    }
    for (let i = 0; i < 8; i++) {
      setFn(8, size - 1 - i, false);
      setFn(size - 1 - i, 8, false);
    }
    setFn(size - 8, 8, true); // fixed dark module

    // Reserve version info for v >= 7
    if (version >= 7) {
      for (let i = 0; i < 18; i++) {
        const r = Math.floor(i / 3), c = i % 3 + size - 11;
        setFn(r, c, false); setFn(c, r, false);
      }
    }

    // Data placement in upward/downward columns from right
    let bitIdx = 0;
    const totalDataBits = result.length * 8;
    let upward = true;
    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col = 5;
      for (let i = 0; i < size; i++) {
        const r = upward ? size - 1 - i : i;
        for (let dc = 0; dc < 2; dc++) {
          const c = col - dc;
          if (!reserved[r][c]) {
            modules[r][c] = bitIdx < totalDataBits ? ((result[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1) : 0;
            bitIdx++;
          }
        }
      }
      upward = !upward;
    }

    // Mask penalty & best mask evaluation (0-7)
    const maskFns = [
      (r, c) => (r + c) % 2 === 0,
      (r, c) => r % 2 === 0,
      (r, c) => c % 3 === 0,
      (r, c) => (r + c) % 3 === 0,
      (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
      (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
      (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
    ];
    const drawFormat = (maskId) => {
      // ECC level M indicator bits = 00 (M=00, L=01, H=10, Q=11) -> data = (0 << 3) | maskId
      const data = maskId;
      let rem = data;
      for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      const bitsVal = ((data << 10) | rem) ^ 0x5412;
      const getB = (i) => (bitsVal >>> i) & 1;
      const positions1 = [
        [8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],
        [7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8],
      ];
      for (let i = 0; i < 15; i++) {
        const [r, c] = positions1[i];
        setFn(r, c, getB(14 - i));
      }
      for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, getB(i));
      for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, getB(i));
      setFn(size - 8, 8, true);
    };

    const baseModules = modules.map(r => r.slice());
    let bestMask = 0, bestPenalty = Infinity, bestGrid = null;
    for (let m = 0; m < 8; m++) {
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          modules[r][c] = baseModules[r][c];
        }
      }
      // Apply mask only to unreserved data cells (format cells are already reserved in reserved[])
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!reserved[r][c] && maskFns[m](r, c)) modules[r][c] ^= 1;
        }
      }
      drawFormat(m);
      // Compute simplified N1/N2/N3/N4 penalty
      let penalty = 0;
      for (let r = 0; r < size; r++) {
        let runColor = modules[r][0], runLen = 1;
        for (let c = 1; c < size; c++) {
          if (modules[r][c] === runColor) { runLen++; } else { if (runLen >= 5) penalty += runLen - 2; runColor = modules[r][c]; runLen = 1; }
        }
        if (runLen >= 5) penalty += runLen - 2;
      }
      for (let c = 0; c < size; c++) {
        let runColor = modules[0][c], runLen = 1;
        for (let r = 1; r < size; r++) {
          if (modules[r][c] === runColor) { runLen++; } else { if (runLen >= 5) penalty += runLen - 2; runColor = modules[r][c]; runLen = 1; }
        }
        if (runLen >= 5) penalty += runLen - 2;
      }
      let darkCount = 0;
      for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) darkCount += modules[r][c];
      penalty += Math.floor(Math.abs((darkCount * 100) / (size * size) - 50) / 5) * 10;
      if (penalty < bestPenalty) { bestPenalty = penalty; bestMask = m; bestGrid = modules.map(r => r.slice()); }
    }
    void bestMask;
    return { size, modules: bestGrid };
  }

  function renderSvg(text, fg, bg, margin) {
    const qr = encode(text);
    const m = margin === undefined ? 2 : margin;
    const total = qr.size + m * 2;
    let path = '';
    for (let r = 0; r < qr.size; r++) {
      for (let c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) path += 'M' + (c + m) + ' ' + (r + m) + 'h1v1h-1z';
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total + '" shape-rendering="crispEdges" role="img" aria-label="下载二维码">' +
      '<rect width="' + total + '" height="' + total + '" fill="' + (bg || '#ffffff') + '"/>' +
      '<path d="' + path + '" fill="' + (fg || '#0b1320') + '"/></svg>';
  }

  global.AcmeQR = { encode, renderSvg };
})(typeof window !== 'undefined' ? window : globalThis);
