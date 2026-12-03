// Dependency-free spreadsheet support (replaces the `xlsx`/SheetJS package):
// reads .xlsx/.xlsm (OOXML ZIP) and .csv, and writes simple single-sheet .xlsx.
// Uses the platform DecompressionStream("deflate-raw") for ZIP inflation.

const utf8 = new TextDecoder("utf-8");
const utf8Encode = new TextEncoder();

// Browser-side safety limits so a crafted workbook cannot exhaust the tab.
export const SPREADSHEET_LIMITS = Object.freeze({
  maxMemberBytes: 50 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  maxCells: 1_000_000,
  maxColumns: 200,
  maxGridSlots: 5_000_000,
});

export const SPREADSHEET_TOO_LARGE = "SPREADSHEET_TOO_LARGE";

function tooLargeError(fileName) {
  const err = new Error(`'${fileName || "This workbook"}' is too large to read in the browser.`);
  err.code = SPREADSHEET_TOO_LARGE;
  err.status = 413;
  return err;
}

export const isSpreadsheetTooLargeError = (err) => err?.code === SPREADSHEET_TOO_LARGE;

// ---------- ZIP reading ----------

async function inflateRaw(bytes, zip) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > SPREADSHEET_LIMITS.maxMemberBytes || zip.inflatedBytes + size > SPREADSHEET_LIMITS.maxTotalBytes) {
      await reader.cancel().catch(() => {});
      throw tooLargeError(zip.fileName);
    }
    chunks.push(value);
  }
  zip.inflatedBytes += size;
  const out = new Uint8Array(size);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

function openZip(buffer, fileName = "") {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const stop = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= stop; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("File is not a ZIP-based workbook");
  const count = view.getUint16(eocd + 10, true);
  let ptr = view.getUint32(eocd + 16, true);
  if (count === 0xffff || ptr === 0xffffffff) throw new Error("ZIP64 workbooks are not supported by the local parser");

  const entries = new Map();
  for (let n = 0; n < count; n += 1) {
    if (view.getUint32(ptr, true) !== 0x02014b50) throw new Error("Corrupt workbook ZIP directory");
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const name = utf8.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    entries.set(name.toLowerCase(), {
      flags: view.getUint16(ptr + 8, true),
      method: view.getUint16(ptr + 10, true),
      compSize: view.getUint32(ptr + 20, true),
      localOffset: view.getUint32(ptr + 42, true),
    });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return { bytes, view, entries, fileName, inflatedBytes: 0, cellCount: 0 };
}

async function readZipText(zip, path) {
  const entry = zip.entries.get(String(path).replace(/^\/+/, "").toLowerCase());
  if (!entry) return null;
  if (entry.flags & 1) throw new Error("Workbook part is encrypted");
  const off = entry.localOffset;
  if (zip.view.getUint32(off, true) !== 0x04034b50) throw new Error("Corrupt workbook ZIP entry");
  const start = off + 30 + zip.view.getUint16(off + 26, true) + zip.view.getUint16(off + 28, true);
  const raw = zip.bytes.subarray(start, start + entry.compSize);
  if (entry.method === 0) {
    zip.inflatedBytes += raw.length;
    if (zip.inflatedBytes > SPREADSHEET_LIMITS.maxTotalBytes) throw tooLargeError(zip.fileName);
    return utf8.decode(raw);
  }
  if (entry.method === 8) return utf8.decode(await inflateRaw(raw, zip));
  throw new Error(`Unsupported ZIP compression method ${entry.method}`);
}

// ---------- XML helpers (regex based so this runs in browsers and Node) ----------

const ENTITY = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(s = "") {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITY[e.toLowerCase()] ?? m;
  });
}

