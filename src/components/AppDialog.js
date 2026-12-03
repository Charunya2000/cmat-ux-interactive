/**
 * AppDialog.js
 * Styled replacement for window.confirm / window.alert.
 * Mount <AppDialogHost /> once; call appConfirm() / appNotify() from anywhere.
 */

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { AlertTriangle, HelpCircle, Info, X } from "lucide-react";
import { APPLE_SPRING } from "./AppleMotionPrimitives.js";
import { useEscapeKey } from "./useEscapeKey.js";
import { useFocusTrap } from "./useFocusTrap.js";

let enqueue = null;

function openDialog(kind, options) {
  const opts = typeof options === "string" ? { message: options } : options || {};
  return new Promise((resolve) => {
    if (!enqueue) {
      // Host not mounted (e.g. isolated tests): fall back to the browser dialog.
      const text = [opts.title, opts.message, ...(opts.details || [])].filter(Boolean).join("\n");
      if (kind === "confirm") resolve(window.confirm(text));
      else {
        window.alert(text);
        resolve(undefined);
      }
      return;
    }
    enqueue({ kind, ...opts, resolve });
  });
}

/** Resolves true when the user confirms, false otherwise. */
export const appConfirm = (options) => openDialog("confirm", options);
/** Resolves once the user dismisses the notice. */
export const appNotify = (options) => openDialog("notify", options);

const ICONS = { confirm: HelpCircle, notify: Info, error: AlertTriangle, danger: AlertTriangle };

export function AppDialogHost() {
  const [queue, setQueue] = useState([]);
  const confirmRef = useRef(null);
  const current = queue[0] || null;

  useEffect(() => {
    enqueue = (entry) => setQueue((prev) => [...prev, entry]);
    return () => {
      enqueue = null;
    };
  }, []);

  const cardRef = useFocusTrap(Boolean(current), { initialFocusRef: confirmRef, resetKey: current });

  const close = (result) => {
    if (!current) return;
    current.resolve(current.kind === "confirm" ? Boolean(result) : undefined);
    setQueue((prev) => prev.slice(1));
  };

  useEscapeKey(Boolean(current), () => close(false));

  const tone = current?.tone || (current?.kind === "confirm" ? "confirm" : "notify");
  const Icon = ICONS[tone] || Info;
  const isConfirm = current?.kind === "confirm";

  return (
    <AnimatePresence>
      {current && (
        <motion.div
          key="app-dialog"
          role={isConfirm ? "alertdialog" : "dialog"}
          aria-modal="true"
          aria-labelledby="app-dialog-title"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          onClick={() => close(false)}
          className="apple-sheet-backdrop app-dialog-backdrop"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.97, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98, y: 6 }}
            transition={APPLE_SPRING}
            onClick={(e) => e.stopPropagation()}
            className="apple-dialog-card"
            ref={cardRef}
          >
            <div className="apple-dialog-icon-row">
              <span className={`apple-dialog-icon app-dialog-icon--${tone}`}>
                <Icon size={18} strokeWidth={1.9} />
              </span>
              <button type="button" className="apple-icon-close" onClick={() => close(false)} aria-label="Close">
                <X size={15} />
              </button>
            </div>
            <h2 id="app-dialog-title" className="apple-dialog-title">
              {current.title || (isConfirm ? "Please confirm" : "Notice")}
            </h2>
            {current.message ? <p className="apple-dialog-desc">{current.message}</p> : null}
            {current.details?.length ? (
              <ul className="apple-dialog-note app-dialog-details">
                {current.details.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
            <div className="apple-dialog-actions">
              {isConfirm ? (
                <button type="button" className="kp-rules-btn-secondary" onClick={() => close(false)}>
                  {current.cancelLabel || "Cancel"}
                </button>
              ) : null}
              <button
                ref={confirmRef}
                type="button"
                className={tone === "danger" ? "kp-rules-btn-danger" : "kp-rules-btn-primary"}
                onClick={() => close(true)}
              >
                {current.confirmLabel || (isConfirm ? "Continue" : "OK")}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
