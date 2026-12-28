/*
 * Folio file-size reduction. Runs entirely in the browser.
 *
 *   PDFCompress.compress(env, bytes, opts) -> { bytes, report }
 *     env:  { L: pdf-lib, E: PDFEngine, onProgress?(msg) }
 *     opts: { images: false | { ppi, quality }, keepIfLarger? }
 *
 * What it does, in order:
 *   1. Pictures (only when opts.images is set): any picture stored at more detail than it is
 *      shown on the page is scaled down to opts.images.ppi, and re-saved as JPEG (photos) or
 *      losslessly (diagrams, screenshots, scans with few colours). A picture is only replaced
 *      when the new version is clearly smaller. Pictures that can't be read safely are left alone.
 *   2. Data that was stored uncompressed or in old, wasteful encodings is compressed again.
 *   3. Identical pictures, fonts and other data that appear more than once are kept once.
 *   4. Page thumbnails and private data of the app that made the file are removed.
 *   5. The file is written with compressed object streams.
 * Text, vector drawings, links, bookmarks and forms are not changed.
 */
(function (root) {
  'use strict';

  /* ---------- zlib through the browser's own streams ---------- */
  async function through(bytes, ts) {
    const s = new Blob([bytes]).stream().pipeThrough(ts);
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  const inflate = (b) => through(b, new DecompressionStream('deflate'));
  const deflate = (b) => through(b, new CompressionStream('deflate'));

  /* ---------- small helpers ---------- */
  const tick = () => new Promise(r => setTimeout(r, 0));
  function nameOf(o) { return o && o.asString ? o.asString().replace(/^\//, '') : (o && o.encodedName ? o.encodedName.replace(/^\//, '') : null); }
  function numOf(L, ctx, o) { const v = o instanceof L.PDFRef ? ctx.lookup(o) : o; return v && v.asNumber ? v.asNumber() : null; }
  function filtersOf(L, ctx, dict) {
    const f = dict.lookup(L.PDFName.of('Filter'));
    if (!f) return [];
    if (f instanceof L.PDFArray) return f.asArray().map(x => nameOf(ctx.lookup(x) || x));
    return [nameOf(f)];
  }
  function parmsOf(L, ctx, dict) {
    const p = dict.lookup(L.PDFName.of('DecodeParms'));
    if (!p) return [];
    if (p instanceof L.PDFArray) return p.asArray().map(x => ctx.lookup(x) || x);
    return [p];
  }
  function predictorOf(L, ctx, parm) {
    if (!(parm instanceof L.PDFDict)) return 1;
    const p = numOf(L, ctx, parm.get(L.PDFName.of('Predictor')));
    return p || 1;
  }

  /* ---------- PNG predictors (Predictor 10-15) ---------- */
  function unpredictPng(data, colors, bpc, columns) {
    const bpp = Math.max(1, Math.ceil(colors * bpc / 8));
    const rowLen = Math.ceil(colors * bpc * columns / 8);
    const rows = Math.floor(data.length / (rowLen + 1));
    const out = new Uint8Array(rows * rowLen);
    let prev = new Uint8Array(rowLen);
    for (let r = 0; r < rows; r++) {
      const t = data[r * (rowLen + 1)];
      const src = data.subarray(r * (rowLen + 1) + 1, (r + 1) * (rowLen + 1));
      const cur = out.subarray(r * rowLen, (r + 1) * rowLen);
      for (let i = 0; i < rowLen; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        let v = src[i];
        if (t === 1) v += a;
        else if (t === 2) v += b;
        else if (t === 3) v += (a + b) >> 1;
        else if (t === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
        cur[i] = v & 255;
      }
      prev = cur;
    }
    return out;
  }

  /* ---------- JPEG header: number of colour components ---------- */
  function jpegComponents(b) {
    if (b[0] !== 0xFF || b[1] !== 0xD8) return 0;
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xFF) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
      if (m === 0xFF) { i++; continue; }
      const len = (b[i + 2] << 8) | b[i + 3];
      if ((m >= 0xC0 && m <= 0xC3) || (m >= 0xC5 && m <= 0xC7) || (m >= 0xC9 && m <= 0xCB) || (m >= 0xCD && m <= 0xCF)) return b[i + 9];
      i += 2 + len;
    }
    return 0;
  }

  /* ---------- how large each picture is drawn ---------- */
  // Returns Map(refString -> { w, h }) of the largest size, in points, each image XObject is drawn at.
  function imageUses(L, E, doc) {
    const ctx = doc.context, N = (k) => L.PDFName.of(k);
    const uses = new Map();
    const note = (key, m) => {
      const w = Math.hypot(m[0], m[1]), h = Math.hypot(m[2], m[3]);
      if (!(w > 0.01 && h > 0.01)) return;
      const u = uses.get(key);
      if (!u) uses.set(key, { w, h }); else { u.w = Math.max(u.w, w); u.h = Math.max(u.h, h); }
    };
    const matrixOf = (dict) => {
      const M = dict.lookup(N('Matrix'));
      if (M instanceof L.PDFArray && M.size() === 6) return M.asArray().map(v => numOf(L, ctx, v) || 0);
      return [1, 0, 0, 1, 0, 0];
    };
    const bytesOf = (o) => { try { return E.bytesToLatin1(L.decodePDFRawStream(o).decode()); } catch (e) { return null; } };
    function run(src, res, ctm0, depth, chain) {
      if (src == null) return;
      let ops; try { ops = E.parseOps(src); } catch (e) { return; }
      const xo = res instanceof L.PDFDict ? res.lookup(N('XObject')) : null;
      let ctm = ctm0.slice(); const stack = [];
      for (const o of ops) {
        if (o.op === 'q') stack.push(ctm.slice());
        else if (o.op === 'Q') { if (stack.length) ctm = stack.pop(); }
        else if (o.op === 'cm' && o.args.length === 6) ctm = E.mul(o.args.map(a => +a.v || 0), ctm);
        else if (o.op === 'Do' && o.args.length && xo instanceof L.PDFDict) {
          const raw = xo.get(N(o.args[0].v));
          if (!(raw instanceof L.PDFRef)) continue;
          const x = ctx.lookup(raw);
          if (!x || !x.dict) continue;
          const st = nameOf(x.dict.get(N('Subtype')));
          const key = raw.toString();
          if (st === 'Image') note(key, ctm);
          else if (st === 'Form' && depth < 10 && !chain.includes(key)) {
            const fres = x.dict.lookup(N('Resources'));
            run(bytesOf(x), fres instanceof L.PDFDict ? fres : res, E.mul(matrixOf(x.dict), ctm), depth + 1, chain.concat([key]));
          }
        }
      }
    }
    const pages = doc.getPages();
    for (const p of pages) {
      let src = '';
      try {
        const c = p.node.get(N('Contents'));
        const cv = c instanceof L.PDFRef ? ctx.lookup(c) : c;
        const parts = !c ? [] : (cv instanceof L.PDFArray ? cv.asArray() : [c]);
        src = parts.map(r => { const o = ctx.lookup(r); return o instanceof L.PDFRawStream ? bytesOf(o) || '' : ''; }).join('\n');
      } catch (e) { src = ''; }
      run(src, p.node.Resources(), [1, 0, 0, 1, 0, 0], 0, []);
      // appearance streams of annotations (stamps, signatures, form fields)
      const annots = p.node.lookup(N('Annots'));
      if (annots instanceof L.PDFArray) {
        for (const a of annots.asArray()) {
          const ad = ctx.lookup(a);
          if (!(ad instanceof L.PDFDict)) continue;
          const ap = ad.lookup(N('AP'));
          if (!(ap instanceof L.PDFDict)) continue;
          for (const k of ['N', 'R', 'D']) {
            const v = ap.get(N(k));
            const list = [];
            const vo = ctx.lookup(v);
            if (vo instanceof L.PDFRawStream) list.push([v, vo]);
            else if (vo instanceof L.PDFDict) for (const [, s] of vo.entries()) { const so = ctx.lookup(s); if (so instanceof L.PDFRawStream) list.push([s, so]); }
            for (const [ref, so] of list) {
              const fres = so.dict.lookup(N('Resources'));
              run(bytesOf(so), fres instanceof L.PDFDict ? fres : null, matrixOf(so.dict), 1, [ref instanceof L.PDFRef ? ref.toString() : '']);
            }
          }
        }
      }
    }
    return uses;
  }

  /* ---------- reading a picture into pixels ---------- */
  // Returns { w, h, comps, cs, source } where source is something drawImage accepts, or null to leave it.
  async function readImage(L, ctx, stream) {
    const d = stream.dict, N = (k) => L.PDFName.of(k);
    if (d.get(N('ImageMask'))) return null;
    const dec = d.lookup(N('Decode'));
    if (dec) {
      // only the default mapping ([0 1] per component) is safe to drop
      const v = dec instanceof L.PDFArray ? dec.asArray().map(x => numOf(L, ctx, x)) : null;
      if (!v || !v.every((x, i) => x === (i % 2 ? 1 : 0))) return null;
    }
    const mask = d.lookup(N('Mask'));
    if (mask instanceof L.PDFArray) return null; // colour-key masking needs the exact colours
    const w = numOf(L, ctx, d.get(N('Width'))), h = numOf(L, ctx, d.get(N('Height')));
    if (!(w > 0 && h > 0) || w * h > 60e6) return null;
    const bpc = numOf(L, ctx, d.get(N('BitsPerComponent')));
    // colour space
    let csObj = d.get(N('ColorSpace'));
    let cs = ctx.lookup(csObj) || csObj;
    let comps = 0;
    const csName = nameOf(cs);
    if (csName === 'DeviceRGB' || csName === 'CalRGB') comps = 3;
    else if (csName === 'DeviceGray' || csName === 'CalGray') comps = 1;
    else if (cs instanceof L.PDFArray) {
      const fam = nameOf(ctx.lookup(cs.get(0)) || cs.get(0));
      if (fam === 'ICCBased') {
        const icc = ctx.lookup(cs.get(1));
        const n = icc && icc.dict ? numOf(L, ctx, icc.dict.get(N('N'))) : 0;
        if (n === 1 || n === 3) comps = n;
      } else if (fam === 'CalRGB') comps = 3;
      else if (fam === 'CalGray') comps = 1;
    }
    if (!comps) return null; // CMYK, Lab, Indexed, Separation… left as they are
    const filters = filtersOf(L, ctx, d);
    const raw = stream.contents;
    if (filters.length === 1 && filters[0] === 'DCTDecode') {
      const nc = jpegComponents(raw);
      if (nc !== comps) return null;
      if (typeof createImageBitmap === 'undefined') return null;
      let bmp;
      try { bmp = await createImageBitmap(new Blob([raw], { type: 'image/jpeg' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' }); } catch (e) { return null; }
      if (bmp.width !== w || bmp.height !== h) { bmp.close && bmp.close(); return null; } // EXIF-rotated, or a mismatch
      return { w, h, comps, cs: csObj, source: bmp, jpeg: true };
    }
    if (bpc !== 8) return null;
    let data;
    if (!filters.length) data = raw;
    else if (filters.length === 1 && filters[0] === 'FlateDecode') {
      try { data = await inflate(raw); } catch (e) { return null; }
      const parm = parmsOf(L, ctx, d)[0];
      const pred = predictorOf(L, ctx, parm);
      if (pred >= 10) {
        const cols = numOf(L, ctx, parm.get(N('Columns'))) || 1, colors = numOf(L, ctx, parm.get(N('Colors'))) || 1, pb = numOf(L, ctx, parm.get(N('BitsPerComponent'))) || 8;
        if (cols !== w || colors !== comps || pb !== 8) return null;
        data = unpredictPng(data, colors, pb, cols);
      } else if (pred !== 1) return null;
    } else return null;
    if (data.length < w * h * comps) return null;
    const px = new Uint8ClampedArray(w * h * 4);
    for (let i = 0, j = 0, n = w * h; i < n; i++, j += comps) {
      const o = i * 4;
      if (comps === 3) { px[o] = data[j]; px[o + 1] = data[j + 1]; px[o + 2] = data[j + 2]; }
      else { px[o] = px[o + 1] = px[o + 2] = data[j]; }
      px[o + 3] = 255;
    }
    return { w, h, comps, cs: csObj, pixels: px, jpeg: false };
  }

  // few distinct colours → a diagram, chart or screenshot: keep it lossless
  function looksLikeGraphic(px, w, h) {
    const seen = new Set();
    const n = w * h, step = Math.max(1, Math.floor(n / 40000));
    for (let i = 0; i < n; i += step) {
      const o = i * 4;
      seen.add((px[o] << 16) | (px[o + 1] << 8) | px[o + 2]);
      if (seen.size > 1500) return false;
    }
    return true;
  }

  function canvas(w, h) {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
  }
  async function toBlob(c, type, q) {
    if (c.convertToBlob) return c.convertToBlob({ type, quality: q });
    return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('Could not encode a picture')), type, q));
  }
  async function sourceFor(img) {
    if (img.source) return img.source;
    const c = canvas(img.w, img.h);
    c.getContext('2d').putImageData(new ImageData(img.pixels, img.w, img.h), 0, 0);
    return c;
  }
  // scale with good filtering; returns a canvas of nw x nh
  async function drawScaled(src, w, h, nw, nh) {
    let s = src;
    if ((nw !== w || nh !== h) && typeof createImageBitmap !== 'undefined') {
      try { s = await createImageBitmap(src, { resizeWidth: nw, resizeHeight: nh, resizeQuality: 'high' }); } catch (e) { s = src; }
    }
    const c = canvas(nw, nh), g = c.getContext('2d');
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.fillStyle = '#fff'; g.fillRect(0, 0, nw, nh);
    g.drawImage(s, 0, 0, nw, nh);
    if (s !== src && s.close) s.close();
    return c;
  }
  async function encodeLossless(c, nw, nh, comps) {
    const px = c.getContext('2d').getImageData(0, 0, nw, nh).data;
    const out = new Uint8Array(nw * nh * comps);
    for (let i = 0, j = 0, n = nw * nh; i < n; i++, j += comps) {
      const o = i * 4;
      if (comps === 3) { out[j] = px[o]; out[j + 1] = px[o + 1]; out[j + 2] = px[o + 2]; } else out[j] = px[o];
    }
    return deflate(out);
  }

  async function shrinkImages(L, E, doc, set, report, progress) {
    const ctx = doc.context, N = (k) => L.PDFName.of(k);
    const uses = imageUses(L, E, doc);
    const ppi = Math.max(36, set.ppi || 150), q = Math.min(0.95, Math.max(0.3, set.quality || 0.75));
    const todo = [];
    for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
      if (!(obj instanceof L.PDFRawStream)) continue;
      if (nameOf(obj.dict.get(N('Subtype'))) !== 'Image') continue;
      report.images++;
      const u = uses.get(ref.toString());
      if (!u) continue; // not drawn anywhere we could follow
      if (obj.contents.length < 6000) continue;
      todo.push([ref, obj, u]);
    }
    let i = 0;
    for (const [ref, obj, u] of todo) {
      i++;
      if (progress && (i === 1 || i % 3 === 0)) progress('Shrinking pictures ' + i + ' of ' + todo.length);
      await tick();
      let img;
      try { img = await readImage(L, ctx, obj); } catch (e) { img = null; }
      if (!img) { report.skipped++; continue; }
      try {
        const sx = (u.w / 72) * ppi / img.w, sy = (u.h / 72) * ppi / img.h;
        let s = Math.max(sx, sy);
        if (s > 0.85) s = 1;
        const nw = Math.max(1, Math.round(img.w * s)), nh = Math.max(1, Math.round(img.h * s));
        const scaled = nw !== img.w || nh !== img.h;
        // a JPEG at its own size is only worth redoing if it was saved at a very high quality
        if (!scaled && img.jpeg && obj.contents.length < img.w * img.h * img.comps * 0.25) { if (img.source.close) img.source.close(); continue; }
        // the soft mask (transparency) follows the picture when /Matte says it must match its size
        const smRef = obj.dict.get(N('SMask'));
        const sm = smRef instanceof L.PDFRef ? ctx.lookup(smRef) : null;
        let newMask = null;
        if (sm instanceof L.PDFRawStream && scaled) {
          const md = sm.dict;
          const mustMatch = !!md.get(N('Matte'));
          const mImg = await readImage(L, ctx, sm);
          if (mImg && mImg.comps === 1 && (mustMatch || (mImg.w > nw * 1.2 && mImg.h > nh * 1.2))) {
            const mw = mustMatch ? nw : Math.max(1, Math.round(mImg.w * nw / img.w)), mh = mustMatch ? nh : Math.max(1, Math.round(mImg.h * nh / img.h));
            const mc = await drawScaled(await sourceFor(mImg), mImg.w, mImg.h, mw, mh);
            newMask = { bytes: await encodeLossless(mc, mw, mh, 1), w: mw, h: mh };
          } else if (mustMatch) { if (img.source && img.source.close) img.source.close(); report.skipped++; continue; }
        }
        const src = await sourceFor(img);
        const c = await drawScaled(src, img.w, img.h, nw, nh);
        if (img.source && img.source.close) img.source.close();
        let bytes, jpeg;
        const graphic = !img.jpeg && img.pixels && looksLikeGraphic(img.pixels, img.w, img.h);
        if (graphic) { bytes = await encodeLossless(c, nw, nh, img.comps); jpeg = false; }
        else { bytes = new Uint8Array(await (await toBlob(c, 'image/jpeg', q)).arrayBuffer()); jpeg = true; }
        const before = obj.contents.length + (newMask ? sm.contents.length : 0);
        const after = bytes.length + (newMask ? newMask.bytes.length : 0);
        if (after > before * 0.9) continue; // not worth it
        const d = obj.dict.clone(ctx);
        d.set(N('Width'), L.PDFNumber.of(nw)); d.set(N('Height'), L.PDFNumber.of(nh));
        d.set(N('BitsPerComponent'), L.PDFNumber.of(8));
        d.set(N('Filter'), N(jpeg ? 'DCTDecode' : 'FlateDecode'));
        d.delete(N('DecodeParms')); d.delete(N('Length')); d.delete(N('Decode'));
        // canvas JPEGs are always three-channel
        if (jpeg && img.comps === 1) d.set(N('ColorSpace'), N('DeviceRGB'));
        ctx.assign(ref, L.PDFRawStream.of(d, bytes));
        if (newMask) {
          const md = sm.dict.clone(ctx);
          md.set(N('Width'), L.PDFNumber.of(newMask.w)); md.set(N('Height'), L.PDFNumber.of(newMask.h));
          md.set(N('Filter'), N('FlateDecode')); md.delete(N('DecodeParms')); md.delete(N('Length')); md.delete(N('Decode'));
          ctx.assign(smRef, L.PDFRawStream.of(md, newMask.bytes));
        }
        report.imagesReduced++;
        report.imageBytesSaved += before - after;
      } catch (e) { report.skipped++; }
    }
  }

  /* ---------- streams stored uncompressed or in old encodings ---------- */
  const PLAIN = new Set(['FlateDecode', 'LZWDecode', 'ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode']);
  async function recompressStreams(L, doc, report, progress) {
    const ctx = doc.context, N = (k) => L.PDFName.of(k);
    let n = 0;
    for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
      if (!(obj instanceof L.PDFRawStream)) continue;
      const d = obj.dict;
      const type = nameOf(d.get(N('Type')));
      if (type === 'Metadata' || type === 'XRef' || type === 'ObjStm') continue; // XMP stays readable
      if (nameOf(d.get(N('Subtype'))) === 'Image' && filtersOf(L, ctx, d).some(f => !PLAIN.has(f))) continue;
      const filters = filtersOf(L, ctx, d);
      if (!filters.every(f => PLAIN.has(f))) continue;
      const parms = parmsOf(L, ctx, d);
      if (parms.some(p => predictorOf(L, ctx, p) > 1)) continue;
      if (obj.contents.length < 64) continue;
      if (++n % 40 === 0) { if (progress) progress('Repacking'); await tick(); }
      let plain;
      try {
        if (!filters.length) plain = obj.contents;
        else if (filters.length === 1 && filters[0] === 'FlateDecode') plain = await inflate(obj.contents);
        else plain = L.decodePDFRawStream(obj).decode();
      } catch (e) { continue; }
      let packed;
      try { packed = await deflate(plain); } catch (e) { continue; }
      // already-deflated data is only replaced when the gain is real
      const need = filters.length === 1 && filters[0] === 'FlateDecode' ? 0.97 : 1;
      if (packed.length >= obj.contents.length * need) continue;
      const nd = d.clone(ctx);
      nd.set(N('Filter'), N('FlateDecode')); nd.delete(N('DecodeParms')); nd.delete(N('Length'));
      report.streamBytesSaved += obj.contents.length - packed.length;
      report.streams++;
      ctx.assign(ref, L.PDFRawStream.of(nd, packed));
    }
  }

  /* ---------- the same data stored more than once ---------- */
  function fnv(bytes) {
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function dictKey(L, d) {
    const parts = [];
    for (const [k, v] of d.entries()) { const ks = k.toString(); if (ks !== '/Length') parts.push(ks + ' ' + v.toString()); }
    return parts.sort().join(' ');
  }
  function sameBytes(a, b) { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; }
  const DEDUPE_DICTS = new Set(['Font', 'FontDescriptor', 'ExtGState', 'Encoding']);
  function dedupe(L, doc, report) {
    const ctx = doc.context;
    const groups = new Map(), alias = new Map();
    for (let pass = 0; pass < 3; pass++) {
      // repeat so that fonts whose files were merged can then be merged too
      groups.clear(); let found = 0;
      for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
        if (alias.has(ref.toString())) continue;
        const isStream = obj instanceof L.PDFRawStream;
        const d = isStream ? obj.dict : obj;
        if (!(d instanceof L.PDFDict)) continue;
        const t = nameOf(d.get(L.PDFName.of('Type')));
        // plain dictionaries only when they are shared resources (fonts and their parts), never pages, fields or outline items
        if (!isStream && !(pass > 0 && DEDUPE_DICTS.has(t))) continue;
        if (isStream && (d.get(L.PDFName.of('Parent')) || d.get(L.PDFName.of('P')))) continue;
        const key = dictKey(L, d) + '|' + (isStream ? obj.contents.length + ':' + fnv(obj.contents) : '');
        const list = groups.get(key);
        if (!list) { groups.set(key, [[ref, obj]]); continue; }
        const twin = list.find(([, o]) => !isStream || sameBytes(o.contents, obj.contents));
        if (twin) { alias.set(ref.toString(), twin[0]); found++; } else list.push([ref, obj]);
      }
      if (!found) break;
      rewriteRefs(L, ctx, alias);
    }
    for (const k of alias.keys()) {
      const [n, g] = k.split(' ');
      ctx.delete(L.PDFRef.of(+n, +g));
    }
    report.duplicates = alias.size;
  }
  function rewriteRefs(L, ctx, alias) {
    const fix = (v) => (v instanceof L.PDFRef && alias.has(v.toString())) ? alias.get(v.toString()) : null;
    const walk = (o, seen) => {
      if (o instanceof L.PDFDict) {
        for (const [k, v] of o.entries()) { const r = fix(v); if (r) o.set(k, r); else if (!(v instanceof L.PDFRef)) walk(v, seen); }
      } else if (o instanceof L.PDFArray) {
        for (let i = 0; i < o.size(); i++) { const v = o.get(i); const r = fix(v); if (r) o.set(i, r); else if (!(v instanceof L.PDFRef)) walk(v, seen); }
      } else if (o && o.dict instanceof L.PDFDict) walk(o.dict, seen);
    };
    for (const [, obj] of ctx.enumerateIndirectObjects()) walk(obj);
    const ti = ctx.trailerInfo;
    for (const k of ['Root', 'Info']) { const r = fix(ti[k]); if (r) ti[k] = r; }
  }

  /* ---------- hidden extras ---------- */
  function cleanup(L, doc, report) {
    const ctx = doc.context, N = (k) => L.PDFName.of(k);
    let n = 0;
    for (const [, obj] of ctx.enumerateIndirectObjects()) {
      const d = obj instanceof L.PDFDict ? obj : (obj && obj.dict instanceof L.PDFDict ? obj.dict : null);
      if (!d) continue;
      if (d.has(N('PieceInfo'))) { d.delete(N('PieceInfo')); n++; }
      if (nameOf(d.get(N('Type'))) === 'Page' && d.has(N('Thumb'))) { d.delete(N('Thumb')); n++; }
    }
    report.extrasRemoved = n;
  }

  async function compress(env, bytes, opts) {
    const { L, E } = env;
    opts = opts || {};
    const progress = env.onProgress || null;
    const report = { before: bytes.length, after: bytes.length, images: 0, imagesReduced: 0, imageBytesSaved: 0, skipped: 0, streams: 0, streamBytesSaved: 0, duplicates: 0, extrasRemoved: 0, unchanged: false };
    const doc = await L.PDFDocument.load(bytes, { updateMetadata: false });
    if (opts.images) await shrinkImages(L, E, doc, opts.images, report, progress);
    cleanup(L, doc, report);
    if (progress) progress('Repacking');
    await recompressStreams(L, doc, report, progress);
    dedupe(L, doc, report);
    if (E.collectGarbage) report.garbage = E.collectGarbage(L, doc);
    if (progress) progress('Writing the file');
    await tick();
    const out = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false });
    if (out.length >= bytes.length && !opts.keepIfLarger) { report.unchanged = true; return { bytes, report }; }
    report.after = out.length;
    return { bytes: out, report };
  }

  const PRESETS = {
    lossless: { label: 'Same quality', images: false },
    balanced: { label: 'Balanced', images: { ppi: 150, quality: 0.8 } },
    small: { label: 'Smallest', images: { ppi: 100, quality: 0.65 } }
  };

  const api = { compress, dedupe, imageUses, unpredictPng, jpegComponents, PRESETS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PDFCompress = api;
})(typeof self !== 'undefined' ? self : this);
