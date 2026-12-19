"use client";

import { Toggle } from "./ui";

export type FollowPanelProps = {
  enabled: boolean;
  onEnabledChange(v: boolean): void;
  message: string;
  onMessageChange(v: string): void;
  buttonLabel: string;
  onButtonLabelChange(v: string): void;
};

export default function FollowPanel(p: FollowPanelProps) {
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex items-center justify-between">
        <span className="text-sm text-foreground">
          a follow requirement first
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
            placeholder="quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over"
            rows={3}
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none resize-none"
            maxLength={1000}
          />
          <input
            value={p.buttonLabel}
            onChange={(e) => p.onButtonLabelChange(e.target.value)}
            placeholder="i'm following"
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
            maxLength={20}
          />
          <p className="text-xs text-muted">
            We send the link only after they tap the button and Instagram
            confirms the follow. If it can&apos;t be verified, we send it
            anyway.
          </p>
        </div>
      )}
    </div>
  );
}
