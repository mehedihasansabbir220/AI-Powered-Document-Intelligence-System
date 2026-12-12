"use client";
import Link from "next/link";
import { useState } from "react";
import { Card, Empty, ErrorNote, Loading, PageHeader, ProgressBar, Stat, StatusBadge } from "@/components/ui";
import { useApi } from "@/lib/api";
import { dateTime, pct } from "@/lib/format";

interface Job { id: string; document_id: string; run_id: string; stage: string; status: string; attempts: number; max_attempts: number; progress_percent: string; error_message: string | null; started_at: string | null; finished_at: string | null; created_at: string; original_filename: string }
interface Resp { data: Job[]; queue: Record<string, number> | null }

export default function JobsPage() {
  const [status, setStatus] = useState("");
  const { data, error, loading } = useApi<Resp>(`/api/processing/jobs?page_size=100${status ? `&status=${status}` : ""}`, { pollMs: 3000 });
  const duration = (j: Job) => (j.started_at && j.finished_at ? `${((new Date(j.finished_at).getTime() - new Date(j.started_at).getTime()) / 1000).toFixed(1)}s` : "");
  return (
    <>
      <PageHeader title="Processing jobs" description="BullMQ stage jobs with retries, exponential backoff, timeouts and dead-letter handling." />
      <div className="space-y-6">
        {data?.queue ? (
          <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
            <Stat label="Waiting" value={data.queue.waiting ?? 0} />
            <Stat label="Active" value={data.queue.active ?? 0} />
            <Stat label="Delayed (backoff)" value={data.queue.delayed ?? 0} />
            <Stat label="Failed" value={data.queue.failed ?? 0} tone={data.queue.failed ? "red" : undefined} />
            <Stat label="Completed" value={data.queue.completed ?? 0} tone="green" />
          </div>
        ) : data && <ErrorNote error={{ message: "Queue (Redis) is unreachable." }} />}
        <Card actions={
          <select className="input max-w-[12rem]" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All statuses</option>{["queued", "running", "completed", "failed", "rate_limited", "skipped", "dead_letter"].map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
          </select>
        } title="Stage jobs">
          <ErrorNote error={error} />
          {loading && !data ? <Loading /> : !data?.data.length ? <Empty>No jobs.</Empty> : (
            <div className="overflow-x-auto">
              <table className="table">
                <thead><tr><th>Document</th><th>Stage</th><th>Status</th><th className="w-32">Progress</th><th>Attempts</th><th>Duration</th><th>Error</th><th>Created</th></tr></thead>
                <tbody>
                  {data.data.map((j) => (
                    <tr key={j.id}>
                      <td><Link className="text-brand-700 hover:underline" href={`/documents/${j.document_id}`}>{j.original_filename}</Link></td>
                      <td className="font-mono text-xs">{j.stage}</td>
                      <td><StatusBadge status={j.status} /></td>
                      <td><ProgressBar value={pct(j.progress_percent)} tone={["failed", "dead_letter"].includes(j.status) ? "red" : j.status === "rate_limited" ? "amber" : "brand"} /></td>
                      <td>{j.attempts}/{j.max_attempts}</td>
                      <td className="text-xs">{duration(j)}</td>
                      <td className="max-w-xs truncate text-xs text-red-600" title={j.error_message ?? ""}>{j.error_message}</td>
                      <td className="text-xs text-slate-500">{dateTime(j.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
