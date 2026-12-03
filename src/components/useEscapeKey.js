import { useEffect, useRef } from "react";

// Open layers in the order they appeared; Escape only closes the top-most one.
const escapeStack = [];

function handleEscape(event) {
  if (event.key !== "Escape" || !escapeStack.length) return;
  event.preventDefault();
  escapeStack[escapeStack.length - 1].current?.();
}

export function useEscapeKey(active, onEscape) {
  const handlerRef = useRef(onEscape);
  handlerRef.current = onEscape;
  useEffect(() => {
    if (!active) return undefined;
    escapeStack.push(handlerRef);
    if (escapeStack.length === 1) window.addEventListener("keydown", handleEscape);
    return () => {
      const index = escapeStack.lastIndexOf(handlerRef);
      if (index !== -1) escapeStack.splice(index, 1);
      if (!escapeStack.length) window.removeEventListener("keydown", handleEscape);
    };
  }, [active]);
}
