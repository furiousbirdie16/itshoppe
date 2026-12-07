import { describe, it, expect } from "vitest";
import { useState } from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { useLineAdder } from "./use-line-adder";

function Lines() {
  const [lines, setLines] = useState([1]);
  const adder = useLineAdder(() => setLines((l) => [...l, l.length + 1]));
  return (
    <div>
      <div {...adder.listProps}>
        {lines.map((n) => (
          <div key={n}>
            <input aria-label={`item ${n}`} />
            <input aria-label={`qty ${n}`} type="number" />
          </div>
        ))}
      </div>
      <button onClick={adder.add}>Add</button>
    </div>
  );
}

describe("useLineAdder", () => {
  it("adds a line and puts the cursor in its item box", () => {
    render(<Lines />);
    fireEvent.click(screen.getByText("Add"));
    expect(screen.getByLabelText("item 2")).toHaveFocus();
  });

  it("Enter in the last line's number box adds a line", () => {
    render(<Lines />);
    fireEvent.keyDown(screen.getByLabelText("qty 1"), { key: "Enter" });
    expect(screen.getByLabelText("item 2")).toHaveFocus();
  });

  it("Enter in an earlier line or the item box adds nothing", () => {
    render(<Lines />);
    fireEvent.click(screen.getByText("Add"));
    fireEvent.keyDown(screen.getByLabelText("qty 1"), { key: "Enter" });
    fireEvent.keyDown(screen.getByLabelText("item 2"), { key: "Enter" });
    expect(screen.queryByLabelText("item 3")).toBeNull();
  });
});
