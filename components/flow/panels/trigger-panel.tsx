"use client";

import type { Dispatch, SetStateAction } from "react";
import AccountSelect, { type AccountOption } from "@/components/account-select";
import PostPicker from "@/components/post-picker";
import { Radio, Section, Toggle } from "./ui";

export type TriggerScope = "specific" | "any" | "next";
export type MatchMode = "specific" | "any";

export type TriggerPanelProps = {
  name: string;
  onNameChange(v: string): void;
  accounts: AccountOption[];
  selectedAccountId: string;
  /** Called when the user picks another account; the parent also clears the picked post. */
  onAccountChange(id: string): void;
  triggerScope: TriggerScope;
  onTriggerScopeChange(v: TriggerScope): void;
  postId: string | null;
  usedPosts: Record<string, string>;
  onPostSelect(id: string, url?: string, thumb?: string, caption?: string): void;
  matchMode: MatchMode;
  onMatchModeChange(v: MatchMode): void;
  keywordText: string;
  onKeywordTextChange(v: string): void;
  dmTriggerEnabled: boolean;
  onDmTriggerEnabledChange(v: boolean): void;
  publicReplyEnabled: boolean;
  onPublicReplyEnabledChange(v: boolean): void;
  publicReplyMessages: string[];
  onPublicReplyMessagesChange: Dispatch<SetStateAction<string[]>>;
};

export default function TriggerPanel(p: TriggerPanelProps) {
  return (
    <div className="space-y-8">
      <div className="space-y-3">
        <label className="text-sm font-semibold text-foreground">
          Campaign name{" "}
          <span className="font-normal text-muted">(optional)</span>
        </label>
        <input
          value={p.name}
          onChange={(e) => p.onNameChange(e.target.value)}
          placeholder="e.g. YC referral"
          className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
          maxLength={100}
        />
        {p.accounts.length > 1 && (
          <div className="pt-2">
            <AccountSelect
              accounts={p.accounts}
              value={p.selectedAccountId}
              onChange={p.onAccountChange}
              includeAll={false}
              label="Instagram account"
            />
          </div>
        )}
      </div>

      <Section title="When someone comments on">
        <Radio
          checked={p.triggerScope === "specific"}
          onSelect={() => p.onTriggerScopeChange("specific")}
        >
          a specific post or reel
        </Radio>
        {p.triggerScope === "specific" && (
          <div className="rounded-lg border border-border p-2">
            <PostPicker
              selectedPostId={p.postId}
              instagramAccountId={p.selectedAccountId}
              usedPostIds={p.usedPosts}
              onSelect={p.onPostSelect}
            />
          </div>
        )}
        <Radio
          checked={p.triggerScope === "any"}
          onSelect={() => p.onTriggerScopeChange("any")}
        >
          any post or reel
        </Radio>
        <Radio
          checked={p.triggerScope === "next"}
          onSelect={() => p.onTriggerScopeChange("next")}
        >
          next post or reel
        </Radio>
      </Section>

      <Section title="And this comment has">
        <Radio
          checked={p.matchMode === "specific"}
          onSelect={() => p.onMatchModeChange("specific")}
        >
          a specific word or words
        </Radio>
        {p.matchMode === "specific" && (
          <div className="space-y-1">
            <input
              value={p.keywordText}
              onChange={(e) => p.onKeywordTextChange(e.target.value)}
              placeholder="Enter a word or multiple"
              className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
            />
            <p className="text-xs text-muted">Use commas to separate words</p>
          </div>
        )}
        <Radio
          checked={p.matchMode === "any"}
          onSelect={() => p.onMatchModeChange("any")}
        >
          any word
        </Radio>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5">
          <span className="text-sm text-foreground">
            also reply when someone DMs{" "}
            {p.matchMode === "any" ? "anything" : "these words"}
          </span>
          <Toggle
            on={p.dmTriggerEnabled}
            onToggle={() => p.onDmTriggerEnabledChange(!p.dmTriggerEnabled)}
          />
        </div>
        {p.dmTriggerEnabled && (
          <p className="text-xs text-muted">
            {p.matchMode === "any"
              ? "Every DM to this account gets the reply below — use with care."
              : "A DM containing any of these words gets the same reply, no comment needed."}
          </p>
        )}
        <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
          <span className="text-sm text-foreground">
            reply to their comments under the post
          </span>
          <Toggle
            on={p.publicReplyEnabled}
            onToggle={() => p.onPublicReplyEnabledChange(!p.publicReplyEnabled)}
          />
        </div>
        {p.publicReplyEnabled && (
          <div className="space-y-2">
            {p.publicReplyMessages.map((msg, i) => (
              <div key={i} className="flex items-center gap-2">
                <input
                  value={msg}
                  onChange={(e) =>
                    p.onPublicReplyMessagesChange((prev) =>
                      prev.map((m, idx) => (idx === i ? e.target.value : m))
                    )
                  }
                  placeholder="Sent you a DM! 📩"
                  maxLength={1000}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                />
                {p.publicReplyMessages.length > 1 && (
                  <button
                    type="button"
                    onClick={() =>
                      p.onPublicReplyMessagesChange((prev) =>
                        prev.filter((_, idx) => idx !== i)
                      )
                    }
                    className="shrink-0 px-2 text-muted hover:text-error"
                    aria-label="Remove reply"
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
            {p.publicReplyMessages.length < 10 && (
              <button
                type="button"
                onClick={() =>
                  p.onPublicReplyMessagesChange((prev) => [...prev, ""])
                }
                className="text-xs font-medium text-accent hover:underline"
              >
                + Add another reply
              </button>
            )}
            <p className="text-xs text-muted">
              One is picked at random each time, so replies don&apos;t look
              identical.
            </p>
          </div>
        )}
      </Section>
    </div>
  );
}
