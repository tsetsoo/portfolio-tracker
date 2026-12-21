import Link from "next/link";

import type { SyncProblem } from "@/lib/sync/health";

function formatWhen(iso: string | null): string {
  if (!iso) return "never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function describe(problem: SyncProblem): string {
  if (problem.kind === "failed") {
    return `sync failed ${formatWhen(problem.failedAt)}: ${problem.error ?? "unknown error"}. Last good sync: ${formatWhen(problem.lastSuccessAt)}.`;
  }
  return `has not synced since ${formatWhen(problem.lastSuccessAt)}.`;
}

/** Warns on the overview when a broker sync is failing, so its numbers may be old. */
export function SyncProblemsBanner({ problems }: { problems: SyncProblem[] }) {
  if (problems.length === 0) return null;
  return (
    <aside
      role="alert"
      className="flex items-start gap-3 rounded-card border border-loss/30 bg-loss/8 px-4 py-3"
    >
      <span
        aria-hidden="true"
        className="mt-px inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-loss/50 text-[11px] font-bold text-loss"
      >
        !
      </span>
      <div className="grid min-w-0 gap-1 text-xs text-dim">
        {problems.map((problem) => (
          <p key={problem.source} className="break-words">
            <strong className="font-semibold text-loss">{problem.label}</strong>{" "}
            {describe(problem)}
          </p>
        ))}
        <p>
          Holdings from it may be out of date.{" "}
          <Link href="/import" className="font-semibold text-text underline underline-offset-2">
            Open broker sync
          </Link>
        </p>
      </div>
    </aside>
  );
}
