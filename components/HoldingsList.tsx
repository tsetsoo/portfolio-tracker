"use client";

import { useState } from "react";

import { formatMoney, formatSignedMoney } from "@/lib/format-money";
import { directionOf, toneClass } from "@/components/ui/Delta";
import type { ValuedHolding } from "@/lib/domain/types";
import type { CombinedCryptoHolding } from "@/lib/portfolio/combine-crypto";

interface HoldingsListProps {
  holdings: Array<
    ValuedHolding &
      Partial<Pick<CombinedCryptoHolding, "parts" | "costPartial">>
  >;
  currency: string;
}

export function HoldingsList({ holdings, currency }: HoldingsListProps) {
  const [open, setOpen] = useState<string | null>(null);

  if (holdings.length === 0) {
    return (
      <p className="px-4 py-8 text-center text-xs text-dim">
        No holdings yet. Add a holding to begin tracking your portfolio.
      </p>
    );
  }

  return (
    <ul>
      {holdings.map((item) => {
        const pl = item.unrealizedPlBase;
        const direction = directionOf(pl);
        const parts = item.parts ?? [];
        const expandable = parts.length > 1;
        const expanded = expandable && open === item.holding.id;

        return (
          <li
            key={item.holding.id}
            className="border-b border-line last:border-b-0"
          >
            <div
              className={`flex items-center justify-between gap-3 px-4 py-3.5 ${expandable ? "cursor-pointer" : ""}`}
              role={expandable ? "button" : undefined}
              tabIndex={expandable ? 0 : undefined}
              aria-expanded={expandable ? expanded : undefined}
              onClick={
                expandable
                  ? () => setOpen(expanded ? null : item.holding.id)
                  : undefined
              }
              onKeyDown={
                expandable
                  ? (event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setOpen(expanded ? null : item.holding.id);
                      }
                    }
                  : undefined
              }
            >
              <div className="min-w-0">
                <span className="font-mono text-[13px] font-semibold">
                  {item.holding.symbol ?? "MAN"}
                </span>
                <p className="mt-0.5 max-w-[190px] truncate text-[11px] text-dim">
                  {item.holding.name}
                </p>
              </div>
              <div className="grid justify-items-end">
                <strong className="font-mono text-[13px] font-semibold tabular-nums">
                  {formatMoney(item.currentValueBase, currency)}
                </strong>
                <span
                  className={`mt-0.5 font-mono text-[10px] tabular-nums ${toneClass(direction)}`}
                >
                  {pl == null ? "—" : formatSignedMoney(pl, currency)}
                  {item.costPartial && pl != null && (
                    <span className="ml-1 text-faint">partial</span>
                  )}
                </span>
              </div>
            </div>
            {expanded && (
              <ul className="bg-elevated/40 px-4 pb-3">
                {parts.map((part) => (
                  <li
                    key={part.holding.id}
                    className="flex items-center justify-between gap-3 py-1.5 text-[11px] text-dim"
                  >
                    <span className="min-w-0 truncate">
                      {part.location}
                      <span className="ml-2 font-mono text-faint">
                        {new Intl.NumberFormat("en", {
                          maximumFractionDigits: 6,
                        }).format(part.quantity)}
                      </span>
                    </span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(part.currentValueBase, currency)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}
