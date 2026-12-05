'use strict';

const zlib = require('node:zlib');

/**
 * Parse CSV or TSV text into an array of row objects keyed by header name.
 */
function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const firstLine = clean.split(/\r?\n/, 1)[0] || '';
  const delimiter =
    (firstLine.match(/\t/g) || []).length > (firstLine.match(/,/g) || []).length
      ? '\t'
      : (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length
        ? ';'
        : ',';

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = clean[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell !== '')) rows.push(row);

  if (rows.length < 2) return [];
  const headers = rows[0].map((h, idx) => h || `col_${idx + 1}`);
  return rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = r[idx] !== undefined ? r[idx] : '';
    });
    return obj;
  });
}

/**
 * Minimal zero-dependency ZIP reader for .xlsx files using node:zlib.
 */
function unzipEntries(buffer) {
  const entries = new Map();
  // Locate End of Central Directory record (0x06054b50)
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('File không phải định dạng .xlsx (ZIP) hợp lệ');
  }

  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);
  let ptr = centralDirOffset;
  const end = centralDirOffset + centralDirSize;

  while (ptr < end && ptr + 46 <= buffer.length) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) break;
    const compression = buffer.readUInt16LE(ptr + 10);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = buffer.readUInt32LE(ptr + 42);
    const fileName = buffer.toString('utf8', ptr + 46, ptr + 46 + nameLen);

    ptr += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buffer.length) continue;
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedData = buffer.subarray(dataStart, dataStart + compressedSize);

    if (compression === 0) {
      entries.set(fileName, compressedData);
    } else if (compression === 8) {
      entries.set(fileName, zlib.inflateRawSync(compressedData));
    }
  }
  return entries;
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function excelSerialToIsoDate(serial) {
  const num = Number(serial);
  if (!Number.isFinite(num) || num < 25000 || num > 80000) return String(serial);
  const utcDays = Math.floor(num - 25569);
  const d = new Date(utcDays * 86400 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * Parse the first worksheet of an .xlsx Buffer into an array of row objects.
 */
function parseXlsxBuffer(buffer) {
  const entries = unzipEntries(buffer);

  // Parse sharedStrings.xml if present
  const sharedStrings = [];
  const ssBuf = entries.get('xl/sharedStrings.xml');
  if (ssBuf) {
    const ssXml = ssBuf.toString('utf8');
    const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const tMatches = si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
      const text = tMatches
        .map((t) => decodeXmlEntities(t.replace(/<t\b[^>]*>|<\/t>/g, '')))
        .join('');
      sharedStrings.push(text);
    }
  }

  // Locate first sheet
  const sheetKey =
    entries.has('xl/worksheets/sheet1.xml')
      ? 'xl/worksheets/sheet1.xml'
      : Array.from(entries.keys()).find((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k));

  if (!sheetKey) {
    throw new Error('Không tìm thấy worksheet trong file .xlsx');
  }

  const sheetXml = entries.get(sheetKey).toString('utf8');
  const rowMatches = sheetXml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
  const grid = [];

  for (const rowXml of rowMatches) {
    const rowArr = [];
    const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let m;
    while ((m = cellRegex.exec(rowXml)) !== null) {
      const attrs = m[1];
      const inner = m[2];
      const refMatch = attrs.match(/\br="([A-Z]+)\d+"/);
      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : rowArr.length;
      const cellType = typeMatch ? typeMatch[1] : '';

      let val = '';
      if (cellType === 'inlineStr') {
        const tMatches = inner.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
        val = tMatches.map((t) => decodeXmlEntities(t.replace(/<t\b[^>]*>|<\/t>/g, ''))).join('');
      } else {
        const vMatch = inner.match(/<v>([\s\S]*?)<\/v>/);
        const rawVal = vMatch ? decodeXmlEntities(vMatch[1]) : '';
        if (cellType === 's') {
          val = sharedStrings[Number(rawVal)] ?? '';
        } else {
          val = rawVal;
        }
      }
      rowArr[colIdx] = val.trim();
    }
    if (rowArr.some((c) => c && c !== '')) {
      grid.push(rowArr);
    }
  }

  if (grid.length < 2) return [];
  const headers = grid[0].map((h, i) => (h && h.trim()) || `col_${i + 1}`);
  return grid.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, i) => {
      let val = r[i] !== undefined ? r[i] : '';
      // Convert Excel serial numbers for date-like columns
      if (/date|ngày|hạn|deadline|ket_thuc|kết thúc/i.test(h) && /^\d{5}(\.\d+)?$/.test(val)) {
        val = excelSerialToIsoDate(val);
      }
      obj[h] = val;
    });
    return obj;
  });
}

module.exports = {
  parseCsv,
  parseXlsxBuffer,
  unzipEntries,
  decodeXmlEntities,
};
