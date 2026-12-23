// 拾帧 · fMP4 → 标准交织 MP4（fast-start）重封装器
// 纯 ES Module，无 DOM 或 Node 专属依赖：offscreen 与 Node 测试共用。
// 把 mux.js 输出的 fragmented MP4（ftyp + moov + 巨型 moof/mdat）转换为标准 MP4：
//   ftyp + moov (含完整 stts / ctts / stss / stsc / stsz / stco|co64 + edts/elst) + mdat
// 并将音视频按时间交织成小 chunk，让本地播放器与浏览器能够瞬时精准拖动进度条。

const DEFAULT_MOVIE_TIMESCALE = 90000;
const CHUNK_TARGET_SECONDS = 0.5;
const VIDEO_CHUNK_MAX_SECONDS = 1.0;
const UINT32_MAX = 0xffffffff;
const INT32_MAX = 0x7fffffff;
const MEDIA_HEADER_BOXES = new Set(['vmhd', 'smhd', 'nmhd', 'hmhd', 'sthd']);
const DEFAULT_MATRIX = new Uint8Array([
  0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00,
]);

// ---------------------------------------------------------------------------
// 二进制读写辅助
// ---------------------------------------------------------------------------

function makeView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readFourCC(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function writeFourCC(bytes, offset, type) {
  for (let i = 0; i < 4; i += 1) {
    bytes[offset + i] = type.charCodeAt(i) & 0xff;
  }
}

function writeUint64(view, offset, value) {
  const big = typeof value === 'bigint' ? value : BigInt(Math.max(0, Math.round(value)));
  view.setBigUint64(offset, big, false);
}

function writeInt64(view, offset, value) {
  const big = typeof value === 'bigint' ? value : BigInt(Math.round(value));
  view.setBigInt64(offset, big, false);
}

function concatUint8(arrays) {
  let total = 0;
  for (const arr of arrays) total += arr.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const arr of arrays) {
    out.set(arr, pos);
    pos += arr.byteLength;
  }
  return out;
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new Error('不支持的二进制输入类型');
}

function box(type, ...payloads) {
  let bodyLength = 0;
  for (const payload of payloads) {
    if (payload) bodyLength += payload.byteLength;
  }
  const total = 8 + bodyLength;
  if (total <= UINT32_MAX) {
    const out = new Uint8Array(total);
    const view = makeView(out);
    view.setUint32(0, total, false);
    writeFourCC(out, 4, type);
    let pos = 8;
    for (const payload of payloads) {
      if (!payload || !payload.byteLength) continue;
      out.set(payload, pos);
      pos += payload.byteLength;
    }
    return out;
  }
  const out = new Uint8Array(16 + bodyLength);
  const view = makeView(out);
  view.setUint32(0, 1, false);
  writeFourCC(out, 4, type);
  writeUint64(view, 8, BigInt(16) + BigInt(bodyLength));
  let pos = 16;
  for (const payload of payloads) {
    if (!payload || !payload.byteLength) continue;
    out.set(payload, pos);
    pos += payload.byteLength;
  }
  return out;
}

function fullBox(type, version, flags, ...payloads) {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return box(type, header, ...payloads);
}

// ---------------------------------------------------------------------------
// MP4 Box 解析
// ---------------------------------------------------------------------------

function readBoxes(bytes, start = 0, end = bytes.byteLength, { strict = false } = {}) {
  const view = makeView(bytes);
  const boxes = [];
  let pos = start;
  while (pos < end) {
    if (pos + 8 > end) {
      if (strict) throw new Error('box 头跨缓冲区截断');
      break;
    }
    let size = view.getUint32(pos, false);
    const type = readFourCC(bytes, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) {
        if (strict) throw new Error('64 位扩展 box 头截断');
        break;
      }
      const bigSize = view.getBigUint64(pos + 8, false);
      size = Number(bigSize);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (!Number.isFinite(size) || size < headerSize || pos + size > end) {
      if (strict) throw new Error(`box ${type} 长度异常或跨分片截断`);
      break;
    }
    boxes.push({
      type,
      offset: pos,
      size,
      headerSize,
      dataStart: pos + headerSize,
      end: pos + size,
    });
    pos += size;
  }
  return boxes;
}

