"use client";

import { Plus, Trash2 } from "lucide-react";

export const INPUT =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none";

export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-semibold text-foreground">{label}</label>
      {children}
      {hint && <p className="text-xs text-muted">{hint}</p>}
    </div>
  );
}

export function Text({
  value,
  onChange,
  rows = 3,
  max = 640,
  placeholder,
}: {
  value: string;
  onChange(v: string): void;
  rows?: number;
  max?: number;
  placeholder?: string;
}) {
  return (
    <textarea
      value={value}
      onChange={(e) => onChange(e.target.value)}
      rows={rows}
      maxLength={max}
      placeholder={placeholder}
      className={`${INPUT} resize-none`}
    />
  );
}

export function Line({
  value,
  onChange,
  placeholder,
  max,
  type = "text",
  onBlur,
}: {
  value: string | number;
  onChange(v: string): void;
  placeholder?: string;
  max?: number;
  type?: string;
  onBlur?(): void;
}) {
  return (
    <input
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      maxLength={max}
      onBlur={onBlur}
      className={INPUT}
    />
  );
}

export function AddButton({ children, onClick, disabled }: { children: React.ReactNode; onClick(): void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-border py-2 text-sm text-muted hover:text-foreground disabled:opacity-40"
    >
      <Plus className="h-3.5 w-3.5" />
      {children}
    </button>
  );
}

export function RemoveRow({ onClick, label }: { onClick(): void; label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-zinc-100 hover:text-error"
    >
      <Trash2 className="h-4 w-4" />
    </button>
  );
}

export function Check({ checked, onChange, children }: { checked: boolean; onChange(v: boolean): void; children: React.ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3 text-sm text-foreground">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5" />
      <span>{children}</span>
    </label>
  );
}

export function Tokens() {
  return <p className="text-xs text-muted">{"{username}"} personalizes the message.</p>;
}
