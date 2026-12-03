(function (globalScope) {
  'use strict';

  const CRC_TABLE = (function buildCrcTable() {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c >>> 0;
    }
    return table;
  })();

  const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;

  function encodeUtf8(str) {
    const text = String(str ?? '');
    if (textEncoder) return textEncoder.encode(text);
    const out = [];
    for (let i = 0; i < text.length; i++) {
      let code = text.charCodeAt(i);
      if (code < 0x80) {
        out.push(code);
      } else if (code < 0x800) {
        out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(++i);
        code = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
      } else {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function decodeUtf8(u8) {
    if (textDecoder) return textDecoder.decode(u8);
    let out = '';
    let i = 0;
    while (i < u8.length) {
      const b0 = u8[i++];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
      } else if ((b0 & 0xe0) === 0xc0) {
        const b1 = u8[i++] & 0x3f;
        out += String.fromCharCode(((b0 & 0x1f) << 6) | b1);
      } else if ((b0 & 0xf0) === 0xe0) {
        const b1 = u8[i++] & 0x3f;
        const b2 = u8[i++] & 0x3f;
        out += String.fromCharCode(((b0 & 0x0f) << 12) | (b1 << 6) | b2);
      } else {
        const b1 = u8[i++] & 0x3f;
        const b2 = u8[i++] & 0x3f;
        const b3 = u8[i++] & 0x3f;
        const cp = (((b0 & 0x07) << 18) | (b1 << 12) | (b2 << 6) | b3) - 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      }
    }
    return out;
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function getDosDateTime(date) {
    const d = date instanceof Date ? date : new Date();
    const year = Math.max(1980, d.getFullYear());
    const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
    const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
    return { dosTime, dosDate };
  }

  async function toBytesAndPart(data) {
    if (data == null) {
      const empty = new Uint8Array(0);
      return { bytes: empty, part: empty };
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      const buf = await data.arrayBuffer();
      const bytes = new Uint8Array(buf);
      return { bytes, part: data };
    }
    if (data instanceof Uint8Array) {
      return { bytes: data, part: data };
    }
    if (data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(data);
      return { bytes, part: bytes };
    }
    if (ArrayBuffer.isView(data)) {
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      return { bytes, part: bytes };
    }
    if (typeof data === 'string') {
      const bytes = encodeUtf8(data);
      return { bytes, part: bytes };
    }
    throw new TypeError('Unsupported ZIP entry data type');
  }

  /**
   * Builds a STORE (method 0) ZIP Blob from [{ name, data }].
   * Processes one Blob at a time to avoid peak RAM spikes on mobile.
   */
  async function createZipBlob(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const parts = [];
    const centralRecords = [];
    let offset = 0;
    let cdSize = 0;
    const { dosTime, dosDate } = getDosDateTime(new Date());

    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      const nameBytes = encodeUtf8(entry?.name || `file_${i}`);
      const { bytes, part } = await toBytesAndPart(entry?.data);
      const size = bytes.byteLength;
      const crc = crc32(bytes);

      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lView = new DataView(localHeader.buffer);
      lView.setUint32(0, 0x04034b50, true);
      lView.setUint16(4, 20, true);
      lView.setUint16(6, 0x0800, true); // UTF-8 filename flag
      lView.setUint16(8, 0, true); // STORE
      lView.setUint16(10, dosTime, true);
      lView.setUint16(12, dosDate, true);
      lView.setUint32(14, crc, true);
      lView.setUint32(18, size, true);
      lView.setUint32(22, size, true);
      lView.setUint16(26, nameBytes.length, true);
      lView.setUint16(28, 0, true);
      localHeader.set(nameBytes, 30);

      parts.push(localHeader);
      if (size > 0) parts.push(part);

      const cdHeader = new Uint8Array(46 + nameBytes.length);
      const cView = new DataView(cdHeader.buffer);
      cView.setUint32(0, 0x02014b50, true);
      cView.setUint16(4, 20, true);
      cView.setUint16(6, 20, true);
      cView.setUint16(8, 0x0800, true);
      cView.setUint16(10, 0, true); // STORE
      cView.setUint16(12, dosTime, true);
      cView.setUint16(14, dosDate, true);
      cView.setUint32(16, crc, true);
      cView.setUint32(20, size, true);
      cView.setUint32(24, size, true);
      cView.setUint16(28, nameBytes.length, true);
      cView.setUint16(30, 0, true);
      cView.setUint16(32, 0, true);
      cView.setUint16(34, 0, true);
      cView.setUint16(36, 0, true);
      cView.setUint32(38, 0, true);
      cView.setUint32(42, offset, true);
      cdHeader.set(nameBytes, 46);

      centralRecords.push(cdHeader);
      cdSize += cdHeader.length;
      offset += localHeader.length + size;
    }

    const eocd = new Uint8Array(22);
    const eView = new DataView(eocd.buffer);
    eView.setUint32(0, 0x06054b50, true);
    eView.setUint16(4, 0, true);
    eView.setUint16(6, 0, true);
    eView.setUint16(8, list.length, true);
    eView.setUint16(10, list.length, true);
    eView.setUint32(12, cdSize, true);
    eView.setUint32(16, offset, true);
    eView.setUint16(20, 0, true);

    for (let i = 0; i < centralRecords.length; i++) {
      parts.push(centralRecords[i]);
    }
    parts.push(eocd);

    return new Blob(parts, { type: 'application/zip' });
  }

  /**
   * Parses an uncompressed (STORE) ZIP buffer into [{ name, data: Uint8Array }].
   */
  function parseZipBuffer(arrayBuffer) {
    const bytes = arrayBuffer instanceof Uint8Array
      ? arrayBuffer
      : (ArrayBuffer.isView(arrayBuffer)
        ? new Uint8Array(arrayBuffer.buffer, arrayBuffer.byteOffset, arrayBuffer.byteLength)
        : new Uint8Array(arrayBuffer));

    if (bytes.length < 22) {
      throw new Error('Invalid ZIP buffer: too small');
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const minOffset = Math.max(0, bytes.length - 65557);
    let eocdOffset = -1;

    for (let pos = bytes.length - 22; pos >= minOffset; pos--) {
      if (view.getUint32(pos, true) === 0x06054b50) {
        const commentLen = view.getUint16(pos + 20, true);
        if (pos + 22 + commentLen === bytes.length) {
          eocdOffset = pos;
          break;
        }
      }
    }

    if (eocdOffset === -1) {
      throw new Error('Invalid ZIP buffer: EOCD not found');
    }

    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);

    if (cdOffset + cdSize > bytes.length) {
      throw new Error('Invalid ZIP buffer: Central Directory out of bounds');
    }

    const entries = [];
    let cursor = cdOffset;

    for (let i = 0; i < totalEntries; i++) {
      if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
        throw new Error('Invalid ZIP buffer: corrupt Central Directory entry');
      }

      const method = view.getUint16(cursor + 10, true);
      if (method !== 0) {
        throw new Error(`Unsupported ZIP compression method: ${method}`);
      }

      const compSize = view.getUint32(cursor + 20, true);
      const nameLen = view.getUint16(cursor + 28, true);
      const extraLen = view.getUint16(cursor + 30, true);
      const commentLen = view.getUint16(cursor + 32, true);
      const localOffset = view.getUint32(cursor + 42, true);

      const nameStart = cursor + 46;
      const name = decodeUtf8(bytes.subarray(nameStart, nameStart + nameLen));
      cursor = nameStart + nameLen + extraLen + commentLen;

      if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
        throw new Error('Invalid ZIP buffer: corrupt Local File Header');
      }

      const localNameLen = view.getUint16(localOffset + 26, true);
      const localExtraLen = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;

      if (dataStart + compSize > bytes.length) {
        throw new Error('Invalid ZIP buffer: entry data out of bounds');
      }

      if (!(name.endsWith('/') && compSize === 0)) {
        entries.push({
          name,
          data: bytes.slice(dataStart, dataStart + compSize),
        });
      }
    }

    return entries;
  }

  const ZipStore = {
    createZipBlob,
    parseZipBuffer,
    decodeUtf8,
  };

  if (typeof window !== 'undefined') {
    window.ZipStore = ZipStore;
  } else if (typeof globalScope !== 'undefined') {
    globalScope.ZipStore = ZipStore;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = ZipStore;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
