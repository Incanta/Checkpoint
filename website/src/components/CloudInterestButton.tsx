"use client";

import { useState } from "react";
import CloudInterestModal from "./CloudInterestModal";

export default function CloudInterestButton() {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="group flex items-center gap-2 rounded-full glass px-8 py-3.5 text-base font-semibold text-foreground transition-all hover:bg-surface-hover hover:scale-[1.02] cursor-pointer"
      >
        <svg
          className="w-5 h-5"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M2.25 15a4.5 4.5 0 004.5 4.5H18a3.75 3.75 0 001.332-7.257 3 3 0 00-3.758-3.848 5.25 5.25 0 00-10.233 2.33A4.502 4.502 0 002.25 15z"
          />
        </svg>
        Checkpoint Cloud
      </button>
      <CloudInterestModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}
