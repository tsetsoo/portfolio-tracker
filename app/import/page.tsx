import { ImportWizard } from "@/components/ImportWizard";
import { PastImports } from "@/components/PastImports";
import { SyncPanel } from "@/components/SyncPanel";
import { Page, PageHeader } from "@/components/ui/PageHeader";
import { getDb } from "@/lib/db/client";
import { listImportBatches } from "@/lib/import/batches";
import { lastSyncRun, syncConfigured } from "@/lib/sync/run";
import { syncHour } from "@/lib/sync/scheduler";

export const dynamic = "force-dynamic";

export default function ImportPage() {
  const db = getDb();
  const batches = listImportBatches(db);
  const syncSources = (["ibkr", "revolutx"] as const).map((source) => ({
    source,
    configured: syncConfigured(source),
    lastRun: lastSyncRun(db, source),
  }));

  return (
    <Page width="narrow">
      <PageHeader
        eyebrow="Broker activity"
        title="Import trades"
        description="Sync Interactive Brokers and Revolut X automatically, or upload Interactive Brokers, Binance, Crypto.com or Revolut X CSVs, preview buys, skip duplicates, then commit lots in one transaction."
      />

      <SyncPanel hour={syncHour()} sources={syncSources} />
      <ImportWizard />
      <PastImports batches={batches} />
    </Page>
  );
}