function collectTopLevelBoxes(parts) {
  const normalized = [];
  for (const raw of parts) {
    const arr = toUint8Array(raw);
    if (arr.byteLength > 0) normalized.push(arr);
  }
  if (!normalized.length) {
    throw new Error('fMP4 输入为空');
  }

  // 先尝试按原 part 列表零拷贝扫描；若任何 box 或 moof/mdat 对跨了 part 边界，再拼接后重扫。
  const perPart = [];
  let needsConcat = false;
  for (const buf of normalized) {
    let boxes;
    try {
      boxes = readBoxes(buf, 0, buf.byteLength, { strict: true });
    } catch {
      needsConcat = true;
      break;
    }
    let pendingMoof = false;
    for (const b of boxes) {
      if (b.type === 'moof') pendingMoof = true;
      else if (b.type === 'mdat') pendingMoof = false;
    }
    if (pendingMoof) {
      needsConcat = true;
      break;
    }
    for (const b of boxes) {
      perPart.push({ buf, box: b });
    }
  }

  if (!needsConcat) return perPart;

  const merged = concatUint8(normalized);
  const boxes = readBoxes(merged, 0, merged.byteLength, { strict: false });
  return boxes.map((b) => ({ buf: merged, box: b }));
}

function parseMvhd(buf, b) {
  const view = makeView(buf);
  const version = buf[b.dataStart];
  const timescaleOffset = b.dataStart + (version === 1 ? 20 : 12);
  if (timescaleOffset + 4 > b.end) return DEFAULT_MOVIE_TIMESCALE;
  const timescale = view.getUint32(timescaleOffset, false);
  return timescale > 0 ? timescale : DEFAULT_MOVIE_TIMESCALE;
}

function parseTrexMap(buf, mvexBox) {
  const map = new Map();
  const children = readBoxes(buf, mvexBox.dataStart, mvexBox.end);
  for (const child of children) {
    if (child.type !== 'trex' || child.end - child.dataStart < 24) continue;
    const view = makeView(buf);
    const p = child.dataStart + 4;
    const trackId = view.getUint32(p, false);
    map.set(trackId, {
      defaultSampleDescriptionIndex: view.getUint32(p + 4, false),
      defaultSampleDuration: view.getUint32(p + 8, false),
      defaultSampleSize: view.getUint32(p + 12, false),
      defaultSampleFlags: view.getUint32(p + 16, false),
    });
  }
  return map;
}

function parseTkhd(buf, b) {
  const view = makeView(buf);
  const version = buf[b.dataStart];
  const flags = (buf[b.dataStart + 1] << 16) | (buf[b.dataStart + 2] << 8) | buf[b.dataStart + 3];
  const isV1 = version === 1;
  const trackIdOffset = b.dataStart + (isV1 ? 20 : 12);
  const layerOffset = b.dataStart + (isV1 ? 44 : 32);
  const altGroupOffset = layerOffset + 2;
  const volumeOffset = altGroupOffset + 2;
  const matrixOffset = volumeOffset + 4;
  const widthOffset = matrixOffset + 36;
  const heightOffset = widthOffset + 4;

  if (heightOffset + 4 > b.end) {
    throw new Error('tkhd box 长度不足');
  }

  return {
    version,
    flags,
    trackId: view.getUint32(trackIdOffset, false),
    layer: view.getUint16(layerOffset, false),
    alternateGroup: view.getUint16(altGroupOffset, false),
    volume: view.getUint16(volumeOffset, false),
    matrix: buf.slice(matrixOffset, matrixOffset + 36),
    width: view.getUint32(widthOffset, false),
    height: view.getUint32(heightOffset, false),
  };
}

function parseMdhd(buf, b) {
  const view = makeView(buf);
  const version = buf[b.dataStart];
  const isV1 = version === 1;
  const timescaleOffset = b.dataStart + (isV1 ? 20 : 12);
  const languageOffset = b.dataStart + (isV1 ? 32 : 20);
  if (timescaleOffset + 4 > b.end) {
    throw new Error('mdhd box 长度不足');
  }
  const timescale = view.getUint32(timescaleOffset, false);
  const language = languageOffset + 2 <= b.end ? view.getUint16(languageOffset, false) : 0x55c4;
  return { version, timescale, language };
}