// OOXML encodes some characters in strings as _xHHHH_.
const decodeOoxmlEscapes = (s) => s.replace(/_x([0-9a-f]{4})_/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

function parseAttrs(src = "") {
  const out = {};
  for (const m of String(src).matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[m[1]] = decodeXml(m[2] ?? m[3] ?? "");
  }
  return out;
}

const relIdOf = (attrs) => {
  const key = Object.keys(attrs).find((k) => k === "id" || k.endsWith(":id"));
  return key ? attrs[key] : "";
};

// Matches <prefix:tag attrs/> or <prefix:tag attrs>inner</prefix:tag>; group 1 = attrs, group 2 = inner.
const elementRe = (tag) => new RegExp(`<(?:[\\w.-]+:)?${tag}(?=[\\s/>])([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${tag}>)`, "g");

function textRuns(inner = "") {
  const withoutPhonetic = String(inner).replace(elementRe("rPh"), "");
  let text = "";
  for (const m of withoutPhonetic.matchAll(elementRe("t"))) text += m[2] || "";
  return decodeOoxmlEscapes(decodeXml(text));
}

function parseRels(xml, baseDir) {
  const rels = new Map();
  if (!xml) return rels;
  for (const m of xml.matchAll(elementRe("Relationship"))) {
    const a = parseAttrs(m[1]);
    if (!a.Id) continue;
    let target = a.Target || "";
    if (a.TargetMode !== "External") {
      const parts = (target.startsWith("/") ? target.slice(1) : `${baseDir}${target}`).split("/");
      const resolved = [];
      for (const p of parts) {
        if (p === "..") resolved.pop();
        else if (p && p !== ".") resolved.push(p);
      }
      target = resolved.join("/");
    }
    rels.set(a.Id, target);
  }
  return rels;
}

function decodeCellRef(ref = "") {
  const m = /^\$?([A-Z]+)\$?(\d+)/i.exec(ref);
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { row: Number(m[2]) - 1, col: col - 1 };
}

function encodeCol(col) {
  let s = "";
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function cellValue(attrs, inner, sharedStrings) {
  const type = attrs.t || "n";
  if (type === "inlineStr") {
    const is = elementRe("is").exec(inner || "");
    return is ? textRuns(is[2] || "") : undefined;
  }
  const v = elementRe("v").exec(inner || "");
  if (!v) return undefined;
  const raw = decodeXml(v[2] || "");
  if (type === "s") return sharedStrings[Number(raw)] ?? "";
  if (type === "b") return raw === "1" || raw.toLowerCase() === "true";
  if (type === "str" || type === "e" || type === "d") return decodeOoxmlEscapes(raw);
  if (raw === "") return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : raw;
}

function parseSheetXml(xml, sharedStrings, sheetRels, zip) {
  const cells = new Map();
  let minCol = Infinity;
  let maxCol = -1;
  const sheetData = elementRe("sheetData").exec(xml);
  let rowIdx = -1;
  for (const rowMatch of (sheetData?.[2] || "").matchAll(elementRe("row"))) {
    const rowAttrs = parseAttrs(rowMatch[1]);
    rowIdx = rowAttrs.r ? Number(rowAttrs.r) - 1 : rowIdx + 1;
    let colIdx = -1;
    for (const cellMatch of (rowMatch[2] || "").matchAll(elementRe("c"))) {
      const attrs = parseAttrs(cellMatch[1]);
      const pos = attrs.r ? decodeCellRef(attrs.r) : null;
      const row = pos ? pos.row : rowIdx;
      colIdx = pos ? pos.col : colIdx + 1;
      // Columns past the cap are ignored so a far-right cell can't force huge row arrays.
      if (!(colIdx >= 0 && colIdx < SPREADSHEET_LIMITS.maxColumns) || !(row >= 0)) continue;
      const value = cellValue(attrs, cellMatch[2], sharedStrings);
      if (value === undefined || value === "") continue;
      zip.cellCount += 1;
      if (zip.cellCount > SPREADSHEET_LIMITS.maxCells) throw tooLargeError(zip.fileName);
      if (!cells.has(row)) cells.set(row, new Map());
      cells.get(row).set(colIdx, value);
      minCol = Math.min(minCol, colIdx);
      maxCol = Math.max(maxCol, colIdx);
    }
  }

  const width = maxCol - minCol + 1;
  if (cells.size * Math.max(width, 0) > SPREADSHEET_LIMITS.maxGridSlots) throw tooLargeError(zip.fileName);
  const rows = [];
  for (const r of [...cells.keys()].sort((a, b) => a - b)) {
    const out = new Array(width).fill("");
    for (const [c, value] of cells.get(r)) out[c - minCol] = value;
    rows.push(out);
  }

  const links = [];
  for (const m of xml.matchAll(elementRe("hyperlink"))) {
    const a = parseAttrs(m[1]);
    const rid = relIdOf(a);
    const target = rid ? sheetRels.get(rid) : a.location ? `#${a.location}` : "";
    if (!target) continue;
    const anchorRef = String(a.ref || "").split(":")[0];
    const pos = decodeCellRef(anchorRef);
    const value = pos ? cells.get(pos.row)?.get(pos.col) : undefined;
    links.push({ addr: pos ? `${encodeCol(pos.col)}${pos.row + 1}` : anchorRef, target, value: value ?? a.display ?? "" });
  }
  return { rows, links };
}

/**
 * Read an .xlsx/.xlsm workbook. Throws an error with code SPREADSHEET_TOO_LARGE when browser limits are exceeded.
 * @returns {Promise<{sheetNames: string[], sheets: {sheetName: string, rows: any[][], links: {addr: string, target: string, value: any}[]}[]}>}
 */
export async function readXlsxWorkbook(buffer, { fileName = "" } = {}) {
  const zip = openZip(buffer, fileName);
  const rootRels = parseRels(await readZipText(zip, "_rels/.rels"), "");
  const officeDocRel = [...rootRels.values()].find((t) => /workbook\.xml$/i.test(t)) || "xl/workbook.xml";
  const workbookPath = officeDocRel;
  const baseDir = workbookPath.includes("/") ? workbookPath.slice(0, workbookPath.lastIndexOf("/") + 1) : "";
  const workbookXml = await readZipText(zip, workbookPath);
  if (!workbookXml) throw new Error("Workbook part not found");
  const workbookRels = parseRels(
    await readZipText(zip, `${baseDir}_rels/${workbookPath.slice(baseDir.length)}.rels`),
    baseDir,
  );

  const sharedStrings = [];
  const sstPath = [...workbookRels.values()].find((t) => /sharedStrings\.xml$/i.test(t)) || `${baseDir}sharedStrings.xml`;
  const sstXml = await readZipText(zip, sstPath);
  if (sstXml) {
    for (const m of sstXml.matchAll(elementRe("si"))) sharedStrings.push(textRuns(m[2] || ""));
  }

  const sheetNames = [];
  const sheets = [];
  const sheetsBlock = elementRe("sheets").exec(workbookXml)?.[2] || "";
  for (const m of sheetsBlock.matchAll(elementRe("sheet"))) {
    const a = parseAttrs(m[1]);
    const sheetName = a.name || `Sheet${sheetNames.length + 1}`;
    sheetNames.push(sheetName);
    const sheetPath = workbookRels.get(relIdOf(a));
    const sheetXml = sheetPath ? await readZipText(zip, sheetPath) : null;
    if (!sheetXml) {
      sheets.push({ sheetName, rows: [], links: [] });
      continue;
    }
    const dir = sheetPath.slice(0, sheetPath.lastIndexOf("/") + 1);
    const sheetRels = parseRels(await readZipText(zip, `${dir}_rels/${sheetPath.slice(dir.length)}.rels`), dir);
    sheets.push({ sheetName, ...parseSheetXml(sheetXml, sharedStrings, sheetRels, zip) });
  }
  return { sheetNames, sheets };
}

/** Parse RFC 4180 CSV text into rows of strings; fully blank rows are dropped. */
export function parseCsv(text = "") {
  const src = String(text).replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === "") {
      // Quotes only open a quoted field at its start; a mid-field " (e.g. 24" monitor) is literal.
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => v !== ""));
}

