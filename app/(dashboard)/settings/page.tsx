"use client";

import { Suspense, useEffect, useState } from "react";
import type { AccountOption } from "@/components/account-select";
import { InstagramConnectNotice } from "@/components/instagram-connect-notice";

interface SettingsData {
  workspace: {
    name: string;
    dmsSentThisPeriod: number;
  };
  instagramAccount: {
    id: string;
    username: string;
    instagramId: string;
    tokenExpiresAt: string | null;
    webhookSubscribed: boolean;
  } | null;
  instagramAccounts: Array<
    AccountOption & {
      tokenExpiresAt: string | null;
      webhookSubscribed: boolean;
    }
  >;
}

interface WorkspaceMembersData {
  currentUserRole: "OWNER" | "ADMIN" | "MEMBER";
  members: Array<{
    id: string;
    role: "OWNER" | "ADMIN" | "MEMBER";
    createdAt: string;
    user: {
      id: string;
      email: string | null;
      name: string | null;
    };
  }>;
  invitations: Array<{
    id: string;
    email: string;
    role: "OWNER" | "ADMIN" | "MEMBER";
    inviteUrl: string;
    expiresAt: string;
  }>;
}

function NotifySection() {
  const [loaded, setLoaded] = useState(false);
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    fetch("/api/workspace/notify")
      .then((r) => r.json())
      .then((p) => {
        if (!p.success) return;
        setUrl(p.data.url ?? "");
        setSecret(p.data.secret ?? null);
        setCanManage(p.data.canManage);
      })
      .finally(() => setLoaded(true));
  }, []);

  async function save(regenerateSecret = false) {
    setBusy(true);
    setMessage(null);
    const res = await fetch("/api/workspace/notify", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: url.trim() || null, regenerateSecret }),
    });
    const p = await res.json();
    if (p.success) {
      setSecret(p.data.secret);
      setMessage({ ok: true, text: p.data.url ? "Saved" : "Notifications turned off" });
    } else {
      setMessage({ ok: false, text: p.error ?? "Could not save" });
    }
    setBusy(false);
  }

  if (!loaded) return null;

  return (
    <section className="panel rounded p-4 sm:p-6">
      <h2 className="text-base font-semibold mb-2">Lead notifications</h2>
      <p className="mb-6 text-xs text-muted">
        When a flow reaches a &ldquo;Notify me&rdquo; block, OpenReply sends the lead and the
        conversation as JSON to this URL. Each request carries an{" "}
        <code>X-OpenReply-Timestamp</code> (unix seconds) header and an{" "}
        <code>X-OpenReply-Signature</code> header: <code>sha256=</code> plus the HMAC-SHA256 of{" "}
        <code>{"<timestamp>.<body>"}</code>, using the secret below. Reject old timestamps to avoid replays.
      </p>
      <div className="space-y-3">
        <label className="block text-sm font-medium text-foreground" htmlFor="notify-url">
          Notify webhook URL
        </label>
        <input
          id="notify-url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          disabled={!canManage}
          placeholder="https://example.com/hooks/openreply"
          className="w-full rounded border border-border bg-surface px-4 py-2 text-sm text-foreground outline-none transition-colors focus:border-accent/40 disabled:opacity-60"
        />
        {secret && (
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">Signing secret</p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded border border-border bg-surface px-3 py-2 text-xs">
                {secret}
              </code>
              <button
                type="button"
                onClick={() => void navigator.clipboard?.writeText(secret)}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:text-foreground"
              >
                Copy
              </button>
              {canManage && (
                <button
                  type="button"
                  onClick={() => save(true)}
                  disabled={busy}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:text-foreground disabled:opacity-50"
                >
                  Regenerate
                </button>
              )}
            </div>
          </div>
        )}
        {canManage && (
          <div className="flex items-center gap-3 pt-1">
            <button
              type="button"
              onClick={() => save(false)}
              disabled={busy}
              className="rounded bg-accent px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:opacity-50"
            >
              {busy ? "Saving..." : "Save"}
            </button>
            {message && (
              <span className={`text-sm ${message.ok ? "text-success" : "text-error"}`}>
                {message.text}
              </span>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function AiSection() {
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [cap, setCap] = useState("");
  const [maxCalls, setMaxCalls] = useState("");
  const [hasSecret, setHasSecret] = useState(false);
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [usage, setUsage] = useState<{ month: string; spentUsd: number; calls: number } | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  function apply(d: {
    capUsd: number;
    maxCalls: number;
    hasSecret: boolean;
    month: string;
    spentUsd: number;
    calls: number;
    canManage: boolean;
  }, keepInputs = false) {
    if (!keepInputs) {
      setCap(String(d.capUsd));
      setMaxCalls(String(d.maxCalls));
    }
    setHasSecret(d.hasSecret);
    setUsage({ month: d.month, spentUsd: d.spentUsd, calls: d.calls });
    setCanManage(d.canManage);
  }

  useEffect(() => {
    fetch("/api/workspace/ai")
      .then((r) => r.json())
      .then((p) => {
        if (p.success) apply(p.data);
        else setLoadFailed(true);
      })
      .catch(() => setLoadFailed(true))
      .finally(() => setLoaded(true));
  }, []);

  async function save(body: { capUsd?: number; maxCalls?: number; rotateSecret?: boolean }) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/workspace/ai", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const p = await res.json();
      if (p.success) {
        // Rotating the secret must not throw away limits typed but not saved yet.
        apply(p.data, Boolean(body.rotateSecret));
        // Saving limits must not hide a secret that was shown but not copied yet.
        if (body.rotateSecret) setNewSecret(p.data.newSecret ?? null);
        setMessage({ ok: true, text: body.rotateSecret ? "Secret generated" : "Saved" });
      } else {
        setMessage({ ok: false, text: p.error ?? "Could not save" });
      }
    } catch {
      setMessage({ ok: false, text: "Could not save" });
    }
    setBusy(false);
  }

  function saveLimits() {
    const capUsd = Number(cap);
    const calls = Number(maxCalls);
    if (cap.trim() === "" || maxCalls.trim() === "" || !Number.isFinite(capUsd) || !Number.isFinite(calls)) {
      return setMessage({ ok: false, text: "Enter a number in both fields" });
    }
    void save({ capUsd, maxCalls: calls });
  }

  function rotate() {
    if (
      hasSecret &&
      !confirm("Rotate the signing secret? The n8n workflow stops working until you paste the new one there.")
    ) {
      return;
    }
    void save({ rotateSecret: true });
  }

  if (!loaded) return null;

  const input =
    "w-full rounded border border-border bg-surface px-4 py-2 text-sm text-foreground outline-none transition-colors focus:border-accent/40 disabled:opacity-60";

  return (
    <section className="panel rounded p-4 sm:p-6">
      <h2 className="text-base font-semibold mb-2">AI blocks (n8n)</h2>
      <p className="mb-6 text-xs text-muted">
        AI blocks call your n8n workflow. Each request is signed with the secret below so n8n can reject anything
        else. When this month&apos;s spend or number of calls reaches its limit, AI blocks stop calling n8n and the
        conversation leaves through their Error output.
      </p>
      {loadFailed && <p className="text-sm text-error">Could not load the AI settings. Reload the page to try again.</p>}
      <div className={`space-y-4 ${loadFailed ? "hidden" : ""}`}>
        {usage && (
          <div className="rounded border border-border bg-surface/70 p-3 text-sm">
            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
              This month ({usage.month})
            </p>
            <p className="mt-1 text-foreground">
              ${usage.spentUsd.toFixed(2)} spent, {usage.calls.toLocaleString("en-US")} calls
            </p>
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label className="block text-sm font-medium text-foreground" htmlFor="ai-cap">
              AI monthly cap (USD)
            </label>
            <input
              id="ai-cap"
              type="number"
              min={0}
              max={10000}
              step="0.01"
              value={cap}
              onChange={(e) => setCap(e.target.value)}
              disabled={!canManage}
              className={input}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-sm font-medium text-foreground" htmlFor="ai-calls">
              AI max calls / month
            </label>
            <input
              id="ai-calls"
              type="number"
              min={0}
              max={1000000}
              step="1"
              value={maxCalls}
              onChange={(e) => setMaxCalls(e.target.value)}
              disabled={!canManage}
              className={input}
            />
          </div>
        </div>
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">AI signing secret</p>
          {newSecret ? (
            <div className="space-y-2 rounded border border-accent/30 bg-accent/5 p-3">
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded border border-border bg-surface px-3 py-2 text-xs">
                  {newSecret}
                </code>
                <button
                  type="button"
                  onClick={() => void navigator.clipboard?.writeText(newSecret)}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:text-foreground"
                >
                  Copy
                </button>
              </div>
              <p className="text-xs text-foreground">
                Copy it now and paste it in n8n (the Crypto credential of the HMAC node). It is not shown again.
              </p>
            </div>
          ) : (
            <p className="text-xs text-muted">
              {hasSecret
                ? "A secret is set. For safety it is never shown again."
                : "No secret yet. Generate one before publishing a flow with an AI block."}
            </p>
          )}
          {canManage && (
            <div className="pt-1">
              <button
                type="button"
                onClick={rotate}
                disabled={busy}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:text-foreground disabled:opacity-50"
              >
                {hasSecret ? "Rotate secret" : "Generate secret"}
              </button>
              {hasSecret && (
                <p className="mt-1 text-xs text-muted">
                  Rotating invalidates the old one: update the secret in n8n too, or AI blocks will fail.
                </p>
              )}
            </div>
          )}
        </div>
        {canManage ? (
          <div className="flex items-center gap-3 pt-1">
            <button
              type="button"
              onClick={saveLimits}
              disabled={busy}
              className="rounded bg-accent px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:opacity-50"
            >
              {busy ? "Saving..." : "Save limits"}
            </button>
            {message && (
              <span className={`text-sm ${message.ok ? "text-success" : "text-error"}`}>{message.text}</span>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted">Only owners and admins can change these settings.</p>
        )}
      </div>
    </section>
  );
}

export default function SettingsPage() {
  const [data, setData] = useState<SettingsData | null>(null);
  const [membersData, setMembersData] = useState<WorkspaceMembersData | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"ADMIN" | "MEMBER">("MEMBER");
  const [memberError, setMemberError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      fetch("/api/dashboard/stats").then((res) => res.json()),
      fetch("/api/workspace/members").then((res) => res.json()),
    ])
      .then(([statsPayload, membersPayload]) => {
        if (statsPayload.success) setData(statsPayload.data);
        if (membersPayload.success) setMembersData(membersPayload.data);
      })
      .finally(() => setLoading(false));
  }, []);

  async function refreshMembers() {
    const res = await fetch("/api/workspace/members");
    const payload = await res.json();
    if (payload.success) setMembersData(payload.data);
  }

  async function disconnectInstagram(instagramAccountId: string) {
    if (!confirm("Disconnect Instagram? Campaigns for this account will stop sending DMs.")) {
      return;
    }

    setBusy(`disconnect:${instagramAccountId}`);
    await fetch("/api/instagram/disconnect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instagramAccountId }),
    });
    window.location.reload();
  }

  async function inviteMember(event: React.FormEvent) {
    event.preventDefault();
    setMemberError(null);
    setBusy("invite");
    const res = await fetch("/api/workspace/members", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: inviteEmail, role: inviteRole }),
    });
    const payload = await res.json();
    if (payload.success) {
      setMembersData(payload.data);
      setInviteEmail("");
    } else {
      setMemberError(payload.error ?? "Could not invite member");
    }
    setBusy(null);
  }

  async function removeInvitation(invitationId: string) {
    setBusy(`invite:${invitationId}`);
    await fetch("/api/workspace/members", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invitationId }),
    });
    await refreshMembers();
    setBusy(null);
  }

  if (loading) {
    return <div className="panel rounded p-8 h-64" />;
  }

  const accounts = data?.instagramAccounts ?? [];
  const canManageMembers =
    membersData?.currentUserRole === "OWNER" ||
    membersData?.currentUserRole === "ADMIN";

  return (
    <div className="max-w-2xl mx-auto space-y-8">
      {/* Surfaces the ?instagram= code the OAuth routes redirect back with.
          Needs a Suspense boundary: useSearchParams in a prerendered client
          page fails the production build without one. */}
      <Suspense fallback={null}>
        <InstagramConnectNotice />
      </Suspense>

      <section className="panel rounded p-4 sm:p-6">
        <h2 className="text-base font-semibold mb-6">Instagram Connection</h2>

        <div className="space-y-4">
          <div className="flex items-center justify-between gap-3 py-3 border-b border-border">
            <div>
              <p className="text-sm font-medium text-foreground">Status</p>
              <p className="text-xs text-muted mt-0.5">
                Comment webhooks and private replies depend on this connection.
              </p>
            </div>
            <span
              className={`px-3 py-1.5 rounded-full text-xs font-medium ${
                accounts.length > 0
                  ? "bg-success/10 text-success"
                  : "bg-warning/10 text-warning"
              }`}
            >
              {accounts.length > 0 ? "Connected" : "Not connected"}
            </span>
          </div>

          <div className="flex items-center justify-between gap-3 py-3 border-b border-border">
            <div>
              <p className="text-sm font-medium text-foreground">Accounts</p>
              <p className="text-xs text-muted mt-0.5">
                {accounts.length} connected Instagram profile
                {accounts.length === 1 ? "" : "s"}
              </p>
            </div>
            <span className="text-sm text-muted">
              {accounts.length > 0 ? `${accounts.length} connected` : "None"}
            </span>
          </div>

          <div className="space-y-3 py-3">
            {accounts.length === 0 && (
              <p className="text-sm text-muted">
                Connect an Instagram professional account to launch campaigns.
              </p>
            )}
            {accounts.map((account) => (
              <div
                key={account.id}
                className="flex flex-col gap-3 rounded border border-border bg-surface/70 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <p className="text-sm font-semibold text-foreground">
                    @{account.username}
                  </p>
                  <p className="mt-1 text-xs text-muted">
                    Token expires{" "}
                    {account.tokenExpiresAt
                      ? new Date(account.tokenExpiresAt).toLocaleDateString()
                      : "not available"}{" "}
                    · {account.webhookSubscribed ? "Webhook ready" : "Webhook pending"}
                  </p>
                </div>
                <button
                  onClick={() => disconnectInstagram(account.id)}
                  disabled={busy === `disconnect:${account.id}`}
                  className="inline-flex items-center justify-center rounded border border-error/20 px-4 py-2 text-sm font-medium text-error transition-all hover:border-error/40 hover:bg-error/10 disabled:opacity-50"
                >
                  {busy === `disconnect:${account.id}`
                    ? "Disconnecting..."
                    : "Disconnect"}
                </button>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-6 pt-4 border-t border-border flex gap-3">
          <a
            href="/api/instagram/connect"
            className="px-4 py-2 rounded text-sm font-medium transition-colors bg-accent text-white hover:bg-accent-hover"
          >
            {accounts.length > 0 ? "Connect another account" : "Connect Instagram"}
          </a>
        </div>
      </section>

      <section className="panel rounded p-4 sm:p-6">
        <h2 className="text-base font-semibold mb-6">Team</h2>
        <div className="space-y-3">
          {membersData?.members.map((member) => (
            <div
              key={member.id}
              className="flex items-center justify-between gap-4 border-b border-border py-3 last:border-0"
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">
                  {member.user.name ?? member.user.email ?? "Unknown member"}
                </p>
                <p className="text-xs text-muted">{member.user.email}</p>
              </div>
              <span className="rounded-full border border-border px-3 py-1 text-xs font-semibold text-muted">
                {member.role}
              </span>
            </div>
          ))}
        </div>

        {membersData?.invitations.length ? (
          <div className="mt-6 border-t border-border pt-4">
            <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-zinc-500">
              Pending invites
            </p>
            <div className="space-y-3">
              {membersData.invitations.map((invitation) => (
                <div
                  key={invitation.id}
                  className="flex flex-col gap-3 rounded border border-border bg-surface/70 p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">
                      {invitation.email}
                    </p>
                    <p className="truncate text-xs text-muted">
                      {invitation.role} · {invitation.inviteUrl}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void navigator.clipboard?.writeText(invitation.inviteUrl)
                      }
                      className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:border-border-hover hover:text-foreground"
                    >
                      Copy
                    </button>
                    <button
                      type="button"
                      onClick={() => removeInvitation(invitation.id)}
                      disabled={busy === `invite:${invitation.id}`}
                      className="rounded-lg border border-error/20 px-3 py-1.5 text-xs font-medium text-error transition-colors hover:bg-error/10 disabled:opacity-50"
                    >
                      Revoke
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {canManageMembers && (
          <form
            onSubmit={inviteMember}
            className="mt-6 grid gap-3 border-t border-border pt-4 sm:grid-cols-[1fr_140px_auto]"
          >
            <input
              type="email"
              value={inviteEmail}
              onChange={(event) => setInviteEmail(event.target.value)}
              placeholder="teammate@agency.com"
              className="rounded border border-border bg-surface px-4 py-2 text-sm text-foreground outline-none transition-colors focus:border-accent/40"
              required
            />
            <select
              value={inviteRole}
              onChange={(event) =>
                setInviteRole(event.target.value as "ADMIN" | "MEMBER")
              }
              className="rounded border border-border bg-surface px-3 py-2 text-sm text-foreground outline-none transition-colors focus:border-accent/40"
            >
              <option value="MEMBER">Member</option>
              <option value="ADMIN">Admin</option>
            </select>
            <button
              type="submit"
              disabled={busy === "invite"}
              className="rounded bg-accent px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:opacity-50"
            >
              {busy === "invite" ? "Inviting..." : "Invite"}
            </button>
            {memberError && (
              <p className="sm:col-span-3 text-sm text-error">{memberError}</p>
            )}
          </form>
        )}
      </section>

      <NotifySection />

      <AiSection />

      <section className="panel rounded p-4 sm:p-6">
        <h2 className="text-base font-semibold mb-6">Usage</h2>
        <div className="flex items-center justify-between gap-3 py-3">
          <div>
            <p className="text-sm font-medium text-foreground">
              DMs sent this month
            </p>
            <p className="text-xs text-muted mt-0.5">
              Self-hosted — no plan limits.
            </p>
          </div>
          <span className="text-sm font-semibold text-foreground">
            {data?.workspace.dmsSentThisPeriod ?? 0}
          </span>
        </div>
      </section>
    </div>
  );
}
