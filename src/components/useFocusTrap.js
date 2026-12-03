import { useEffect, useRef } from "react";

const FOCUSABLE =
  'button:not(:disabled), a[href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

// Open traps in the order they appeared; only the top-most one handles Tab.
const trapStack = [];

const focusablesIn = (container) =>
  [...(container?.querySelectorAll(FOCUSABLE) || [])].filter((el) => el.getClientRects().length > 0);

/**
 * Modal focus handling: moves focus into the dialog, keeps Tab/Shift+Tab inside it,
 * and returns focus to the previously focused element when it closes.
 * Attach the returned ref to the dialog card. `resetKey` re-runs initial focus (e.g. per queued dialog).
 */
export function useFocusTrap(active, { initialFocusRef = null, resetKey = null } = {}) {
  const containerRef = useRef(null);
  useEffect(() => {
    if (!active) return undefined;
    const previous = document.activeElement;
    const container = containerRef.current;
    const entry = { container };
    trapStack.push(entry);
    const initial = initialFocusRef?.current || focusablesIn(container)[0];
    if (initial) initial.focus();
    else if (container) {
      if (!container.hasAttribute("tabindex")) container.setAttribute("tabindex", "-1");
      container.focus();
    }
    const trapTab = (event) => {
      if (event.key !== "Tab" || !container || trapStack[trapStack.length - 1] !== entry) return;
      const items = focusablesIn(container);
      if (!items.length) {
        event.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (!container.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener("keydown", trapTab);
    return () => {
      document.removeEventListener("keydown", trapTab);
      const index = trapStack.indexOf(entry);
      if (index !== -1) trapStack.splice(index, 1);
      if (previous?.isConnected) previous.focus();
    };
  }, [active, resetKey]);
  return containerRef;
}
