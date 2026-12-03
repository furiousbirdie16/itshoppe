import { describe, it, expect, afterEach } from "vitest";
import { installNumberInputGuard } from "./number-input-guard";

describe("number input guard", () => {
  let remove: () => void = () => {};
  afterEach(() => { remove(); document.body.innerHTML = ""; });

  it("lets go of a focused number field when the wheel turns over it", () => {
    remove = installNumberInputGuard();
    const input = document.createElement("input");
    input.type = "number";
    document.body.appendChild(input);
    input.focus();
    expect(document.activeElement).toBe(input);
    input.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 }));
    expect(document.activeElement).not.toBe(input);
  });

  it("stops the up and down arrow keys in a number field only", () => {
    remove = installNumberInputGuard();
    const num = document.createElement("input");
    num.type = "number";
    const text = document.createElement("input");
    document.body.append(num, text);
    const up = new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
    num.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(true);
    const down = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    text.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
  });
});
