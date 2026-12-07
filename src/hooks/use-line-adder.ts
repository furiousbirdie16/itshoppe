import { useEffect, useRef, type KeyboardEvent } from "react";

/**
 * Line-item lists (invoices, POs, quotations…) grow long, and the only Add
 * button used to sit at the top. This gives a list three things:
 *  - `add()` adds a line and puts the cursor in its first box (the item
 *    search), so typing can start straight away;
 *  - `listProps` goes on the element whose direct children are the lines;
 *  - pressing Enter in a number box (Qty, Price, Cost) of the LAST line adds
 *    the next one, so a long order can be keyed in without the mouse.
 */
export function useLineAdder(addLine: () => void) {
  const listRef = useRef<HTMLDivElement>(null);
  const focusPending = useRef(false);

  // Runs after the render that shows the new line.
  useEffect(() => {
    if (!focusPending.current) return;
    focusPending.current = false;
    const last = listRef.current?.lastElementChild;
    const box = last?.querySelector<HTMLInputElement>("input:not([type=hidden])");
    box?.focus();
  });

  const add = () => {
    focusPending.current = true;
    addLine();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    const target = e.target as HTMLElement;
    if (!(target instanceof HTMLInputElement) || target.type !== "number") return;
    const last = listRef.current?.lastElementChild;
    if (!last || !last.contains(target)) return;
    e.preventDefault();
    add();
  };

  return { add, listProps: { ref: listRef, onKeyDown } };
}
