import { isSpreadsheetTooLargeError, parseCsv, readXlsxWorkbook } from "./spreadsheet.js";

export const clean = (v = "") => String(v).replace(/\s+/g, " ").trim();

const RAW_DOC_URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const DOC_EXT_URL_RE = /\.(?:pdf|docx?|pptx?|xlsx?|xlsm|csv|zip|msg)(?:$|[?#&])/i;

function isSharePointOrOneDriveUrl(url = "") {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host.endsWith(".sharepoint.com") ||
      host === "sharepoint.com" ||
      host.endsWith(".1drv.ms") ||
      host === "1drv.ms" ||
      host.endsWith(".onedrive.live.com")
    );
  } catch {
    return false;
  }
}

function isDocumentLink(url = "") {
  if (!/^https?:\/\//i.test(url)) return false;
  return isSharePointOrOneDriveUrl(url) || DOC_EXT_URL_RE.test(url);
}

function guessLinkDisplayName(url = "", anchorText = "") {
  try {
    const parsed = new URL(url);
    for (const key of ["file", "filename", "id", "sourcedoc"]) {
      const val = parsed.searchParams.get(key);
      if (val) {
        const last = decodeURIComponent(val).split("/").pop();
        if (last && !last.startsWith("{")) return last;
      }
    }
    const segments = parsed.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (/\.[A-Za-z0-9]{2,5}$/.test(segments[i]) && !segments[i].toLowerCase().endsWith(".aspx")) {
        return segments[i];
      }
    }
  } catch {
    // Fallback below.
  }
  const cleanAnchor = clean(anchorText);
  if (cleanAnchor && !/^https?:\/\//i.test(cleanAnchor) && cleanAnchor.length <= 80) return cleanAnchor;
  try {
    const parsed = new URL(url);
    const tail = decodeURIComponent(parsed.pathname.replace(/\/+$/, "").split("/").pop() || "");
    return tail || parsed.hostname || "Linked Document";
  } catch {
    return "Linked Document";
  }
}

function normalizeMatchStem(name = "") {
  const base = decodeURIComponent(String(name || "")).split(/[\\/]/).pop() || "";
  return base
    .replace(/\.[A-Za-z0-9]{1,6}$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function extractTextDocumentLinks(text = "", parentFile = "") {
  const found = [];
  for (const match of String(text || "").matchAll(RAW_DOC_URL_RE)) {
    const url = match[0].replace(/[.,;)]+$/, "");
    if (!isDocumentLink(url)) continue;
    const idx = match.index || 0;
    const context = clean(String(text || "").slice(Math.max(0, idx - 50), Math.min(text.length, idx + url.length + 50))).slice(0, 160);
    found.push({
      url,
      anchorText: guessLinkDisplayName(url),
      displayName: guessLinkDisplayName(url),
      parentFile,
      context,
      isSharePoint: isSharePointOrOneDriveUrl(url),
    });
  }
  return found;
}

export function hasCompoundFileHeader(buffer) {
  const bytes = new Uint8Array(buffer || 0);
  const signature = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  return signature.every((value, index) => bytes[index] === value);
}

function buildSpreadsheetResult(name, ext, sheetNames, rawSheets) {
  const sheetLinks = [];
  const sheets = rawSheets.map(({ sheetName, rows, links = [] }) => {
    for (const { addr, target, value } of links) {
      const url = String(target || "").trim();
      if (!url || !isDocumentLink(url)) continue;
      const anchor = clean(value ?? "");
      sheetLinks.push({
        url,
        anchorText: anchor || guessLinkDisplayName(url),
        displayName: guessLinkDisplayName(url, anchor),
        parentFile: name,
        context: `[${sheetName} ${addr}] ${anchor}`.trim(),
        isSharePoint: isSharePointOrOneDriveUrl(url),
      });
    }
    const text = rows.map((row) => row.map(clean).filter(Boolean).join(" | ")).join("\n");
    sheetLinks.push(...extractTextDocumentLinks(text, name));
    return { sheetName, rows, text };
  });
  return {
    name,
    ext,
    sheetNames,
    text: sheets.map((s) => `## ${s.sheetName}\n${s.text}`).join("\n\n"),
    sheets,
    links: sheetLinks,
  };
}

export async function parseUploadedFile(file) {
  const name = file?.name || "Uploaded file";
  const ext = name.split(".").pop()?.toLowerCase();
  if (ext === "csv") {
    const rows = parseCsv(await file.text());
    return buildSpreadsheetResult(name, ext, ["Sheet1"], [{ sheetName: "Sheet1", rows }]);
  }
  if (ext === "xls") {
    return {
      name,
      ext,
      sheetNames: [],
      text: `${name}\nLegacy .xls workbooks cannot be read in the browser. Re-save the file as .xlsx and upload it again.`,
      sheets: [],
      links: [],
      unsupported: true,
    };
  }
  if (["xlsx", "xlsm"].includes(ext)) {
    try {
      const buffer = await file.arrayBuffer();

      // Modern .xlsx/.xlsm files should be ZIP-based. If they have an OLE/CFB
      // signature instead, they are typically encrypted OOXML or mislabeled
      // legacy workbooks. Skip the browser parser so the backend can decide
      // whether a password is required.
      if (hasCompoundFileHeader(buffer)) {
        return {
          name,
          ext,
          sheetNames: [],
          text: `${name}\nLocal parser deferred this spreadsheet to the backend because it uses a compound-file container that may require a password or specialized Office parsing.`,
          sheets: [],
          links: [],
          unsupported: true,
        };
      }

      const workbook = await readXlsxWorkbook(buffer, { fileName: name });
      return buildSpreadsheetResult(name, ext, workbook.sheetNames, workbook.sheets);
    } catch (err) {
      if (isSpreadsheetTooLargeError(err)) throw err;
      const detail = String(err?.message || err || "Unknown parse error");
      return {
        name,
        ext,
        sheetNames: [],
        text: `${name}\nLocal parser could not open this spreadsheet (${detail}). Use backend extraction for this file.`,
        sheets: [],
        links: [],
        unsupported: true,
      };
    }
  }
  if (["txt", "md", "eml"].includes(ext)) {
    const text = await file.text();
    return { name, ext, sheetNames: [], text, sheets: [], links: extractTextDocumentLinks(text, name) };
  }
  return { name, ext, sheetNames: [], text: `${name}\nUnsupported local parser type: ${ext}. Use LLM/backend extraction for this file type.`, sheets: [], links: [], unsupported: true };
}
export async function parseUploadedFiles(files = []) {
  const parsedFiles = [];
  for (const file of files) {
    try {
      parsedFiles.push(await parseUploadedFile(file));
    } catch (err) {
      if (isSpreadsheetTooLargeError(err)) throw err;
      const name = file?.name || "Uploaded file";
      const ext = name.split(".").pop()?.toLowerCase() || "unknown";
      const detail = String(err?.message || err || "Unknown parse error");
      parsedFiles.push({
        name,
        ext,
        sheetNames: [],
        text: `${name}\nLocal parser failed (${detail}). Use backend extraction for this file.`,
        sheets: [],
        links: [],
        unsupported: true,
      });
    }
  }

  const fileNames = parsedFiles.map((f) => f.name);
  const stemMap = new Map();
  for (const fname of fileNames) {
    const stem = normalizeMatchStem(fname);
    if (stem) stemMap.set(stem, fname);
  }

  const seenUrls = new Set();
  const attachments = [];
  const unresolvedLinks = [];
  for (const pf of parsedFiles) {
    for (const link of pf.links || []) {
      if (!link?.url || seenUrls.has(link.url)) continue;
      seenUrls.add(link.url);
      const linkStem = normalizeMatchStem(link.displayName);
      const anchorStem = normalizeMatchStem(link.anchorText);
      let matched = null;
      for (const cand of [linkStem, anchorStem]) {
        if (!cand || cand.length < 3) continue;
        if (stemMap.has(cand)) {
          matched = stemMap.get(cand);
          break;
        }
        for (const [existingStem, existingName] of stemMap.entries()) {
          if (existingStem.length >= 4 && existingName !== link.parentFile && (cand.includes(existingStem) || existingStem.includes(cand))) {
            matched = existingName;
            break;
          }
        }
        if (matched) break;
      }
      if (matched && matched !== link.parentFile) {
        attachments.push({
          name: matched,
          source: `matched link in ${link.parentFile}`,
          kind: link.isSharePoint ? "sharepoint-companion" : "linked-companion",
          status: "parsed",
          url: link.url,
        });
      } else {
        unresolvedLinks.push({
          ...link,
          reason: link.isSharePoint
            ? "SharePoint link detected — attach the referenced file to include its content"
            : "External document link — attach the referenced file to include its content",
        });
      }
    }
  }

  return {
    parsedFiles,
    rawText: parsedFiles.map((f) => `${f.name}\n${f.text}`).join("\n\n"),
    fileNames,
    attachments,
    unresolvedLinks,
  };
}