function parseMoov(buf, moovBox) {
  const children = readBoxes(buf, moovBox.dataStart, moovBox.end);
  const mvhdBox = children.find((c) => c.type === 'mvhd');
  const movieTimescale = mvhdBox ? parseMvhd(buf, mvhdBox) : DEFAULT_MOVIE_TIMESCALE;

  const mvexBox = children.find((c) => c.type === 'mvex');
  const trexByTrackId = mvexBox ? parseTrexMap(buf, mvexBox) : new Map();

  const tracks = [];
  const trackById = new Map();

  for (const child of children) {
    if (child.type !== 'trak') continue;
    const tc = readBoxes(buf, child.dataStart, child.end);
    const tkhdBox = tc.find((c) => c.type === 'tkhd');
    const mdiaBox = tc.find((c) => c.type === 'mdia');
    if (!tkhdBox || !mdiaBox) continue;

    const tkhd = parseTkhd(buf, tkhdBox);
    const mc = readBoxes(buf, mdiaBox.dataStart, mdiaBox.end);
    const mdhdBox = mc.find((c) => c.type === 'mdhd');
    const hdlrBox = mc.find((c) => c.type === 'hdlr');
    const minfBox = mc.find((c) => c.type === 'minf');
    if (!mdhdBox || !hdlrBox || !minfBox) continue;

    const mdhd = parseMdhd(buf, mdhdBox);
    const handlerType = hdlrBox.dataStart + 12 <= hdlrBox.end
      ? readFourCC(buf, hdlrBox.dataStart + 8)
      : 'vide';
    const hdlrBytes = buf.slice(hdlrBox.offset, hdlrBox.end);

    const mic = readBoxes(buf, minfBox.dataStart, minfBox.end);
    const mediaHeaderBox = mic.find((c) => MEDIA_HEADER_BOXES.has(c.type));
    const dinfBox = mic.find((c) => c.type === 'dinf');
    const stblBox = mic.find((c) => c.type === 'stbl');
    if (!stblBox) continue;

    const sc = readBoxes(buf, stblBox.dataStart, stblBox.end);
    const stsdBox = sc.find((c) => c.type === 'stsd');
    if (!stsdBox) continue;

    const track = {
      sourceTrackId: tkhd.trackId,
      handlerType,
      tkhd,
      timescale: mdhd.timescale,
      language: mdhd.language,
      hdlrBytes,
      mediaHeaderBytes: mediaHeaderBox ? buf.slice(mediaHeaderBox.offset, mediaHeaderBox.end) : null,
      dinfBytes: dinfBox ? buf.slice(dinfBox.offset, dinfBox.end) : buildDefaultDinf(),
      stsdBytes: buf.slice(stsdBox.offset, stsdBox.end),
      samples: [],
      firstDts: null,
      runningDts: 0,
    };
    tracks.push(track);
    trackById.set(track.sourceTrackId, track);
  }

  return { movieTimescale, trexByTrackId, tracks, trackById };
}

function parseTfhd(buf, b) {
  const view = makeView(buf);
  let p = b.dataStart;
  const flags = (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3];
  p += 4;
  const trackId = view.getUint32(p, false);
  p += 4;

  let baseDataOffset = null;
  let sampleDescriptionIndex = null;
  let defaultSampleDuration = null;
  let defaultSampleSize = null;
  let defaultSampleFlags = null;

  if (flags & 0x000001) {
    baseDataOffset = Number(view.getBigUint64(p, false));
    p += 8;
  }
  if (flags & 0x000002) {
    sampleDescriptionIndex = view.getUint32(p, false);
    p += 4;
  }
  if (flags & 0x000008) {
    defaultSampleDuration = view.getUint32(p, false);
    p += 4;
  }
  if (flags & 0x000010) {
    defaultSampleSize = view.getUint32(p, false);
    p += 4;
  }
  if (flags & 0x000020) {
    defaultSampleFlags = view.getUint32(p, false);
  }

  return {
    flags,
    trackId,
    baseDataOffset,
    sampleDescriptionIndex,
    defaultSampleDuration,
    defaultSampleSize,
    defaultSampleFlags,
  };
}

function parseTfdt(buf, b) {
  const view = makeView(buf);
  const version = buf[b.dataStart];
  if (version === 1) {
    return Number(view.getBigUint64(b.dataStart + 4, false));
  }
  return view.getUint32(b.dataStart + 4, false);
}

