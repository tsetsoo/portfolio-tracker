"use client";

import { useState, useTransition } from "react";

import { runSyncAction, type SyncSourceStatus } from "@/app/actions/sync";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { SectionHeading } from "@/components/ui/SectionHeading";
import type { SyncRun, SyncSourceKey } from "@/lib/sync/run";

const LABELS: Record<SyncSourceKey, string> = {
  ibkr: "Interactive Brokers",
  revolutx: "Revolut X",
};

const SETUP: Record<SyncSourceKey, string> = {
  ibkr: "Set IBKR_FLEX_TOKEN and IBKR_FLEX_QUERY_ID in the server's env file (see README → Automatic sync).",
  revolutx:
    "Set REVOLUTX_API_KEY and REVOLUTX_PRIVATE_KEY_PATH in the server's env file (see README → Automatic sync).",
};

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function describeRun(run: SyncRun): string {
  const when = formatWhen(run.startedAt);
  if (!run.ok) return `${when} · failed: ${run.error ?? "unknown error"}`;
  const s = run.summary;
  if (!s) return `${when} · done`;
  const counts = `${s.inserted} new · ${s.updated} updated · ${s.removed} removed · ${s.unchanged} unchanged`;
  return run.dryRun ? `${when} · preview: would make ${counts}` : `${when} · ${counts}`;
}

function SourceRow({ status }: { status: SyncSourceStatus }) {
  const [run, setRun] = useState<SyncRun | null>(status.lastRun);
  const [isPending, startTransition] = useTransition();
  const [busy, setBusy] = useState<"preview" | "sync" | null>(null);

  function start(dryRun: boolean) {
    setBusy(dryRun ? "preview" : "sync");
    startTransition(async () => {
      try {
        setRun(await runSyncAction(status.source, dryRun));
      } catch (error) {
        setRun({
          id: "local",
          source: status.source,
          startedAt: new Date().toISOString(),
          finishedAt: null,
          ok: false,
          dryRun,
          summary: null,
          error: error instanceof Error ? error.message : "Sync failed",
        });
      } finally {
        setBusy(null);
      }
    });
  }

  return (
    <li className="grid gap-2 rounded-lg border border-line bg-elevated/40 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{LABELS[status.source]}</h3>
        {status.configured && (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={isPending} onClick={() => start(true)}>
              {busy === "preview" ? "Checking…" : "Preview"}
            </Button>
            <Button variant="primary" disabled={isPending} onClick={() => start(false)}>
              {busy === "sync" ? "Syncing…" : "Sync now"}
            </Button>
          </div>
        )}
      </div>
      {!status.configured ? (
        <p className="text-[11px] text-dim">Not set up. {SETUP[status.source]}</p>
      ) : (
        <>
          <p className={`text-[11px] ${run && !run.ok ? "text-loss" : "text-dim"}`}>
            {run ? describeRun(run) : "Not synced yet."}
          </p>
          {isPending && status.source === "revolutx" && (
            <p className="text-[11px] text-faint">
              Revolut X sends history 30 days at a time, so this can take a few minutes.
            </p>
          )}
          {run?.ok && run.dryRun && (run.summary?.changes?.length ?? 0) > 0 && (
            <ul className="grid gap-0.5 font-mono text-[11px] text-faint">
              {run.summary!.changes!.map((change, index) => (
                <li key={index}>
                  {change.action === "insert" ? "+" : change.action === "remove" ? "−" : "~"}{" "}
                  {change.symbol} {change.quantity}
                </li>
              ))}
            </ul>
          )}
          {run?.ok && (run.summary?.warnings.length ?? 0) > 0 && (
            <details className="text-[11px] text-dim">
              <summary className="cursor-pointer">
                {run.summary!.warnings.length} note(s)
              </summary>
              <ul className="mt-1 grid gap-0.5">
                {run.summary!.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </li>
  );
}

export function SyncPanel({
  hour,
  sources,
}: {
  hour: number;
  sources: SyncSourceStatus[];
}) {
  return (
    <Card className="mb-4">
      <SectionHeading
        eyebrow="Automatic"
        title="Broker sync"
        meta={`daily after ${String(hour).padStart(2, "0")}:00`}
      />
      <p className="px-5 pt-4 text-[11px] leading-relaxed text-dim">
        Each sync makes the broker&apos;s lots match what it holds now: new
        positions are added, sold ones removed. Manual lots and other brokers
        are left alone. Preview shows the changes without making them.
      </p>
      <ul className="grid gap-3 p-5">
        {sources.map((status) => (
          <SourceRow key={status.source} status={status} />
        ))}
      </ul>
    </Card>
  );
}