// ---------- XLSX writing ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Stored (uncompressed) ZIP; every reader supports method 0.
function buildZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBytes = utf8Encode.encode(name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true);
    local.setUint16(12, 0x21, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, data);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(14, 0x21, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, data.length, true);
    cd.setUint32(24, data.length, true);
    cd.setUint16(28, nameBytes.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cdSize = central.reduce((sum, c) => sum + c.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, files.length, true);
  eocd.setUint16(10, files.length, true);
  eocd.setUint32(12, cdSize, true);
  eocd.setUint32(16, offset, true);
  const parts = [...chunks, ...central, new Uint8Array(eocd.buffer)];
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

const escapeXml = (s) =>
  String(s)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const EXCEL_CELL_LIMIT = 32767;
const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/**
 * Build a single-sheet .xlsx file.
 * @param {any[][]} rows First row is typically the header. Finite numbers are written as numbers, everything else as text.
 * @returns {Uint8Array}
 */
export function buildXlsx(rows = [], sheetName = "Sheet1") {
  const safeName = String(sheetName || "Sheet1").replace(/[[\]:*?/\\]/g, " ").slice(0, 31) || "Sheet1";
  const rowXml = rows
    .map((row, r) => {
      const cells = (row || [])
        .map((value, c) => {
          if (value === null || value === undefined || value === "") return "";
          const ref = `${encodeCol(c)}${r + 1}`;
          if (typeof value === "number" && Number.isFinite(value)) return `<c r="${ref}"><v>${value}</v></c>`;
          const text = escapeXml(String(value).slice(0, EXCEL_CELL_LIMIT));
          return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
        })
        .join("");
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join("");

  const files = [
    {
      name: "[Content_Types].xml",
      xml: `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    },
    {
      name: "_rels/.rels",
      xml: `${XML_DECL}<Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      xml: `${XML_DECL}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheets><sheet name="${escapeXml(safeName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      xml: `${XML_DECL}<Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${NS_REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${NS_REL}/styles" Target="styles.xml"/></Relationships>`,
    },
    {
      name: "xl/styles.xml",
      xml: `${XML_DECL}<styleSheet xmlns="${NS_MAIN}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      xml: `${XML_DECL}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheetData>${rowXml}</sheetData></worksheet>`,
    },
  ];
  return buildZip(files.map(({ name, xml }) => ({ name, data: utf8Encode.encode(xml) })));
}

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
