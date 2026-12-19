"use client";

import { Toggle } from "./ui";

export type FollowUpPanelProps = {
  enabled: boolean;
  onEnabledChange(v: boolean): void;
  message: string;
  onMessageChange(v: string): void;
  delayMinutes: number;
  onDelayMinutesChange(v: number): void;
};

export default function FollowUpPanel(p: FollowUpPanelProps) {
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex items-center justify-between">
        <span className="text-sm text-foreground">
          a follow-up thank-you message
        </span>
        <Toggle
          on={p.enabled}
          onToggle={() => p.onEnabledChange(!p.enabled)}
        />
      </div>
      {p.enabled && (
        <div className="mt-3 space-y-2">
          <textarea
            value={p.message}
            onChange={(e) => p.onMessageChange(e.target.value)}
            placeholder="Btw just wanted to say thanks for following me, I appreciate the support 🙌"
            rows={3}
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none resize-none"
            maxLength={1000}
          />
          <div className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            <span className="text-xs text-muted">Send it</span>
            <input
              type="number"
              min={0}
              max={1440}
              value={p.delayMinutes}
              onChange={(e) =>
                p.onDelayMinutesChange(
                  Math.max(0, Math.min(1440, Math.floor(Number(e.target.value) || 0)))
                )
              }
              className="w-20 rounded-lg border border-border bg-surface px-2 py-1 text-sm text-foreground focus:border-accent/40 focus:outline-none"
            />
            <span className="text-xs text-muted">
              minutes after the link
            </span>
          </div>
          <p className="text-xs text-muted">
            {p.delayMinutes > 0
              ? `Sent ${p.delayMinutes} min after they tap through.`
              : "Sent right after they tap through."}
            {" {username}"} personalizes it. Max 24 hours, to stay inside
            Instagram&apos;s messaging window.
          </p>
        </div>
      )}
    </div>
  );
}
