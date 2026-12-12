"use client";
import { Badge, Card, ErrorNote, Loading, PageHeader } from "@/components/ui";
import { useApi } from "@/lib/api";

interface Settings {
  ai: { provider: string; model: string | null; api_key_configured: boolean; free_tier_only: boolean; free_tier_allowlist: string[]; model_allowed: boolean; max_pages_per_request: number; min_interval_ms: number };
  processing: Record<string, number>;
  services: { document_engine: string };
  embeddings: { provider: string; model: string; dimensions: number };
}

const Row = ({ k, v }: { k: string; v: React.ReactNode }) => (<div className="flex justify-between gap-4 border-b border-slate-100 py-2 text-sm last:border-0"><span className="text-slate-500">{k}</span><span className="text-right font-medium">{v}</span></div>);

export default function SettingsPage() {
  const { data, error, loading } = useApi<Settings>("/api/settings");
  if (loading && !data) return <Loading />;
  return (
    <>
      <PageHeader title="Settings" description="Read-only configuration status. Secrets are never displayed; configuration is managed via environment variables." />
      <ErrorNote error={error} />
      {data && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="AI extraction (zero-paid-AI policy)">
            <Row k="Provider" v={data.ai.provider} />
            <Row k="Model" v={data.ai.model ?? <Badge tone="red">not set</Badge>} />
            <Row k="API key" v={data.ai.api_key_configured ? <Badge tone="green">configured</Badge> : <Badge tone="red">missing</Badge>} />
            <Row k="Free tier only" v={data.ai.free_tier_only ? <Badge tone="green">enforced</Badge> : <Badge tone="red">disabled — extraction refused</Badge>} />
            <Row k="Model on free-tier allowlist" v={data.ai.model_allowed ? <Badge tone="green">yes</Badge> : <Badge tone="red">no — extraction refused</Badge>} />
            <Row k="Allowlist" v={<span className="font-mono text-xs">{data.ai.free_tier_allowlist.join(", ")}</span>} />
            <Row k="Pages per request" v={data.ai.max_pages_per_request} />
            <Row k="Min. interval between requests" v={`${data.ai.min_interval_ms} ms`} />
            <p className="mt-3 text-xs text-slate-500">There is no fallback provider. When the free quota is exhausted, documents are paused (status “rate limited”) with progress saved, and can be resumed later.</p>
          </Card>
          <div className="space-y-6">
            <Card title="Services">
              <Row k="Document engine (FastAPI)" v={data.services.document_engine === "ok" ? <Badge tone="green">ok</Badge> : <Badge tone="red">unreachable</Badge>} />
              <Row k="Embeddings" v={`${data.embeddings.provider}`} />
              <Row k="Embedding model" v={<span className="font-mono text-xs">{data.embeddings.model} ({data.embeddings.dimensions}d)</span>} />
            </Card>
            <Card title="Processing">
              {Object.entries(data.processing).map(([k, v]) => <Row key={k} k={k.replace(/_/g, " ")} v={v} />)}
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
