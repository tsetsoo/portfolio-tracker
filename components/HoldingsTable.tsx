"use client";

import { Fragment, useState } from "react";

import { formatMoney, formatSignedMoney } from "@/lib/format-money";
import { DataTable } from "@/components/ui/DataTable";
import { directionOf, toneClass } from "@/components/ui/Delta";
import type { ValuedHolding } from "@/lib/domain/types";
import type { CombinedCryptoHolding } from "@/lib/portfolio/combine-crypto";

type TableHolding = ValuedHolding &
  Partial<Pick<CombinedCryptoHolding, "parts" | "spotPrice" | "costPartial">>;

function PartialNote({ show }: { show?: boolean }) {
  if (!show) return null;
  return (
    <span
      className="mt-0.5 block text-[9px] text-faint"
      title="Some parts of this coin have no known cost; this covers the rest."
    >
      partial
    </span>
  );
}

interface HoldingsTableProps {
  holdings: TableHolding[];
  currency: string;
  /** When given, each row shows its share of this total as a micro-bar. */
  totalBase?: number;
}

function formatQuantity(quantity: number): string {
  return new Intl.NumberFormat("en", { maximumFractionDigits: 6 }).format(
    quantity,
  );
}

function PlCell({
  item,
  currency,
}: {
  item: TableHolding;
  currency: string;
}) {
  const pl = item.unrealizedPlBase;
  return (
    <td className={`numeric ${toneClass(directionOf(pl))}`}>
      {pl == null ? "—" : formatSignedMoney(pl, currency)}
      {item.unrealizedPlPct != null && (
        <span className="mt-0.5 block text-[9px] opacity-80">
          {item.unrealizedPlPct > 0 ? "+" : ""}
          {item.unrealizedPlPct.toFixed(2)}%
        </span>
      )}
      <PartialNote show={item.costPartial && pl != null} />
    </td>
  );
}

export function HoldingsTable({
  holdings,
  currency,
  totalBase,
}: HoldingsTableProps) {
  const [open, setOpen] = useState<Set<string>>(() => new Set());

  function toggle(id: string) {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  if (holdings.length === 0) {
    return (
      <p className="px-4 py-8 text-center text-xs text-dim">
        No holdings yet. Add a holding to begin tracking your portfolio.
      </p>
    );
  }

  return (
    <DataTable
      head={
        <tr>
          <th>Holding</th>
          <th className="numeric">Units</th>
          <th className="numeric">Cost / unit</th>
          <th className="numeric">Price</th>
          <th className="numeric">Cost basis</th>
          <th className="numeric">Value</th>
          <th className="numeric">P&amp;L</th>
        </tr>
      }
    >
      {holdings.map((item) => {
        const spotPrice =
          item.spotPrice !== undefined
            ? item.spotPrice
            : item.quantity > 0
              ? item.currentValueBase / item.quantity
              : null;
        const share =
          totalBase && totalBase > 0 ? item.currentValueBase / totalBase : null;

        const parts = item.parts ?? [];
        const expandable = parts.length > 1;
        const expanded = expandable && open.has(item.holding.id);

        return (
          <Fragment key={item.holding.id}>
            <tr>
              <td>
                {expandable ? (
                  <button
                    type="button"
                    className="group flex cursor-pointer items-start gap-1.5 text-left"
                    aria-expanded={expanded}
                    onClick={() => toggle(item.holding.id)}
                  >
                    <span
                      aria-hidden="true"
                      className={`mt-px font-mono text-[10px] text-faint transition-transform ${expanded ? "rotate-90" : ""}`}
                    >
                      ▸
                    </span>
                    <span>
                      <strong className="block font-mono text-xs font-semibold">
                        {item.holding.symbol ?? "MAN"}
                      </strong>
                      <span className="mt-0.5 block max-w-[220px] truncate text-[10px] text-dim group-hover:text-text">
                        {item.holding.name}
                      </span>
                    </span>
                  </button>
                ) : (
                  <>
                    <strong className="block font-mono text-xs font-semibold">
                      {item.holding.symbol ?? "MAN"}
                    </strong>
                    <span className="mt-0.5 block max-w-[220px] truncate text-[10px] text-dim">
                      {item.holding.name}
                    </span>
                  </>
                )}
              </td>
              <td className="numeric">{formatQuantity(item.quantity)}</td>
              <td className="numeric">
                {item.avgCostPerUnit == null
                  ? "—"
                  : formatMoney(item.avgCostPerUnit, currency)}
              </td>
              <td className="numeric">
                {spotPrice == null || item.currentValueBase === 0
                  ? "—"
                  : formatMoney(spotPrice, currency)}
              </td>
              <td className="numeric">
                {item.costBasisBase == null
                  ? "—"
                  : formatMoney(item.costBasisBase, currency)}
                <PartialNote
                  show={item.costPartial && item.costBasisBase != null}
                />
              </td>
              <td className="numeric font-semibold text-text">
                {formatMoney(item.currentValueBase, currency)}
                {share != null && (
                  <span
                    className="mt-1.5 ml-auto block h-[3px] w-14 overflow-hidden rounded-full bg-elevated"
                    aria-hidden="true"
                  >
                    <span
                      className="block h-full rounded-full bg-text/30"
                      style={{ width: `${Math.min(100, share * 100)}%` }}
                    />
                  </span>
                )}
              </td>
              <PlCell item={item} currency={currency} />
            </tr>
            {expanded &&
              parts.map((part) => (
                <tr key={part.holding.id} className="bg-elevated/40 text-dim">
                  <td className="!py-2 pl-8">
                    <span className="text-[11px]">{part.location}</span>
                  </td>
                  <td className="numeric !py-2">
                    {formatQuantity(part.quantity)}
                  </td>
                  <td className="numeric !py-2">
                    {part.avgCostPerUnit == null
                      ? "—"
                      : formatMoney(part.avgCostPerUnit, currency)}
                  </td>
                  <td className="numeric !py-2" />
                  <td className="numeric !py-2">
                    {part.costBasisBase == null
                      ? "—"
                      : formatMoney(part.costBasisBase, currency)}
                  </td>
                  <td className="numeric !py-2">
                    {formatMoney(part.currentValueBase, currency)}
                  </td>
                  <PlCell item={part} currency={currency} />
                </tr>
              ))}
          </Fragment>
        );
      })}
    </DataTable>
  );
}
