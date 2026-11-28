"use client";

import { useEffect, useRef, useState } from "react";

export type SortOption = "default" | "views" | "season-new" | "season-old" | "opr";

const OPTIONS: { value: SortOption; label: string }[] = [
  { value: "views", label: "Most viewed" },
  { value: "season-new", label: "Newest season" },
  { value: "season-old", label: "Oldest season" },
  { value: "opr", label: "Highest OPR" },
];

// Closed by default. Picking the already-active option clears it back to
// "default" (the library's normal order), matching "if nothing is picked,
// keep the current order."
export default function SortMenu({ value, onChange }: { value: SortOption; onChange: (next: SortOption) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [open]);

  const activeLabel = OPTIONS.find((o) => o.value === value)?.label;

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((v) => !v)}
        className={
          "inline-flex items-center gap-1.5 rounded-sm border px-3 py-2 text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
          (value !== "default"
            ? "border-accent bg-accent-soft text-accent"
            : "border-border-strong bg-surface text-text hover:border-accent/50 hover:text-accent")
        }
      >
        {activeLabel ? `Sort: ${activeLabel}` : "Sort"}
        <svg width="10" height="10" viewBox="0 0 10 6" fill="none" aria-hidden="true">
          <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open && (
        <div role="menu" className="absolute right-0 z-20 mt-1 w-48 rounded-md border border-border bg-surface py-1 shadow-lg">
          {OPTIONS.map((o) => (
            <button
              key={o.value}
              type="button"
              role="menuitemradio"
              aria-checked={value === o.value}
              onClick={() => {
                onChange(value === o.value ? "default" : o.value);
                setOpen(false);
              }}
              className={
                "flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-bg " +
                (value === o.value ? "font-semibold text-accent" : "text-text")
              }
            >
              {o.label}
              {value === o.value && (
                <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 10.5 8 14.5 16 6" />
                </svg>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
