/**
 * MarkdownPrimitives.js
 * Shared inline markdown, animated Apple coverage meter, table renderer, and HTML escape helpers.
 */

import { motion } from "framer-motion";
import { AlertTriangle, CheckCircle2, XCircle } from "lucide-react";

export const escapeHtml = (value = "") =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// Strip decorative emoji clutter from legacy engine markdown so prose stays calm & clinical
const DECORATIVE_EMOJI_RE = /[🎯📍💬📊📈🚨📋📖🔍🛡👤📝📎📐🗓✨🤖]\uFE0F?/gu;

// Status emoji become token-coloured lucide icons instead of OS-dependent emoji.
const STATUS_GLYPH_RE = /((?:✅|❌|⛔|⚠)\uFE0F?)/u;
const STATUS_GLYPHS = {
  "✅": { Icon: CheckCircle2, tone: "good", label: "Pass" },
  "❌": { Icon: XCircle, tone: "bad", label: "Fail" },
  "⛔": { Icon: XCircle, tone: "bad", label: "Blocked" },
  "⚠": { Icon: AlertTriangle, tone: "warn", label: "Warning" },
};

function renderGlyphs(text, keyPrefix) {
  if (!STATUS_GLYPH_RE.test(text)) return text;
  return text.split(STATUS_GLYPH_RE).map((part, i) => {
    const glyph = STATUS_GLYPHS[part.replace("\uFE0F", "")];
    if (!glyph) return part;
    const { Icon, tone, label } = glyph;
    return <Icon key={`${keyPrefix}-g${i}`} size={13} strokeWidth={2.2} className={`kp-md-glyph kp-md-glyph--${tone}`} aria-label={label} role="img" />;
  });
}

function sanitizeDisplayText(raw = "") {
  return String(raw || "")
    .replace(DECORATIVE_EMOJI_RE, "")
    .replace(/🟩/gu, "● ")
    .replace(/🟢/gu, "● ")
    .replace(/🟨/gu, "◐ ")
    .replace(/🟧/gu, "◐ ")
    .replace(/🟥/gu, "○ ")
    .replace(/🔵/gu, "● ")
    .replace(/[ \t]{2,}/g, " ");
}

export function FormattedLine({ text }) {
  const cleaned = sanitizeDisplayText(text);
  const tokens = cleaned.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*)/g);
  return (
    <>
      {tokens.map((p, i) => {
        if (p.startsWith("**") && p.endsWith("**") && p.length > 4) {
          return <strong key={i}>{renderGlyphs(p.slice(2, -2), i)}</strong>;
        }
        if (p.startsWith("`") && p.endsWith("`") && p.length > 2) {
          return <code key={i} className="kp-md-inline-code">{p.slice(1, -1)}</code>;
        }
        if (p.startsWith("*") && p.endsWith("*") && p.length > 2) {
          return <em key={i}>{renderGlyphs(p.slice(1, -1), i)}</em>;
        }
        return <span key={i}>{renderGlyphs(p, i)}</span>;
      })}
    </>
  );
}

export const isTableSeparator = (line = "") =>
  /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);

export const isTableRow = (line = "") => /^\s*\|.*\|\s*$/.test(line);

export const parseTableRow = (line = "") =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());

export function CoverageBarCell({ text }) {
  const match = String(text || "").match(/(\d+(?:\.\d+)?)\s*%/);
  if (!match) return <FormattedLine text={text || ""} />;
  const pct = Math.max(0, Math.min(100, Number(match[1])));
  const tone =
    pct >= 85
      ? "strong"
      : pct >= 80
        ? "mostly"
        : pct >= 65
          ? "partial"
          : pct >= 50
            ? "risk"
            : "weak";
  return (
    <div className={`kp-coverage-cell ${tone}`} aria-label={`Coverage ${pct}%`} title={`Coverage ${pct}%`}>
      <div className="kp-coverage-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow={pct}>
        <motion.span
          className="kp-coverage-fill"
          initial={{ width: 0 }}
          animate={{ width: `${pct}%` }}
          transition={{ duration: 0.65, ease: [0.16, 1, 0.3, 1] }}
        />
      </div>
      <span className="kp-coverage-pct apple-tabular">{Math.round(pct)}%</span>
    </div>
  );
}

export function MarkdownTable({ lines }) {
  const headers = parseTableRow(lines[0] || "");
  const rows = lines.slice(2).map(parseTableRow).filter((row) => row.some(Boolean));
  return (
    <div className="kp-table-wrap">
      <table className="kp-md-table">
        <thead>
          <tr>
            {headers.map((header, index) => (
              <th key={index}>
                <FormattedLine text={header} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {headers.map((header, cellIndex) => (
                <td key={cellIndex}>
                  {/coverage/i.test(header) ? (
                    <CoverageBarCell text={row[cellIndex] || ""} />
                  ) : (
                    <FormattedLine text={row[cellIndex] || ""} />
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
