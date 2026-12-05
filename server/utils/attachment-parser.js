'use strict';

const zlib = require('node:zlib');
const path = require('node:path');
const { parseCsv, parseXlsxBuffer, unzipEntries, decodeXmlEntities } = require('./xlsx-parser');

const MAX_TEXT_PER_FILE = 1800;

/**
 * Extract readable text from a .docx Buffer (ZIP -> word/document.xml)
 */
function extractDocxText(buffer) {
  const entries = unzipEntries(buffer);
  const docXml = entries.get('word/document.xml')?.toString('utf8');
  if (!docXml) return '';

  const paragraphs = [];
  const pMatches = docXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];
  for (const pXml of pMatches) {
    const tMatches = pXml.match(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g) || [];
    const line = tMatches
      .map((t) => decodeXmlEntities(t.replace(/<w:t\b[^>]*>|<\/w:t>/g, '')))
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
    if (line) paragraphs.push(line);
    if (paragraphs.join('\n').length >= MAX_TEXT_PER_FILE * 1.2) break;
  }
  return paragraphs.join('\n').slice(0, MAX_TEXT_PER_FILE).trim();
}

/**
 * Extract readable summary rows from an .xlsx Buffer
 */
function extractXlsxText(buffer) {
  const rows = parseXlsxBuffer(buffer);
  if (rows.length > 0) {
    const lines = [];
    const headers = Object.keys(rows[0]).filter((h) => h && !/^col_\d+$/.test(h));
    if (headers.length) lines.push(`Cột: ${headers.slice(0, 10).join(' | ')}`);
    for (const r of rows.slice(0, 20)) {
      const cells = Object.entries(r)
        .filter(([, v]) => String(v || '').trim() !== '')
        .slice(0, 8)
        .map(([k, v]) => `${k}: ${String(v).trim()}`);
      if (cells.length) lines.push(cells.join(' · '));
      if (lines.join('\n').length >= MAX_TEXT_PER_FILE) break;
    }
    return lines.join('\n').slice(0, MAX_TEXT_PER_FILE).trim();
  }

  // Fallback: extract raw sharedStrings when worksheet layout is non-tabular (e.g., cover sheet / merged cells)
  try {
    const entries = unzipEntries(buffer);
    const ssXml = entries.get('xl/sharedStrings.xml')?.toString('utf8') || '';
    const items = [];
    const siMatches = ssXml.match(/<si>[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches.slice(0, 80)) {
      const tMatches = si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
      const txt = tMatches
        .map((t) => decodeXmlEntities(t.replace(/<t\b[^>]*>|<\/t>/g, '')))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      if (txt) items.push(txt);
    }
    return items.join(' | ').slice(0, MAX_TEXT_PER_FILE).trim();
  } catch {
    return '';
  }
}

/**
 * Best-effort zero-dependency PDF text extractor (supports uncompressed & FlateDecode text streams).
 */
function decodePdfLiteral(str) {
  return str
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\');
}

function extractTextFromPdfStream(streamStr) {
  const parts = [];
  const tjArrayRx = /\[([\s\S]{1,2000}?)\]\s*TJ/g;
  let m;
  while ((m = tjArrayRx.exec(streamStr)) !== null) {
    const inner = m[1];
    const litRx = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
    let lm;
    let line = '';
    while ((lm = litRx.exec(inner)) !== null) {
      line += decodePdfLiteral(lm[1]);
    }
    if (line.trim()) parts.push(line.trim());
  }

  const tjSingleRx = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  while ((m = tjSingleRx.exec(streamStr)) !== null) {
    const t = decodePdfLiteral(m[1]).trim();
    if (t) parts.push(t);
  }
  return parts.join(' ');
}

function extractPdfText(buffer) {
  const raw = buffer.toString('latin1');
  const collected = [];
  const streamRx = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  let count = 0;

  while ((m = streamRx.exec(raw)) !== null && count < 40) {
    count++;
    const streamRaw = m[1];
    let textChunk = '';
    try {
      const inflated = zlib.inflateSync(Buffer.from(streamRaw, 'latin1')).toString('latin1');
      textChunk = extractTextFromPdfStream(inflated);
    } catch {
      textChunk = extractTextFromPdfStream(streamRaw);
    }
    const readable = textChunk
      .replace(/[^\x20-\x7E\u00C0-\u024F\u1E00-\u1EFF\n\r\t]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (readable.length >= 6) {
      collected.push(readable);
    }
    if (collected.join(' ').length >= MAX_TEXT_PER_FILE) break;
  }

  const joined = collected.join(' ').replace(/\s+/g, ' ').trim();
  // Verify extracted text is mostly meaningful characters rather than font glyph garbage
  const alphaRatio = joined.length ? (joined.match(/[A-Za-zÀ-ỹ0-9]/g) || []).length / joined.length : 0;
  if (joined.length >= 20 && alphaRatio >= 0.45) {
    return joined.slice(0, MAX_TEXT_PER_FILE);
  }
  return '';
}

/**
 * Extract readable text from an email attachment Buffer based on filename & MIME type.
 */
function extractAttachmentText(filename, buffer, mimeType = '') {
  const name = String(filename || 'attachment').trim();
  const ext = path.extname(name).toLowerCase();
  const mime = String(mimeType || '').toLowerCase();

  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) return '';

  try {
    if (ext === '.xlsx' || mime.includes('spreadsheetml')) {
      return extractXlsxText(buffer);
    }
    if (ext === '.docx' || mime.includes('wordprocessingml')) {
      return extractDocxText(buffer);
    }
    if (ext === '.csv' || ext === '.tsv' || mime.includes('csv')) {
      const text = buffer.toString('utf8');
      const rows = parseCsv(text);
      if (rows.length > 0) {
        return rows
          .slice(0, 20)
          .map((r) =>
            Object.entries(r)
              .filter(([, v]) => String(v || '').trim() !== '')
              .slice(0, 8)
              .map(([k, v]) => `${k}: ${v}`)
              .join(' · ')
          )
          .join('\n')
          .slice(0, MAX_TEXT_PER_FILE)
          .trim();
      }
      return text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_PER_FILE);
    }
    if (['.txt', '.md', '.json', '.xml', '.log'].includes(ext) || mime.startsWith('text/')) {
      return buffer.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_PER_FILE);
    }
    if (ext === '.pdf' || mime.includes('pdf')) {
      return extractPdfText(buffer);
    }
  } catch {
    return '';
  }

  return '';
}

module.exports = {
  extractAttachmentText,
  extractDocxText,
  extractXlsxText,
  extractPdfText,
};
