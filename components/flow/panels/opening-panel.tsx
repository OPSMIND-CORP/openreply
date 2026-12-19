"use client";

import { Toggle } from "./ui";

export type OpeningPanelProps = {
  enabled: boolean;
  onEnabledChange(v: boolean): void;
  message: string;
  onMessageChange(v: string): void;
  buttonLabel: string;
  onButtonLabelChange(v: string): void;
};

export default function OpeningPanel(p: OpeningPanelProps) {
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex items-center justify-between">
        <span className="text-sm text-foreground">an opening DM</span>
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
            placeholder="Hey there! I'm so happy you're here 😊"
            rows={3}
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none resize-none"
            maxLength={1000}
          />
          <input
            value={p.buttonLabel}
            onChange={(e) => p.onButtonLabelChange(e.target.value)}
            placeholder="Send me the link"
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
            maxLength={64}
          />
        </div>
      )}
    </div>
  );
}
