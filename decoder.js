// Toàn bộ hàm này được chuyển thành Blob Worker trong app.js, nên không được tham chiếu biến bên ngoài.
// Cách này cho phép mở index.html trực tiếp từ ổ đĩa (file://) mà không cần server.
function psdWorker() {
  const MODES = { 0: 'Bitmap', 1: 'Grayscale', 2: 'Indexed', 3: 'RGB', 4: 'CMYK', 7: 'Multichannel', 8: 'Duotone', 9: 'Lab' };
  const LONG_KEYS = new Set(['LMsk', 'Lr16', 'Lr32', 'Layr', 'Mt16', 'Mt32', 'Mtrn', 'Alph', 'FMsk', 'lnk2', 'FEid', 'FXid', 'PxSD']);

  async function view(blob, start, length) {
    if (start + length > blob.size) throw new Error('File bị cắt cụt hoặc tải về chưa đủ.');
    return new DataView(await blob.slice(start, start + length).arrayBuffer());
  }
  const ascii = (v, o, n) => String.fromCharCode(...new Uint8Array(v.buffer, v.byteOffset + o, n));

  // Chỉ đọc các vùng cần thiết, bỏ qua dữ liệu pixel của từng layer (thường chiếm phần lớn dung lượng).
  async function parse(blob) {
    if (blob.size < 26) throw new Error('Đây không phải file PSD hợp lệ.');
    const h = await view(blob, 0, 26);
    const version = h.getUint16(4);
    if (ascii(h, 0, 4) !== '8BPS' || (version !== 1 && version !== 2)) throw new Error('Đây không phải file PSD hợp lệ.');
    const big = version === 2;
    const info = {
      big, channels: h.getUint16(12), height: h.getUint32(14), width: h.getUint32(18),
      depth: h.getUint16(22), mode: h.getUint16(24), hasComposite: true, transparent: false,
    };
    info.modeName = MODES[info.mode];
    if (!info.modeName) throw new Error('Hệ màu này chưa được hỗ trợ.');
    if (!info.width || !info.height || !info.channels || ![1, 8, 16, 32].includes(info.depth)) throw new Error('Thông tin đầu file PSD bị hỏng.');

    let pos = 26;
    const paletteLength = (await view(blob, pos, 4)).getUint32(0);
    if (info.mode === 2) info.palette = new Uint8Array((await view(blob, pos + 4, 768)).buffer);
    pos += 4 + paletteLength;

    const resLength = (await view(blob, pos, 4)).getUint32(0);
    const res = await view(blob, pos + 4, resLength);
    pos += 4 + resLength;
    for (let p = 0; p + 12 <= resLength && ascii(res, p, 4) === '8BIM';) {
      const id = res.getUint16(p + 4);
      const nameLength = res.getUint8(p + 6) + 1;
      p += 6 + nameLength + (nameLength & 1);
      if (p + 4 > resLength) break;
      const size = res.getUint32(p);
      p += 4;
      if (id === 1057 && size >= 5) info.hasComposite = res.getUint8(p + 4) !== 0;
      if (id === 1036 && size > 28 && res.getUint32(p) === 1) {
        info.thumbnail = new Blob([res.buffer.slice(p + 28, p + size)], { type: 'image/jpeg' });
      }
      p += size + (size & 1);
    }

    const lenSize = big ? 8 : 4;
    const readLength = async (at) => {
      const v = await view(blob, at, lenSize);
      return big ? Number(v.getBigUint64(0)) : v.getUint32(0);
    };
    const layersLength = await readLength(pos);
    pos += lenSize;
    const end = pos + layersLength;
    if (layersLength > lenSize) {
      const layerInfo = await readLength(pos);
      // Số layer âm nghĩa là kênh phụ đầu tiên chính là độ trong suốt của ảnh tổng hợp.
      if (layerInfo >= 2) info.transparent = (await view(blob, pos + lenSize, 2)).getInt16(0) < 0;
      let p = pos + lenSize + layerInfo;
      if (p + 4 <= end) p += 4 + (await view(blob, p, 4)).getUint32(0);
      while (p + 12 <= end) {
        const b = await view(blob, p, 8);
        if (!['8BIM', '8B64'].includes(ascii(b, 0, 4))) break;
        const key = ascii(b, 4, 4);
        const long = big && LONG_KEYS.has(key);
        const size = long ? await readLength(p + 8) : (await view(blob, p + 8, 4)).getUint32(0);
        p += 8 + (long ? 8 : 4);
        if (['Mt16', 'Mt32', 'Mtrn'].includes(key)) info.transparent = true;
        if (['Lr16', 'Lr32', 'Layr'].includes(key) && size >= 2 && (await view(blob, p, 2)).getInt16(0) < 0) info.transparent = true;
        p += Math.ceil(size / 4) * 4;
      }
    }
    info.imageStart = end;
    return info;
  }

  function unpackBits(src, from, to, dst) {
    let o = 0;
    while (from < to && o < dst.length) {
      const n = src[from++];
      if (n < 128) {
        for (let i = 0; i <= n && o < dst.length; i++) dst[o++] = src[from++];
      } else if (n > 128) {
        const value = src[from++];
        const stop = Math.min(dst.length, o + 257 - n);
        while (o < stop) dst[o++] = value;
      }
    }
  }

  const gamma = (v) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

  async function decode(blob, info, step) {
    const { width, height, depth, mode, channels, big } = info;
    const compression = (await view(blob, info.imageStart, 2)).getUint16(0);
    if (compression > 1) throw new Error('Kiểu nén của ảnh tổng hợp chưa được hỗ trợ.');
    const data = new Uint8Array(await blob.slice(info.imageStart + 2).arrayBuffer());
    const dv = new DataView(data.buffer);
    const rowBytes = Math.ceil((width * depth) / 8);

    let offsets;
    if (compression === 1) {
      const rows = channels * height;
      const countSize = big ? 4 : 2;
      if (rows * countSize > data.length) throw new Error('File bị cắt cụt hoặc tải về chưa đủ.');
      offsets = new Float64Array(rows + 1);
      offsets[0] = rows * countSize;
      for (let i = 0; i < rows; i++) offsets[i + 1] = offsets[i] + (big ? dv.getUint32(i * 4) : dv.getUint16(i * 2));
    }

    const w = Math.ceil(width / step);
    const h = Math.ceil(height / step);
    const px = new Uint8ClampedArray(w * h * 4);
    const colors = { 3: 3, 9: 3, 4: 4, 7: Math.min(channels, 4) }[mode] || 1;
    if (channels < colors) throw new Error('Thông tin đầu file PSD bị hỏng.');
    const alpha = info.transparent && channels > colors && colors < 4;
    const used = colors + (alpha ? 1 : 0);
    const lastRow = used * height;
    if ((offsets ? offsets[lastRow] : lastRow * rowBytes) > data.length) throw new Error('File bị cắt cụt hoặc tải về chưa đủ.');

    const unpacked = new Uint8Array(rowBytes);
    const unpackedView = new DataView(unpacked.buffer);
    for (let c = 0; c < used; c++) {
      for (let y = 0; y < h; y++) {
        const r = c * height + y * step;
        if (offsets) unpackBits(data, offsets[r], offsets[r + 1], unpacked);
        else unpacked.set(data.subarray(r * rowBytes, (r + 1) * rowBytes));
        let o = y * w * 4 + c;
        if (depth === 8) for (let x = 0; x < width; x += step, o += 4) px[o] = unpacked[x];
        else if (depth === 16) for (let x = 0; x < width; x += step, o += 4) px[o] = unpacked[x * 2];
        else if (depth === 1) for (let x = 0; x < width; x += step, o += 4) px[o] = (unpacked[x >> 3] >> (7 - (x & 7))) & 1 ? 0 : 255;
        else for (let x = 0; x < width; x += step, o += 4) {
          const v = unpackedView.getFloat32(x * 4);
          px[o] = c < colors ? gamma(v) : v * 255;
        }
      }
    }
    toRgba(px, mode, colors, alpha, info.palette);
    return new ImageData(px, w, h);
  }

  function toRgba(px, mode, colors, alpha, palette) {
    for (let i = 0; i < px.length; i += 4) {
      const a = alpha ? px[i + colors] : 255;
      if (mode === 4 || mode === 7) {
        // PSD lưu mực đảo ngược: 255 là không có mực.
        const k = colors > 3 ? px[i + 3] / 255 : 1;
        const m = colors > 1 ? px[i + 1] : 255;
        const y = colors > 2 ? px[i + 2] : 255;
        px[i] *= k; px[i + 1] = m * k; px[i + 2] = y * k;
      } else if (mode === 9) {
        lab(px, i);
      } else if (mode === 2) {
        const n = px[i];
        px[i] = palette[n]; px[i + 1] = palette[n + 256]; px[i + 2] = palette[n + 512];
      } else if (mode !== 3) {
        px[i + 1] = px[i + 2] = px[i];
      }
      // Photoshop trộn sẵn vùng bán trong suốt với nền trắng, cần tách ra để không bị viền trắng.
      if (a > 0 && a < 255) {
        for (let c = 0; c < 3; c++) px[i + c] = ((px[i + c] - 255 + a) * 255) / a;
      }
      px[i + 3] = a;
    }
  }

  function lab(px, i) {
    const fy = ((px[i] * 100) / 255 + 16) / 116;
    const fx = fy + (px[i + 1] - 128) / 500;
    const fz = fy - (px[i + 2] - 128) / 200;
    const f = (t) => (t > 6 / 29 ? t * t * t : (3 * 36 * (t - 4 / 29)) / 841);
    // Lab trong PSD dùng điểm trắng D50, ma trận dưới đã gồm phép chuyển sang sRGB D65.
    const X = 0.9642 * f(fx), Y = f(fy), Z = 0.8249 * f(fz);
    px[i] = gamma(3.1339 * X - 1.6169 * Y - 0.4906 * Z);
    px[i + 1] = gamma(-0.9788 * X + 1.9161 * Y + 0.0335 * Z);
    px[i + 2] = gamma(0.0719 * X - 0.229 * Y + 1.4052 * Z);
  }

  async function render(blob, { thumb, maxPixels }) {
    const info = await parse(blob);
    const { width, height } = info;
    const long = Math.max(width, height);
    let step = 1;
    let bitmap;
    if (info.hasComposite) {
      step = thumb
        ? Math.max(1, Math.floor(long / 1600))
        : Math.max(1, Math.ceil(Math.sqrt((width * height) / maxPixels)), Math.ceil(long / 16384));
      bitmap = await createImageBitmap(await decode(blob, info, step));
    } else if (info.thumbnail) {
      bitmap = await createImageBitmap(info.thumbnail);
    } else {
      throw new Error('File không chứa ảnh xem trước. Hãy lưu lại trong Photoshop với tùy chọn Maximize Compatibility.');
    }
    const meta = { width, height, depth: info.depth, mode: info.modeName, step, lowRes: !info.hasComposite };
    if (!thumb) return { meta, bitmap };
    const s = Math.min(1, 720 / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * s)), Math.max(1, Math.round(bitmap.height * s)));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return { meta, blob: await canvas.convertToBlob({ type: 'image/webp', quality: 0.88 }) };
  }

  self.onmessage = async ({ data }) => {
    try {
      const result = await render(data.file, data);
      self.postMessage({ result }, result.bitmap ? [result.bitmap] : []);
    } catch (e) {
      const known = e.constructor === Error;
      if (!known) console.warn(e);
      self.postMessage({ error: known ? e.message : 'Không đọc được file. File có thể bị hỏng hoặc trình duyệt thiếu bộ nhớ.' });
    }
  };
}
