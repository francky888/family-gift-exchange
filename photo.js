(function (global) {
  "use strict";

  // Gift photos: phone-list size, stored in a 64KB MantleDB entry. Stay well under the cap.
  const GIFT = {
    maxSide: 1000,
    minSide: 360,
    targetChars: 36000,
    hardMaxChars: 50000,
    startQuality: 0.72
  };
  // Face icons are shown at ~44–58px; keep a crisp 2–3x bitmap, small payload.
  const AVATAR = {
    maxSide: 256,
    minSide: 96,
    targetChars: 9000,
    hardMaxChars: 12000,
    startQuality: 0.7
  };

  function readJpegOrientation(buffer) {
    try {
      const v = new DataView(buffer);
      if (v.byteLength < 4 || v.getUint16(0, false) !== 0xFFD8) return 1;
      let offset = 2;
      while (offset + 4 <= v.byteLength) {
        const marker = v.getUint16(offset, false);
        offset += 2;
        if ((marker & 0xFF00) !== 0xFF00) break;
        if (marker === 0xFFDA) break;
        if (offset + 2 > v.byteLength) break;
        const len = v.getUint16(offset, false);
        if (marker === 0xFFE1 && len >= 8 && offset + 8 <= v.byteLength) {
          if (v.getUint32(offset + 2, false) === 0x45786966 && v.getUint16(offset + 6, false) === 0x0000) {
            const tiff = offset + 8;
            const little = v.getUint16(tiff, false) === 0x4949;
            const get16 = (o) => v.getUint16(o, little);
            const get32 = (o) => v.getUint32(o, little);
            if (get16(tiff + 2) !== 0x002A) return 1;
            const ifd = tiff + get32(tiff + 4);
            if (ifd + 2 > v.byteLength) return 1;
            const entries = get16(ifd);
            for (let i = 0; i < entries; i++) {
              const e = ifd + 2 + i * 12;
              if (e + 12 > v.byteLength) break;
              if (get16(e) === 0x0112) return get16(e + 8) || 1;
            }
          }
        }
        offset += len;
      }
    } catch (_) {}
    return 1;
  }

  function applyOrientation(ctx, width, height, orientation) {
    switch (orientation) {
      case 2: ctx.translate(width, 0); ctx.scale(-1, 1); break;
      case 3: ctx.translate(width, height); ctx.rotate(Math.PI); break;
      case 4: ctx.translate(0, height); ctx.scale(1, -1); break;
      case 5: ctx.rotate(0.5 * Math.PI); ctx.scale(1, -1); break;
      case 6: ctx.translate(width, 0); ctx.rotate(0.5 * Math.PI); break;
      case 7: ctx.rotate(0.5 * Math.PI); ctx.translate(width, -height); ctx.scale(-1, 1); break;
      case 8: ctx.translate(0, height); ctx.rotate(-0.5 * Math.PI); break;
      default: break;
    }
  }

  function encodeJpeg(img, srcW, srcH, side, quality, orientation, alreadyUpright) {
    const scale = Math.min(1, side / Math.max(srcW, srcH));
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));
    const swap = !alreadyUpright && orientation >= 5 && orientation <= 8;
    const canvas = document.createElement("canvas");
    canvas.width = swap ? h : w;
    canvas.height = swap ? w : h;
    const ctx = canvas.getContext("2d");
    if (!alreadyUpright && orientation && orientation !== 1) {
      applyOrientation(ctx, canvas.width, canvas.height, orientation);
    }
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL("image/jpeg", quality);
  }

  function loadViaElement(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read photo")); };
      img.src = url;
    });
  }

  async function loadImage(file) {
    let orientation = 1;
    try {
      orientation = readJpegOrientation(await file.slice(0, 128 * 1024).arrayBuffer());
    } catch (_) {}
    if (typeof createImageBitmap === "function") {
      try {
        const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
        return {
          img: bmp,
          width: bmp.width,
          height: bmp.height,
          alreadyUpright: true,
          orientation,
          close: () => { if (bmp.close) bmp.close(); }
        };
      } catch (_) {}
    }
    const img = await loadViaElement(file);
    return {
      img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      alreadyUpright: false,
      orientation,
      close: () => {}
    };
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(new Error("Could not read photo"));
      r.readAsDataURL(file);
    });
  }

  function approxDataUrlChars(file) {
    return 32 + Math.ceil(file.size * 4 / 3);
  }

  async function compressForUpload(file, kind) {
    const cfg = kind === "avatar" ? AVATAR : GIFT;
    if (!file) return null;
    if (file.size > 20 * 1024 * 1024) {
      throw new Error("Photo is too large to open (max 20MB). Pick a smaller photo.");
    }
    const loaded = await loadImage(file);
    try {
      const longEdge = Math.max(loaded.width, loaded.height);
      const type = String(file.type || "").toLowerCase();
      const isJpeg = type === "image/jpeg" || type === "image/jpg" || /\.jpe?g$/i.test(file.name || "");
      const needsOrient = !loaded.alreadyUpright && loaded.orientation && loaded.orientation !== 1;
      // Already small enough: keep the original JPEG instead of re-encoding it softer.
      if (isJpeg && !needsOrient && longEdge <= cfg.maxSide && approxDataUrlChars(file) <= cfg.targetChars) {
        const original = await fileToDataUrl(file);
        if (typeof original === "string" && original.indexOf("data:image") === 0 && original.length <= cfg.hardMaxChars) {
          return original;
        }
      }

      let side = Math.min(cfg.maxSide, longEdge);
      let quality = cfg.startQuality;
      let data = "";
      let guard = 0;
      while (guard++ < 30) {
        data = encodeJpeg(loaded.img, loaded.width, loaded.height, side, quality, loaded.orientation, loaded.alreadyUpright);
        if (data.length <= cfg.targetChars) return data;
        if (quality > 0.44) {
          quality = Math.max(0.44, quality - 0.08);
          continue;
        }
        if (side > cfg.minSide) {
          side = Math.max(cfg.minSide, Math.round(side * 0.8));
          quality = Math.min(0.62, quality + 0.06);
          continue;
        }
        if (data.length <= cfg.hardMaxChars) return data;
        break;
      }
      throw new Error(
        kind === "avatar"
          ? "That photo is still too large after resizing. Try a clearer close-up or a smaller image."
          : "That photo is still too large after resizing. Try a different photo or a smaller image."
      );
    } finally {
      loaded.close();
    }
  }

  global.GiftPhoto = {
    compressForUpload,
    GIFT,
    AVATAR
  };
})(typeof window !== "undefined" ? window : this);
