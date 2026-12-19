"use client";

export type LinksPanelProps = {
  dmMessage: string;
  onDmMessageChange(v: string): void;
  linkOpen: boolean;
  onLinkOpen(): void;
  destinationUrl: string;
  onDestinationUrlChange(v: string): void;
  /** Runs when the first URL field loses focus (adds the {link} token to the message). */
  onDestinationUrlBlur(): void;
  buttonLabel: string;
  onButtonLabelChange(v: string): void;
  secondLinkOpen: boolean;
  onSecondLinkOpen(): void;
  secondaryDestinationUrl: string;
  onSecondaryDestinationUrlChange(v: string): void;
  secondaryButtonLabel: string;
  onSecondaryButtonLabelChange(v: string): void;
};

export default function LinksPanel(p: LinksPanelProps) {
  return (
    <div className="rounded-lg border border-border p-3 space-y-2">
      <span className="text-sm text-foreground">a DM with a link</span>
      <textarea
        value={p.dmMessage}
        onChange={(e) => p.onDmMessageChange(e.target.value)}
        placeholder="Write a message"
        rows={3}
        className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none resize-none"
        maxLength={1000}
      />
      {p.linkOpen ? (
        <div className="space-y-2">
          <input
            value={p.destinationUrl}
            onChange={(e) => p.onDestinationUrlChange(e.target.value)}
            onBlur={p.onDestinationUrlBlur}
            placeholder="https://yourlink.com/offer"
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
          />
          <input
            value={p.buttonLabel}
            onChange={(e) => p.onButtonLabelChange(e.target.value)}
            placeholder="Button label (e.g. Open link)"
            maxLength={20}
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
          />
          {p.secondLinkOpen ? (
            <div className="space-y-2 border-t border-border pt-2">
              <input
                value={p.secondaryDestinationUrl}
                onChange={(e) => p.onSecondaryDestinationUrlChange(e.target.value)}
                placeholder="https://yourlink.com/second"
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
              />
              <input
                value={p.secondaryButtonLabel}
                onChange={(e) => p.onSecondaryButtonLabelChange(e.target.value)}
                placeholder="Second button label"
                maxLength={20}
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
              />
            </div>
          ) : (
            <button
              type="button"
              onClick={() => p.onSecondLinkOpen()}
              className="w-full rounded-lg border border-border py-2 text-sm text-muted hover:text-foreground"
            >
              + Add A Second Link
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => p.onLinkOpen()}
          className="w-full rounded-lg border border-border py-2 text-sm text-muted hover:text-foreground"
        >
          + Add A Link
        </button>
      )}
      <p className="text-xs text-muted">
        {"{link}"} inserts the tracked link; {"{username}"} personalizes.
      </p>
    </div>
  );
}
