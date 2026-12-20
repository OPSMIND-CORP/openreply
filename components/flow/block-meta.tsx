import {
  CircleStop,
  Clock,
  Hand,
  Link2,
  MessageCircle,
  MessageSquareReply,
  UserPlus,
  MessageSquare,
  CircleHelp,
  GitBranch,
  FileDown,
  CalendarCheck,
  BellRing,
  Tag,
  Bot,
  Mic,
  type LucideIcon,
} from "lucide-react";
import type { BlockKind } from "@/lib/flows/canvas";

export type Category = "trigger" | "message" | "condition" | "delay" | "resource" | "notify" | "ai" | "end";

export const CATEGORY_LABEL: Record<Category, string> = {
  trigger: "Trigger",
  message: "Message",
  condition: "Condition",
  delay: "Delay",
  resource: "Resource",
  notify: "Notify",
  ai: "AI",
  end: "End",
};

/** Tile background + icon color per category. */
export const CATEGORY_TILE: Record<Category, string> = {
  trigger: "bg-orange-50 text-accent",
  message: "bg-blue-50 text-[#3b82f6]",
  condition: "bg-violet-50 text-[#8b5cf6]",
  delay: "bg-zinc-100 text-zinc-500",
  resource: "bg-green-50 text-[#16a34a]",
  notify: "bg-amber-50 text-amber-600",
  ai: "bg-indigo-50 text-indigo-600",
  end: "bg-zinc-100 text-zinc-500",
};

export const BLOCK_META: Record<BlockKind, { icon: LucideIcon; category: Category }> = {
  trigger: { icon: MessageCircle, category: "trigger" },
  opening: { icon: Hand, category: "message" },
  followGate: { icon: UserPlus, category: "condition" },
  links: { icon: Link2, category: "message" },
  wait: { icon: Clock, category: "delay" },
  text: { icon: MessageSquareReply, category: "message" },
  end: { icon: CircleStop, category: "end" },
  message: { icon: MessageSquare, category: "message" },
  question: { icon: CircleHelp, category: "message" },
  condition: { icon: GitBranch, category: "condition" },
  resource: { icon: FileDown, category: "resource" },
  booking: { icon: CalendarCheck, category: "resource" },
  audio: { icon: Mic, category: "message" },
  notify: { icon: BellRing, category: "notify" },
  setResult: { icon: Tag, category: "condition" },
  ai: { icon: Bot, category: "ai" },
};

export function IconTile({ kind, size = 28 }: { kind: BlockKind; size?: number }) {
  const { icon: Icon, category } = BLOCK_META[kind];
  return (
    <span
      aria-hidden
      style={{ width: size, height: size }}
      className={`grid shrink-0 place-items-center rounded-lg ${CATEGORY_TILE[category]}`}
    >
      <Icon className="h-4 w-4" strokeWidth={2} />
    </span>
  );
}
