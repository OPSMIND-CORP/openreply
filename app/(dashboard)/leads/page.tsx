"use client";

/**
 * Leads
 *
 * One row per person the flows have talked to: what they answered, how the
 * flow rated them and whether it is waiting for Manuel.
 */

import { useCallback, useEffect, useState } from "react";
import { BellRing, Download, ExternalLink, Play } from "lucide-react";

interface LeadRow {
  id: string;
  username: string | null;
  igUserId: string;
  fields: Record<string, string>;
  lastResult: string | null;
  needsManuel: boolean;
  updatedAt: string;
  runId: string | null;
  runStatus: string | null;
  campaign: string | null;
  campaignId: string | null;
}

interface Detail {
  lead: LeadRow;
  run: {
    id: string;
    status: string;
    pausedReason: string | null;
    messages: { id: string; direction: "IN" | "OUT"; kind: string; text: string; createdAt: string }[];
  } | null;
}

interface Campaign {
  id: string;
  name: string;
}

const RESULT_LABEL: Record<string, string> = { viable: "Viable", no_viable: "Not viable" };

function ResultBadge({ result }: { result: string | null }) {
  if (!result) return <span className="text-xs text-muted">No result</span>;
  const good = result === "viable";
  return (
    <span
      className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
        good ? "bg-success/10 text-success" : "bg-zinc-500/10 text-muted"
      }`}
    >
      {RESULT_LABEL[result] ?? result}
    </span>
  );
}

export default function LeadsPage() {
  const [leads, setLeads] = useState<LeadRow[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [loading, setLoading] = useState(true);
  const [campaign, setCampaign] = useState("");
  const [result, setResult] = useState("");
  const [onlyNeeds, setOnlyNeeds] = useState(false);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const query = useCallback(() => {
    const p = new URLSearchParams();
    if (campaign) p.set("campaign", campaign);
    if (result) p.set("result", result);
    if (onlyNeeds) p.set("needsManuel", "true");
    return p;
  }, [campaign, result, onlyNeeds]);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/leads?${query()}`);
      const payload = await res.json();
      if (payload.success) setLeads(payload.data);
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(t);
  }, [load]);

  useEffect(() => {
    fetch("/api/automations", { cache: "no-store" })
      .then((r) => r.json())
      .then((p) => {
        if (p.success) setCampaigns((p.data as Campaign[]).map((c) => ({ id: c.id, name: c.name })));
      })
      .catch(() => {});
  }, []);

  async function open(id: string) {
    setNotice(null);
    const res = await fetch(`/api/leads?id=${id}`);
    const payload = await res.json();
    if (payload.success) {
      const row = leads.find((l) => l.id === id);
      setDetail({ lead: { ...(row as LeadRow), ...payload.data.lead }, run: payload.data.run });
    }
  }

  async function resume(runId: string) {
    setBusy(true);
    setNotice(null);
    const res = await fetch("/api/leads/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId }),
    });
    const payload = await res.json();
    setNotice(payload.success ? "The bot will pick the conversation back up." : payload.error ?? "Could not resume");
    setBusy(false);
    void load();
  }

  const csvHref = `/api/leads?${(() => {
    const p = query();
    p.set("format", "csv");
    return p;
  })()}`;

  const selectClass =
    "rounded border border-border bg-surface px-3 py-2 text-sm text-foreground outline-none focus:border-accent/40";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <select value={campaign} onChange={(e) => setCampaign(e.target.value)} className={selectClass} aria-label="Campaign">
          <option value="">All campaigns</option>
          {campaigns.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <select value={result} onChange={(e) => setResult(e.target.value)} className={selectClass} aria-label="Result">
          <option value="">Any result</option>
          <option value="viable">Viable</option>
          <option value="no_viable">Not viable</option>
          <option value="none">No result</option>
        </select>
        <label className="flex items-center gap-2 text-sm text-foreground">
          <input type="checkbox" checked={onlyNeeds} onChange={(e) => setOnlyNeeds(e.target.checked)} />
          Needs you
        </label>
        <a
          href={csvHref}
          className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm font-medium text-muted hover:text-foreground"
        >
          <Download className="h-4 w-4" />
          Export CSV
        </a>
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="panel overflow-hidden rounded">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-b border-border text-left">
                  {["Person", "Campaign", "Answers", "Result", "Updated"].map((h) => (
                    <th key={h} className="px-4 py-4 text-xs font-semibold uppercase tracking-wider text-muted">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {loading && (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-muted">
                      Loading...
                    </td>
                  </tr>
                )}
                {!loading && leads.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-muted">
                      No leads yet. They appear when a flow asks a question or reaches a Notify block.
                    </td>
                  </tr>
                )}
                {leads.map((l) => (
                  <tr
                    key={l.id}
                    onClick={() => void open(l.id)}
                    className={`cursor-pointer hover:bg-surface-hover ${detail?.lead.id === l.id ? "bg-surface-hover" : ""}`}
                  >
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-foreground">
                          {l.username ? `@${l.username}` : l.igUserId}
                        </span>
                        {l.needsManuel && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning">
                            <BellRing className="h-3 w-3" />
                            Needs you
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-muted">{l.campaign ?? "-"}</td>
                    <td className="px-4 py-3">
                      <div className="flex max-w-xs flex-wrap gap-1">
                        {Object.entries(l.fields).map(([k, v]) => (
                          <span key={k} className="rounded-full bg-zinc-500/10 px-2 py-0.5 text-xs text-foreground">
                            {k}: {v}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <ResultBadge result={l.lastResult} />
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                      {new Date(l.updatedAt).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <aside className="min-w-0">
          {detail ? (
            <div className="panel space-y-4 rounded p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-foreground">
                    {detail.lead.username ? `@${detail.lead.username}` : detail.lead.igUserId}
                  </p>
                  <p className="text-xs text-muted">{detail.lead.campaign ?? "No campaign"}</p>
                </div>
                <ResultBadge result={detail.lead.lastResult} />
              </div>
              {detail.lead.username && (
                <a
                  href={`https://ig.me/m/${encodeURIComponent(detail.lead.username)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 text-sm text-accent hover:underline"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open the Instagram conversation
                </a>
              )}
              {detail.run?.status === "PAUSED" && (
                <div className="rounded border border-warning/30 bg-warning/5 p-3">
                  <p className="text-xs text-muted">
                    The bot is paused
                    {detail.run.pausedReason === "manual" ? " because you wrote by hand." : "."}
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void resume(detail.run!.id)}
                    className="mt-2 inline-flex items-center gap-1.5 rounded bg-accent px-3 py-1.5 text-sm font-semibold text-white hover:bg-accent-hover disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" />
                    Resume bot
                  </button>
                </div>
              )}
              {notice && <p className="text-xs text-muted">{notice}</p>}
              <div className="max-h-[480px] space-y-2 overflow-y-auto">
                {detail.run?.messages.length ? (
                  detail.run.messages.map((m) => (
                    <p
                      key={m.id}
                      className={`max-w-[85%] whitespace-pre-line rounded-2xl px-3 py-2 text-[13px] leading-[19px] ${
                        m.direction === "OUT"
                          ? "ml-auto bg-accent/10 text-foreground"
                          : "bg-zinc-500/10 text-foreground"
                      }`}
                    >
                      {m.text}
                    </p>
                  ))
                ) : (
                  <p className="text-sm text-muted">No messages stored for this lead.</p>
                )}
              </div>
            </div>
          ) : (
            <div className="panel rounded p-6 text-center text-sm text-muted">
              Pick a lead to see the conversation.
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
