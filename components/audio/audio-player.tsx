"use client";

import { useRef } from "react";

/**
 * Native player. If the file cannot be loaded (the signed preview URL lasts
 * 1 hour), `onStale` is called once per URL so the owner of the list can fetch
 * fresh ones; the new `src` then loads on its own.
 */
export default function AudioPlayer({
  src,
  label,
  onStale,
  className = "",
}: {
  src: string;
  label: string;
  onStale?(): void;
  className?: string;
}) {
  const reported = useRef<string | null>(null);
  return (
    <audio
      controls
      preload="metadata"
      src={src}
      aria-label={label}
      className={`h-10 w-full ${className}`}
      onError={() => {
        if (!onStale || reported.current === src) return;
        reported.current = src;
        onStale();
      }}
    />
  );
}