function parseFragment(moofEntry, mdatEntry, movie) {
  const moofBuf = moofEntry.buf;
  const moofBox = moofEntry.box;
  const mdatBuf = mdatEntry.buf;
  const mdatBox = mdatEntry.box;

  if (moofBuf !== mdatBuf) {
    throw new Error('moof 与对应的 mdat 不在同一缓冲区');
  }

  const moofChildren = readBoxes(moofBuf, moofBox.dataStart, moofBox.end);
  const view = makeView(moofBuf);

  for (const child of moofChildren) {
    if (child.type !== 'traf') continue;
    const tfc = readBoxes(moofBuf, child.dataStart, child.end);
    const tfhdBox = tfc.find((c) => c.type === 'tfhd');
    if (!tfhdBox) continue;

    const tfhd = parseTfhd(moofBuf, tfhdBox);
    const track = movie.trackById.get(tfhd.trackId);
    if (!track) continue;

    const trex = movie.trexByTrackId.get(tfhd.trackId) || {
      defaultSampleDescriptionIndex: 1,
      defaultSampleDuration: 0,
      defaultSampleSize: 0,
      defaultSampleFlags: 0,
    };

    const tfdtBox = tfc.find((c) => c.type === 'tfdt');
    const tfdt = tfdtBox ? parseTfdt(moofBuf, tfdtBox) : null;

    const baseOffset = tfhd.baseDataOffset != null ? tfhd.baseDataOffset : moofBox.offset;
    const truns = tfc.filter((c) => c.type === 'trun');
    let cursor = mdatBox.dataStart;
    let tfdtApplied = false;

    for (let trunIndex = 0; trunIndex < truns.length; trunIndex += 1) {
      const trun = truns[trunIndex];
      let p = trun.dataStart;
      const version = moofBuf[p];
      const flags = (moofBuf[p + 1] << 16) | (moofBuf[p + 2] << 8) | moofBuf[p + 3];
      p += 4;
      const sampleCount = view.getUint32(p, false);
      p += 4;

      if (flags & 0x000001) {
        const dataOffset = view.getInt32(p, false);
        p += 4;
        cursor = baseOffset + dataOffset;
      } else if (trunIndex === 0) {
        cursor = mdatBox.dataStart;
      }

      let firstSampleFlags = null;
      if (flags & 0x000004) {
        firstSampleFlags = view.getUint32(p, false);
        p += 4;
      }

      if (!tfdtApplied) {
        tfdtApplied = true;
        if (track.firstDts == null) {
          track.firstDts = tfdt != null ? tfdt : 0;
          track.runningDts = track.firstDts;
        } else if (tfdt != null && track.samples.length > 0 && tfdt > track.runningDts) {
          // 如果相邻片段之间存在时间空隙，用上一帧 duration 填平空隙保持 DTS 连续。
          track.samples[track.samples.length - 1].duration += tfdt - track.runningDts;
          track.runningDts = tfdt;
        }
      }

      const hasDur = Boolean(flags & 0x000100);
      const hasSize = Boolean(flags & 0x000200);
      const hasFlags = Boolean(flags & 0x000400);
      const hasCto = Boolean(flags & 0x000800);

      for (let i = 0; i < sampleCount; i += 1) {
        let duration;
        if (hasDur) {
          duration = view.getUint32(p, false);
          p += 4;
        } else {
          duration = tfhd.defaultSampleDuration != null
            ? tfhd.defaultSampleDuration
            : trex.defaultSampleDuration;
        }

        let size;
        if (hasSize) {
          size = view.getUint32(p, false);
          p += 4;
        } else {
          size = tfhd.defaultSampleSize != null
            ? tfhd.defaultSampleSize
            : trex.defaultSampleSize;
        }

        let sampleFlags;
        if (hasFlags) {
          sampleFlags = view.getUint32(p, false);
          p += 4;
        } else if (i === 0 && firstSampleFlags != null) {
          sampleFlags = firstSampleFlags;
        } else if (tfhd.defaultSampleFlags != null) {
          sampleFlags = tfhd.defaultSampleFlags;
        } else {
          sampleFlags = trex.defaultSampleFlags;
        }

        let cto = 0;
        if (hasCto) {
          if (version !== 0) {
            cto = view.getInt32(p, false);
          } else {
            const raw = view.getUint32(p, false);
            cto = raw > INT32_MAX ? raw - 0x100000000 : raw;
          }
          p += 4;
        }

        if (cursor < mdatBox.dataStart || cursor + size > mdatBox.end) {
          throw new Error(`样本偏移越界（track ${tfhd.trackId}, sample ${i}: ${cursor}+${size} 不在 [${mdatBox.dataStart}, ${mdatBox.end}]）`);
        }

        const isSync = (sampleFlags & 0x00010000) === 0;
        track.samples.push({
          buf: mdatBuf,
          offset: cursor,
          size,
          duration,
          cto,
          dts: track.runningDts,
          isSync,
        });

        cursor += size;
        track.runningDts += duration;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 标准 MP4 Box 生成
// ---------------------------------------------------------------------------

function buildDefaultDinf() {
  const url = fullBox('url ', 0, 1);
  const drefBody = new Uint8Array(4 + url.byteLength);
  makeView(drefBody).setUint32(0, 1, false);
  drefBody.set(url, 4);
  return box('dinf', fullBox('dref', 0, 0, drefBody));
}

function buildFtyp() {
  const payload = new Uint8Array(24);
  writeFourCC(payload, 0, 'isom');
  makeView(payload).setUint32(4, 0x00000200, false);
  writeFourCC(payload, 8, 'isom');
  writeFourCC(payload, 12, 'iso2');
  writeFourCC(payload, 16, 'avc1');
  writeFourCC(payload, 20, 'mp41');
  return box('ftyp', payload);
}

function buildMvhd(timescale, duration, nextTrackId) {
  const useV1 = duration > UINT32_MAX;
  if (useV1) {
    const body = new Uint8Array(108);
    const view = makeView(body);
    // creation_time (8), modification_time (8) = 0
    view.setUint32(16, timescale, false);
    writeUint64(view, 20, duration);
    view.setUint32(28, 0x00010000, false); // rate 1.0
    view.setUint16(32, 0x0100, false); // volume 1.0
    body.set(DEFAULT_MATRIX, 44);
    view.setUint32(104, nextTrackId, false);
    return fullBox('mvhd', 1, 0, body);
  }
  const body = new Uint8Array(96);
  const view = makeView(body);
  // creation_time (4), modification_time (4) = 0
  view.setUint32(8, timescale, false);
  view.setUint32(12, duration, false);
  view.setUint32(16, 0x00010000, false); // rate 1.0
  view.setUint16(20, 0x0100, false); // volume 1.0
  body.set(DEFAULT_MATRIX, 32);
  view.setUint32(92, nextTrackId, false);
  return fullBox('mvhd', 0, 0, body);
}

function buildTkhd(track) {
  const useV1 = track.tkhdDuration > UINT32_MAX;
  const volume = track.handlerType === 'soun' ? 0x0100 : 0x0000;
  const matrix = track.tkhd.matrix && track.tkhd.matrix.byteLength === 36
    ? track.tkhd.matrix
    : DEFAULT_MATRIX;
  const width = track.handlerType === 'vide' ? track.tkhd.width : 0;
  const height = track.handlerType === 'vide' ? track.tkhd.height : 0;

  if (useV1) {
    const body = new Uint8Array(92);
    const view = makeView(body);
    view.setUint32(16, track.outputTrackId, false);
    writeUint64(view, 24, track.tkhdDuration);
    view.setUint16(40, track.tkhd.layer || 0, false);
    view.setUint16(42, track.tkhd.alternateGroup || 0, false);
    view.setUint16(44, volume, false);
    body.set(matrix, 48);
    view.setUint32(84, width, false);
    view.setUint32(88, height, false);
    return fullBox('tkhd', 1, 0x000003, body);
  }

  const body = new Uint8Array(80);
  const view = makeView(body);
  view.setUint32(8, track.outputTrackId, false);
  view.setUint32(16, track.tkhdDuration, false);
  view.setUint16(28, track.tkhd.layer || 0, false);
  view.setUint16(30, track.tkhd.alternateGroup || 0, false);
  view.setUint16(32, volume, false);
  body.set(matrix, 36);
  view.setUint32(72, width, false);
  view.setUint32(76, height, false);
  return fullBox('tkhd', 0, 0x000003, body);
}

function buildEdts(entries) {
  if (!entries || !entries.length) return null;
  const useV1 = entries.some((e) => e.segmentDuration > UINT32_MAX || e.mediaTime > INT32_MAX);
  const entrySize = useV1 ? 20 : 12;
  const body = new Uint8Array(4 + entries.length * entrySize);
  const view = makeView(body);
  view.setUint32(0, entries.length, false);
  let p = 4;
  for (const entry of entries) {
    if (useV1) {
      writeUint64(view, p, entry.segmentDuration);
      writeInt64(view, p + 8, entry.mediaTime);
      view.setUint16(p + 16, 1, false); // media_rate_integer
      view.setUint16(p + 18, 0, false); // media_rate_fraction
      p += 20;
    } else {
      view.setUint32(p, entry.segmentDuration, false);
      view.setInt32(p + 4, entry.mediaTime, false);
      view.setUint16(p + 8, 1, false);
      view.setUint16(p + 10, 0, false);
      p += 12;
    }
  }
  return box('edts', fullBox('elst', useV1 ? 1 : 0, 0, body));
}

function buildMdhd(timescale, duration, language) {
  const useV1 = duration > UINT32_MAX;
  if (useV1) {
    const body = new Uint8Array(32);
    const view = makeView(body);
    view.setUint32(16, timescale, false);
    writeUint64(view, 20, duration);
    view.setUint16(28, language & 0x7fff, false);
    return fullBox('mdhd', 1, 0, body);
  }
  const body = new Uint8Array(20);
  const view = makeView(body);
  view.setUint32(8, timescale, false);
  view.setUint32(12, duration, false);
  view.setUint16(16, language & 0x7fff, false);
  return fullBox('mdhd', 0, 0, body);
}

function buildStts(samples) {
  const runs = [];
  for (const sample of samples) {
    const value = sample.duration >>> 0;
    const prev = runs.at(-1);
    if (prev && prev.value === value) prev.count += 1;
    else runs.push({ count: 1, value });
  }
  const body = new Uint8Array(4 + runs.length * 8);
  const view = makeView(body);
  view.setUint32(0, runs.length, false);
  let p = 4;
  for (const run of runs) {
    view.setUint32(p, run.count, false);
    view.setUint32(p + 4, run.value, false);
    p += 8;
  }
  return fullBox('stts', 0, 0, body);
}

function buildCtts(samples) {
  let hasNonZero = false;
  for (const sample of samples) {
    if (sample.cto !== 0) {
      hasNonZero = true;
      break;
    }
  }
  if (!hasNonZero) return null;

  const runs = [];
  for (const sample of samples) {
    const value = sample.cto >>> 0;
    const prev = runs.at(-1);
    if (prev && prev.value === value) prev.count += 1;
    else runs.push({ count: 1, value });
  }
  const body = new Uint8Array(4 + runs.length * 8);
  const view = makeView(body);
  view.setUint32(0, runs.length, false);
  let p = 4;
  for (const run of runs) {
    view.setUint32(p, run.count, false);
    view.setUint32(p + 4, run.value, false);
    p += 8;
  }
  return fullBox('ctts', 0, 0, body);
}

function buildStss(samples) {
  const syncIndices = [];
  for (let i = 0; i < samples.length; i += 1) {
    if (samples[i].isSync) syncIndices.push(i + 1);
  }
  // 全部都是关键帧时可省略 stss（ISO BMFF 默认全部为 sync）。
  if (syncIndices.length === samples.length) return null;
  if (syncIndices.length === 0) syncIndices.push(1);

  const body = new Uint8Array(4 + syncIndices.length * 4);
  const view = makeView(body);
  view.setUint32(0, syncIndices.length, false);
  let p = 4;
  for (const idx of syncIndices) {
    view.setUint32(p, idx, false);
    p += 4;
  }
  return fullBox('stss', 0, 0, body);
}

function buildStsc(chunks) {
  const runs = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const count = chunks[i].sampleCount;
    const prev = runs.at(-1);
    if (!prev || prev.samplesPerChunk !== count) {
      runs.push({ firstChunk: i + 1, samplesPerChunk: count, descIndex: 1 });
    }
  }
  const body = new Uint8Array(4 + runs.length * 12);
  const view = makeView(body);
  view.setUint32(0, runs.length, false);
  let p = 4;
  for (const run of runs) {
    view.setUint32(p, run.firstChunk, false);
    view.setUint32(p + 4, run.samplesPerChunk, false);
    view.setUint32(p + 8, run.descIndex, false);
    p += 12;
  }
  return fullBox('stsc', 0, 0, body);
}

function buildStsz(samples) {
  const body = new Uint8Array(8 + samples.length * 4);
  const view = makeView(body);
  view.setUint32(0, 0, false); // variable sample sizes
  view.setUint32(4, samples.length, false);
  let p = 8;
  for (const sample of samples) {
    view.setUint32(p, sample.size, false);
    p += 4;
  }
  return fullBox('stsz', 0, 0, body);
}

function buildStco(chunks, mdatDataStart, useCo64) {
  if (useCo64) {
    const body = new Uint8Array(4 + chunks.length * 8);
    const view = makeView(body);
    view.setUint32(0, chunks.length, false);
    let p = 4;
    const base = BigInt(mdatDataStart);
    for (const chunk of chunks) {
      writeUint64(view, p, base + BigInt(chunk.relOffset));
      p += 8;
    }
    return fullBox('co64', 0, 0, body);
  }
  const body = new Uint8Array(4 + chunks.length * 4);
  const view = makeView(body);
  view.setUint32(0, chunks.length, false);
  let p = 4;
  for (const chunk of chunks) {
    view.setUint32(p, mdatDataStart + chunk.relOffset, false);
    p += 4;
  }
  return fullBox('stco', 0, 0, body);
}

function buildMoov(movieTimescale, movieDuration, tracks, mdatDataStart, useCo64) {
  const mvhd = buildMvhd(movieTimescale, movieDuration, tracks.length + 1);
  const traks = tracks.map((track) => {
    const tkhd = buildTkhd(track);
    const edts = buildEdts(track.edtsEntries);
    const mdhd = buildMdhd(track.timescale, track.mediaDuration, track.language);
    const stblChildren = [
      track.stsdBytes,
      buildStts(track.samples),
      buildCtts(track.samples),
      track.handlerType === 'vide' ? buildStss(track.samples) : null,
      buildStsc(track.chunks),
      buildStsz(track.samples),
      buildStco(track.chunks, mdatDataStart, useCo64),
    ].filter(Boolean);
    const stbl = box('stbl', ...stblChildren);
    const minf = box('minf', track.mediaHeaderBytes, track.dinfBytes, stbl);
    const mdia = box('mdia', mdhd, track.hdlrBytes, minf);
    return edts ? box('trak', tkhd, edts, mdia) : box('trak', tkhd, mdia);
  });
  return box('moov', mvhd, ...traks);
}

function buildMdatHeader(totalPayload) {
  const total32 = 8 + totalPayload;
  if (total32 <= UINT32_MAX) {
    const header = new Uint8Array(8);
    makeView(header).setUint32(0, total32, false);
    writeFourCC(header, 4, 'mdat');
    return header;
  }
  const header = new Uint8Array(16);
  const view = makeView(header);
  view.setUint32(0, 1, false);
  writeFourCC(header, 4, 'mdat');
  writeUint64(view, 8, BigInt(16) + BigInt(totalPayload));
  return header;
}

// ---------------------------------------------------------------------------
// 轨道规范化、切片交织与主入口
// ---------------------------------------------------------------------------

function handlerOrder(handlerType) {
  if (handlerType === 'vide') return 0;
  if (handlerType === 'soun') return 1;
  return 2;
}

function buildTrackChunks(track, trackIndex) {
  const chunks = [];
  const samples = track.samples;
  const isVideo = track.handlerType === 'vide';
  const timescale = track.timescale;

  let startIdx = 0;
  let chunkDuration = 0;
  let chunkBytes = 0;

  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (i > startIdx) {
      const prev = samples[i - 1];
      const contiguous = sample.buf === prev.buf && sample.offset === prev.offset + prev.size;
      const durSec = chunkDuration / timescale;
      const shouldSplit = !contiguous
        || (isVideo
          ? (sample.isSync && durSec >= CHUNK_TARGET_SECONDS) || durSec >= VIDEO_CHUNK_MAX_SECONDS
          : durSec >= CHUNK_TARGET_SECONDS);
      if (shouldSplit) {
        const first = samples[startIdx];
        chunks.push({
          trackIndex,
          buf: first.buf,
          startOffset: first.offset,
          byteLength: chunkBytes,
          sampleCount: i - startIdx,
          sortTime: first.dts / timescale,
          relOffset: 0,
        });
        startIdx = i;
        chunkDuration = 0;
        chunkBytes = 0;
      }
    }
    chunkDuration += sample.duration;
    chunkBytes += sample.size;
  }

  if (samples.length > startIdx) {
    const first = samples[startIdx];
    chunks.push({
      trackIndex,
      buf: first.buf,
      startOffset: first.offset,
      byteLength: chunkBytes,
      sampleCount: samples.length - startIdx,
      sortTime: first.dts / timescale,
      relOffset: 0,
    });
  }

  return chunks;
}

/**
 * 将 fragmented MP4（mux.js 输出或普通 fMP4 片段列表）重封装为标准 fast-start 交织 MP4。
 * 返回 `[headerBuffer, ...chunkSlices]`，`headerBuffer` 为 `ftyp + moov + mdatHeader`，
 * 其余元素为指向原始 `mdat` 缓冲区的零拷贝 `subarray` 切片，可直接交给 `new Blob(parts)`。
 *
 * @param {Uint8Array[]} parts
 * @returns {Uint8Array[]}
 */
export function remuxFmp4ToMp4(parts) {
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new Error('没有可重封装的 fMP4 数据');
  }

  const entries = collectTopLevelBoxes(parts);
  const moovEntry = entries.find((e) => e.box.type === 'moov');
  if (!moovEntry) {
    throw new Error('fMP4 数据缺少 moov 初始化信息');
  }

  const movie = parseMoov(moovEntry.buf, moovEntry.box);

  // 按流顺序把每个 moof 与紧随其后的 mdat 配对解析（跳过 styp / sidx / free 等非媒体 box）。
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i].box.type !== 'moof') continue;
    let mdatIndex = -1;
    for (let j = i + 1; j < entries.length; j += 1) {
      if (entries[j].box.type === 'mdat') {
        mdatIndex = j;
        break;
      }
      if (entries[j].box.type === 'moof') break;
    }
    if (mdatIndex < 0) {
      throw new Error('fMP4 数据中的 moof 缺少对应的 mdat');
    }
    parseFragment(entries[i], entries[mdatIndex], movie);
    i = mdatIndex;
  }

  const activeTracks = movie.tracks.filter(
    (track) => track.samples.length > 0 && track.stsdBytes && track.timescale > 0,
  );
  if (!activeTracks.length) {
    throw new Error('fMP4 数据中没有可用的音视频轨道');
  }

  activeTracks.sort((a, b) => handlerOrder(a.handlerType) - handlerOrder(b.handlerType));

  const movieTimescale = movie.movieTimescale || DEFAULT_MOVIE_TIMESCALE;

  // 归一化 CTO（确保 ctts v0 非负）并计算各轨道最早呈现时间（用于 edts/elst 音画对齐）。
  for (let i = 0; i < activeTracks.length; i += 1) {
    const track = activeTracks[i];
    track.outputTrackId = i + 1;

    let minCto = 0;
    for (const sample of track.samples) {
      if (sample.cto < minCto) minCto = sample.cto;
    }
    const ctoShift = minCto < 0 ? -minCto : 0;
    if (ctoShift > 0) {
      for (const sample of track.samples) {
        sample.cto += ctoShift;
      }
    }

    let mediaDuration = 0;
    for (const sample of track.samples) {
      mediaDuration += sample.duration;
    }
    track.mediaDuration = Math.max(1, mediaDuration);

    const headCount = Math.min(32, track.samples.length);
    let minOrigPts = Infinity;
    for (let s = 0; s < headCount; s += 1) {
      const sample = track.samples[s];
      const origPts = sample.dts + (sample.cto - ctoShift);
      if (origPts < minOrigPts) minOrigPts = origPts;
    }
    track.minOrigPts = minOrigPts;
    track.minPtsSec = minOrigPts / track.timescale;
    track.mediaStart = Math.max(0, Math.round((minOrigPts - track.firstDts) + ctoShift));
  }

  const globalMinPtsSec = Math.min(...activeTracks.map((t) => t.minPtsSec));
  let movieDuration = 0;

  for (const track of activeTracks) {
    const delayMovieTicks = Math.max(0, Math.round((track.minPtsSec - globalMinPtsSec) * movieTimescale));
    const activeMovieTicks = Math.max(1, Math.round((track.mediaDuration / track.timescale) * movieTimescale));
    track.tkhdDuration = delayMovieTicks + activeMovieTicks;
    if (track.tkhdDuration > movieDuration) movieDuration = track.tkhdDuration;

    const edtsEntries = [];
    if (delayMovieTicks > 0) {
      edtsEntries.push({ segmentDuration: delayMovieTicks, mediaTime: -1 });
    }
    if (delayMovieTicks > 0 || track.mediaStart > 0) {
      edtsEntries.push({ segmentDuration: activeMovieTicks, mediaTime: track.mediaStart });
    }
    track.edtsEntries = edtsEntries;
  }

  // 按时间切 chunk 并交织排列，避免“整个音频在前、整个视频在后”的长距离跳转。
  const interleavedChunks = [];
  for (let i = 0; i < activeTracks.length; i += 1) {
    const trackChunks = buildTrackChunks(activeTracks[i], i);
    activeTracks[i].chunks = trackChunks;
    for (const chunk of trackChunks) {
      interleavedChunks.push(chunk);
    }
  }
  interleavedChunks.sort((a, b) => (a.sortTime - b.sortTime) || (a.trackIndex - b.trackIndex));

  let totalMdatPayload = 0;
  let maxChunkRelOffset = 0;
  for (const chunk of interleavedChunks) {
    chunk.relOffset = totalMdatPayload;
    maxChunkRelOffset = totalMdatPayload;
    totalMdatPayload += chunk.byteLength;
  }

  const ftyp = buildFtyp();
  const initialMdatHeaderSize = (8 + totalMdatPayload <= UINT32_MAX) ? 8 : 16;

  // 两次构建 moov 以获得精确的绝对 stco/co64 偏移。
  const moovPass1 = buildMoov(movieTimescale, movieDuration, activeTracks, 0, false);
  const estMdatDataStart = ftyp.byteLength + moovPass1.byteLength + initialMdatHeaderSize;
  const useCo64 = (estMdatDataStart + maxChunkRelOffset) > UINT32_MAX;

  let moov;
  let mdatHeader;
  if (!useCo64) {
    moov = buildMoov(movieTimescale, movieDuration, activeTracks, estMdatDataStart, false);
    mdatHeader = buildMdatHeader(totalMdatPayload);
  } else {
    const co64Pass1 = buildMoov(movieTimescale, movieDuration, activeTracks, 0, true);
    const co64MdatHeaderSize = 16;
    const co64MdatDataStart = ftyp.byteLength + co64Pass1.byteLength + co64MdatHeaderSize;
    moov = buildMoov(movieTimescale, movieDuration, activeTracks, co64MdatDataStart, true);
    const header = new Uint8Array(16);
    const view = makeView(header);
    view.setUint32(0, 1, false);
    writeFourCC(header, 4, 'mdat');
    writeUint64(view, 8, BigInt(16) + BigInt(totalMdatPayload));
    mdatHeader = header;
  }

  const headerBuffer = concatUint8([ftyp, moov, mdatHeader]);
  const output = [headerBuffer];
  for (const chunk of interleavedChunks) {
    output.push(chunk.buf.subarray(chunk.startOffset, chunk.startOffset + chunk.byteLength));
  }
  return output;
}
