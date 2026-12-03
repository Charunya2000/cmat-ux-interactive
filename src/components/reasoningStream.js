// Helpers for the model reasoning-summary ("thinking") stream.

export const MAX_REASONING_CHARS = 8000;

export function finalizeReasoning(text, max = MAX_REASONING_CHARS) {
  const clean = String(text || "").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max).trimEnd()}…`;
}

// Accumulates thinking deltas and coalesces UI updates so a fast stream
// does not trigger a re-render per delta.
export function createReasoningTracker(onUpdate, { intervalMs = 80 } = {}) {
  let text = "";
  let timer = null;
  let disposed = false;
  let firstAt = null;

  const flush = () => {
    timer = null;
    if (!disposed && typeof onUpdate === "function") onUpdate(text);
  };

  return {
    push(delta) {
      const chunk = typeof delta === "string" ? delta : "";
      if (disposed || !chunk) return;
      if (firstAt === null) firstAt = Date.now();
      text += chunk;
      if (!timer) timer = setTimeout(flush, intervalMs);
    },
    get text() {
      return text;
    },
    get startedAt() {
      return firstAt;
    },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

// Splits a reasoning summary into paragraphs of inline segments; `**bold**`
// runs become { bold: true } segments so callers can render them safely.
export function reasoningParagraphs(text) {
  return String(text || "")
    .split(/\n\s*\n/)
    .map((para) => para.trim())
    .filter(Boolean)
    .map((para) =>
      para
        .split(/(\*\*[^*]+\*\*)/)
        .filter(Boolean)
        .map((part) =>
          /^\*\*[^*]+\*\*$/.test(part) ? { text: part.slice(2, -2), bold: true } : { text: part, bold: false }
        )
    );
}
