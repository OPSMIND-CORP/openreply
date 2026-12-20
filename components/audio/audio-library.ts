"use client";

/**
 * The audio library as the dashboard sees it: one fetch, a refresh, and whether
 * the current member may change it. Preview URLs are signed for 1 hour, so the
 * list is refreshed on a timer and whenever a player reports that its URL died.
 */

import { useCallback, useEffect, useState } from "react";

export interface AudioItem {
  id: string;
  name: string;
  transcript: string | null;
  durationSec: number;
  size: number;
  createdAt: string;
  previewUrl: string;
  /** Names of the campaigns that still send this audio. */
  campaigns: string[];
}

export interface AudioLibrary {
  /** null until the first answer arrives. */
  items: AudioItem[] | null;
  error: string | null;
  loading: boolean;
  /** Owners and admins. Everybody else can only listen. */
  canManage: boolean;
  refresh(): Promise<void>;
  /** Put a just-saved audio at the top without waiting for a round trip. */
  add(item: AudioItem): void;
  replace(item: AudioItem): void;
  remove(id: string): void;
}

/** Preview URLs live 1 hour; renew well before that. */
const REFRESH_EVERY_MS = 45 * 60 * 1000;

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function useAudioLibrary(enabled = true): AudioLibrary {
  const [items, setItems] = useState<AudioItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [canManage, setCanManage] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/audios", { cache: "no-store" });
      const payload = await res.json();
      if (payload.success) {
        setItems(payload.data as AudioItem[]);
        setError(null);
      } else {
        setError(payload.error ?? "Could not load the audio library");
      }
    } catch {
      setError("Could not load the audio library");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const first = window.setTimeout(() => void refresh(), 0);
    const every = window.setInterval(() => void refresh(), REFRESH_EVERY_MS);
    let cancelled = false;
    fetch("/api/workspace/members", { cache: "no-store" })
      .then((r) => r.json())
      .then((p) => {
        if (cancelled || !p.success) return;
        setCanManage(p.data.currentUserRole === "OWNER" || p.data.currentUserRole === "ADMIN");
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [enabled, refresh]);

  const add = useCallback((item: AudioItem) => setItems((cur) => [item, ...(cur ?? []).filter((a) => a.id !== item.id)]), []);
  const replace = useCallback(
    (item: AudioItem) => setItems((cur) => (cur ?? []).map((a) => (a.id === item.id ? item : a))),
    []
  );
  const remove = useCallback((id: string) => setItems((cur) => (cur ?? []).filter((a) => a.id !== id)), []);

  return { items, error, loading, canManage, refresh, add, replace, remove };
}
