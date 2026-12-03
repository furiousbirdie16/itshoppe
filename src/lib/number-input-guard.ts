/**
 * Number fields are typed into, never nudged.
 *
 * A browser changes a focused number field when the mouse wheel turns over it,
 * or when the up / down arrow keys are pressed in it. Scrolling the page with
 * the pointer over a price changed the price. Here the wheel lets go of the
 * field instead, so the page scrolls and the number stays, and the arrow keys
 * do nothing. The arrows themselves are hidden in index.css.
 */
const isNumberInput = (el: EventTarget | null): el is HTMLInputElement =>
  el instanceof HTMLInputElement && el.type === "number";

export function installNumberInputGuard(doc: Document = document) {
  const onWheel = (e: WheelEvent) => {
    const el = e.target;
    if (isNumberInput(el) && doc.activeElement === el) el.blur();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && isNumberInput(e.target)) e.preventDefault();
  };
  // Capture, so it runs before anything else; passive for the wheel, so
  // scrolling is never held up by it.
  doc.addEventListener("wheel", onWheel, { capture: true, passive: true });
  doc.addEventListener("keydown", onKeyDown, { capture: true });
  return () => {
    doc.removeEventListener("wheel", onWheel, { capture: true } as EventListenerOptions);
    doc.removeEventListener("keydown", onKeyDown, { capture: true } as EventListenerOptions);
  };
}
