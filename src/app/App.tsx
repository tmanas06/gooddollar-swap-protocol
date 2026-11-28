"use client";

import { useState } from "react";
import BridgeCard from "./BridgeCard";
import SwapCard from "./SwapCard";

export default function App() {
  const [mode, setMode] = useState<"swap" | "bridge">("swap");
  return (
    <div className="flex w-full max-w-md flex-col items-center">
      <div className="mb-6 inline-flex rounded-full border border-[var(--line)] bg-[var(--card)] p-1" role="tablist">
        {(["swap", "bridge"] as const).map((m) => (
          <button
            key={m}
            role="tab"
            aria-selected={mode === m}
            onClick={() => setMode(m)}
            className={`rounded-full px-5 py-1.5 text-sm font-medium capitalize ${
              mode === m ? "bg-[var(--fg)] text-[var(--bg)]" : "text-[var(--muted)]"
            }`}
          >
            {m}
          </button>
        ))}
      </div>
      {/* Keep both mounted so in-flight transactions/tracking aren't lost when switching tabs. */}
      <div className={mode === "swap" ? "w-full" : "hidden"}>
        <SwapCard />
      </div>
      <div className={mode === "bridge" ? "w-full" : "hidden"}>
        <BridgeCard />
      </div>
    </div>
  );
}
