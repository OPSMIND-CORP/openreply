"use client";

/**
 * Campaign Builder
 *
 * Two-pane campaign editor: a control panel on the left and a live phone
 * preview on the right. Used for both creating and editing a campaign.
 *
 * Turn 1 wires the fully-functional pieces: trigger scope (specific / any /
 * next post), match mode (specific words / any word), the opening + reveal DM
 * text, public reply, and the tracked link. Button-driven delivery and the
 * follow / email / follow-up steps arrive in later turns.
 */

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type AccountOption } from "@/components/account-select";
import CampaignPreview, { type PreviewTab } from "@/components/campaign-preview";
import TriggerPanel, {
  type MatchMode,
  type TriggerScope,
} from "@/components/flow/panels/trigger-panel";
import OpeningPanel from "@/components/flow/panels/opening-panel";
import FollowPanel from "@/components/flow/panels/follow-panel";
import LinksPanel from "@/components/flow/panels/links-panel";
import FollowUpPanel from "@/components/flow/panels/followup-panel";
import { Section } from "@/components/flow/panels/ui";
import FlowCanvas from "@/components/flow/flow-canvas";
import FreeFlowCanvas, { type PaletteKind } from "@/components/flow/free-canvas";
import FreePanel from "@/components/flow/panels/free-panels";
import { automationToGraph } from "@/lib/flows/convert";
import { withPositions, type BlockKind, type OptionalBlock } from "@/lib/flows/canvas";
import type { FlowGraph, FlowNode, TriggerData } from "@/lib/flows/graph";
import { validateForPublish, type PublishError } from "@/lib/flows/validate";
import { addNode, connect, disconnect, removeNode, updateNode } from "@/lib/flows/edit";
import { FLOW_TEMPLATES } from "@/lib/flows/templates";
import { Unlock } from "lucide-react";
import { useAudioLibrary } from "@/components/audio/audio-library";
import { BLOCK_META, CATEGORY_LABEL, IconTile } from "@/components/flow/block-meta";
import { readCache, writeCache } from "@/lib/client-cache";
import {
  IMPORT_QUEUE_KEY,
  IMPORT_ACCOUNT_KEY,
  type ImportRow,
} from "@/lib/import-queue";

interface LoadedCampaign {
  id: string;
  name: string;
  postId: string | null;
  postUrl: string | null;
  pendingNextReel: boolean;
  matchAnyPost: boolean;
  keywords: string[];
  matchAnyWord: boolean;
  dmTriggerEnabled: boolean;
  dmMessage: string;
  openingDmEnabled: boolean;
  openingDmMessage: string | null;
  openingDmButtonLabel: string | null;
  linkButtonLabel: string | null;
  requireFollow: boolean;
  followPromptMessage: string | null;
  followPromptButtonLabel: string | null;
  followUpEnabled: boolean;
  followUpMessage: string | null;
  followUpDelayMinutes: number | null;
  publicReplyEnabled: boolean;
  publicReplyMessage: string | null;
  publicReplyMessages: string[];
  isActive: boolean;
  instagramAccountId: string;
  trackedLinks?: { destinationUrl: string; label?: string | null }[];
  /** Set once the campaign was unlocked: the graph drives it, not the form. */
  activeFlowVersionId?: string | null;
}

const KIND_TITLE: Record<BlockKind, string> = {
  trigger: "When someone comments",
  opening: "Opening DM",
  followGate: "Follow to unlock",
  links: "Send link",
  wait: "Wait",
  text: "Follow-up",
  end: "End",
  message: "Message",
  question: "Question",
  condition: "Condition",
  resource: "Resource",
  booking: "Booking",
  audio: "Audio",
  notify: "Notify me",
  setResult: "Set result",
  ai: "AI (n8n)",
};

interface CampaignBuilderProps {
  mode: "new" | "edit";
  campaignId?: string;
}

// useSearchParams needs a Suspense boundary for the prerendered build.
export default function CampaignBuilder(props: CampaignBuilderProps) {
  return (
    <Suspense fallback={<div className="panel h-64 rounded" />}>
      <CampaignBuilderInner {...props} />
    </Suspense>
  );
}

function CampaignBuilderInner({ mode, campaignId }: CampaignBuilderProps) {
  const router = useRouter();
  const pathname = usePathname();
  const formView = useSearchParams().get("vista") === "formulario";

  const [loading, setLoading] = useState(mode === "edit");
  const [notFound, setNotFound] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState("");

  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [isActive, setIsActive] = useState(true);

  const [triggerScope, setTriggerScope] = useState<TriggerScope>("specific");
  const [postId, setPostId] = useState<string | null>(null);
  const [postUrl, setPostUrl] = useState<string | null>(null);
  const [postThumb, setPostThumb] = useState<string | null>(null);
  const [postCaption, setPostCaption] = useState("");

  // Post IDs already tied to another automation on this account, so the picker
  // can flag them and the user knows not to double-assign. Maps postId ->
  // the campaign name using it (for the tooltip).
  const [usedPosts, setUsedPosts] = useState<Record<string, string>>({});

  const [matchMode, setMatchMode] = useState<MatchMode>("specific");
  const [keywordText, setKeywordText] = useState("");
  const [dmTriggerEnabled, setDmTriggerEnabled] = useState(false);

  const [publicReplyEnabled, setPublicReplyEnabled] = useState(false);
  const [publicReplyMessages, setPublicReplyMessages] = useState<string[]>([""]);

  const [openingDmEnabled, setOpeningDmEnabled] = useState(false);
  const [openingDmMessage, setOpeningDmMessage] = useState("");
  const [openingDmButtonLabel, setOpeningDmButtonLabel] = useState("");

  const [dmMessage, setDmMessage] = useState("");
  const [linkOpen, setLinkOpen] = useState(false);
  const [trackedDestinationUrl, setTrackedDestinationUrl] = useState("");
  const [linkButtonLabel, setLinkButtonLabel] = useState("Open link");
  const [secondLinkOpen, setSecondLinkOpen] = useState(false);
  const [secondaryDestinationUrl, setSecondaryDestinationUrl] = useState("");
  const [secondaryButtonLabel, setSecondaryButtonLabel] = useState("Open link");
  const [requireFollow, setRequireFollow] = useState(false);
  const [followPromptMessage, setFollowPromptMessage] = useState("");
  const [followPromptButtonLabel, setFollowPromptButtonLabel] =
    useState("Ya te sigo");
  const [followUpEnabled, setFollowUpEnabled] = useState(false);
  const [followUpMessage, setFollowUpMessage] = useState("");
  const [followUpDelayMinutes, setFollowUpDelayMinutes] = useState(0);

  // Unlocked campaigns are edited as a free graph (see "Unlock all blocks").
  const [unlocked, setUnlocked] = useState(false);
  const [freeGraph, setFreeGraph] = useState<FlowGraph | null>(null);
  const [flowVersion, setFlowVersion] = useState<number | null>(null);
  const [hasDraft, setHasDraft] = useState(false);
  const [flowBusy, setFlowBusy] = useState<null | "draft" | "publish" | "unlock">(null);
  const [flowNotice, setFlowNotice] = useState<string | null>(null);
  const [trackedLinksForPanel, setTrackedLinksForPanel] = useState<
    { destinationUrl: string; label?: string | null }[] | null
  >(null);

  const [previewTab, setPreviewTab] = useState<PreviewTab>("dm");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>("trigger");
  const [sideTab, setSideTab] = useState<"block" | "preview">("block");

  // CSV import queue. When present, each save advances to the next row instead
  // of returning to the campaigns list.
  const [importQueue, setImportQueue] = useState<ImportRow[] | null>(null);
  const [importTotal, setImportTotal] = useState(0);

  const keywords = useMemo(
    () =>
      keywordText
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean),
    [keywordText]
  );

  // The canvas is a view of the same state the form edits: the graph is derived
  // from it with the same converter the worker uses on the saved campaign.
  const graph = useMemo(
    () =>
      automationToGraph({
        keywords: matchMode === "any" ? [] : keywords,
        matchAnyWord: matchMode === "any",
        postId: triggerScope === "specific" ? postId : null,
        matchAnyPost: triggerScope === "any",
        pendingNextReel: triggerScope === "next",
        dmTriggerEnabled,
        dmMessage,
        openingDmEnabled,
        openingDmMessage: openingDmEnabled ? openingDmMessage : null,
        openingDmButtonLabel: openingDmEnabled ? openingDmButtonLabel : null,
        linkButtonLabel: linkButtonLabel.trim() || "Open link",
        requireFollow,
        followPromptMessage: requireFollow ? followPromptMessage.trim() : "",
        followPromptButtonLabel: requireFollow
          ? followPromptButtonLabel.trim() || "Ya te sigo"
          : "",
        followUpEnabled,
        followUpMessage: followUpEnabled ? followUpMessage.trim() : "",
        followUpDelayMinutes: followUpEnabled ? followUpDelayMinutes : 0,
        publicReplyEnabled,
        publicReplyMessages: publicReplyEnabled
          ? publicReplyMessages.map((m) => m.trim()).filter(Boolean)
          : [],
      }),
    [
      matchMode, keywords, triggerScope, postId, dmTriggerEnabled, dmMessage,
      openingDmEnabled, openingDmMessage, openingDmButtonLabel, linkButtonLabel,
      requireFollow, followPromptMessage, followPromptButtonLabel,
      followUpEnabled, followUpMessage, followUpDelayMinutes,
      publicReplyEnabled, publicReplyMessages,
    ]
  );

  // Unlocked: the trigger block still edits the same form state; every other
  // block lives in freeGraph. Fields the form does not own come from the graph.
  const displayGraph = useMemo<FlowGraph | null>(() => {
    if (!unlocked || !freeGraph) return null;
    const current = freeGraph.nodes[freeGraph.start];
    if (current?.type !== "trigger") return freeGraph;
    const fromForm = graph.nodes.trigger;
    if (fromForm?.type !== "trigger") return freeGraph;
    const data: TriggerData = { ...fromForm.data, wholeWordMatch: current.data.wholeWordMatch };
    return {
      ...freeGraph,
      nodes: { ...freeGraph.nodes, [freeGraph.start]: { ...current, data } },
    };
  }, [unlocked, freeGraph, graph]);

  // One audio library for the canvas cards and the side panel; only fetched once unlocked.
  const audioLibrary = useAudioLibrary(unlocked);

  const flowErrors = useMemo(() => {
    if (!displayGraph) return { byNode: {} as Record<string, string[]>, all: [] as PublishError[] };
    const res = validateForPublish(displayGraph);
    const all: PublishError[] = res.ok ? [] : [...res.errors];
    // Audios deleted since the block was filled in: the server refuses them too, say it before.
    if (audioLibrary.items) {
      const have = new Set(audioLibrary.items.map((a) => a.id));
      for (const [nodeId, node] of Object.entries(displayGraph.nodes)) {
        if (node.type === "audio" && node.data.audioId && !have.has(node.data.audioId)) {
          all.push({ nodeId, message: "This audio is no longer in your library. Choose another one before publishing" });
        }
      }
    }
    const byNode: Record<string, string[]> = {};
    for (const e of all) if (e.nodeId) (byNode[e.nodeId] ??= []).push(e.message);
    return { byNode, all };
  }, [displayGraph, audioLibrary.items]);

  const applyTriggerToForm = useCallback((t: TriggerData) => {
    setTriggerScope(t.matchAnyPost ? "any" : t.pendingNextReel ? "next" : "specific");
    setPostId(t.postId);
    setMatchMode(t.matchAnyWord ? "any" : "specific");
    setKeywordText(t.keywords.join(", "));
    setDmTriggerEnabled(t.dmTriggerEnabled);
    setPublicReplyEnabled(t.publicReply.enabled);
    setPublicReplyMessages(t.publicReply.messages.length ? t.publicReply.messages : [""]);
  }, []);

  const editFree = useCallback((fn: (g: FlowGraph) => FlowGraph) => {
    setFreeGraph((g) => (g ? fn(g) : g));
    setFlowNotice(null);
  }, []);

  const handleFreeAdd = useCallback(
    (kind: PaletteKind, position: { x: number; y: number }) => {
      if (!freeGraph) return;
      const added = addNode(freeGraph, kind, position);
      setFreeGraph(added.graph);
      setSelectedNodeId(added.id);
      setSideTab("block");
      setFlowNotice(null);
    },
    [freeGraph]
  );

  const handleFreeRemove = useCallback((nodeId: string) => {
    editFree((g) => removeNode(g, nodeId));
    setSelectedNodeId((cur) => (cur === nodeId ? "trigger" : cur));
  }, [editFree]);

  // Adding turns an option on (filling example texts only when empty); removing
  // turns it off without clearing any text, like the form's toggles.
  const handleAdd = useCallback((block: OptionalBlock) => {
    if (block === "opening") {
      setOpeningDmEnabled(true);
      setOpeningDmMessage((cur) => cur.trim() ? cur : "¿Quieres el enlace? Pulsa abajo");
      setOpeningDmButtonLabel((cur) => cur.trim() ? cur : "Envíamelo");
      setSelectedNodeId("opening");
    } else if (block === "followGate") {
      setRequireFollow(true);
      setSelectedNodeId("follow");
    } else {
      setFollowUpEnabled(true);
      setFollowUpMessage((cur) => cur.trim() ? cur : "¡Espero que te sirva, {username}!");
      setSelectedNodeId("followup");
    }
    setSideTab("block");
  }, []);

  const canvasExtras = useMemo(
    () => ({
      linkButtons: [linkButtonLabel.trim() || "Open link"],
      scopeLabel:
        triggerScope === "any"
          ? "Any post"
          : triggerScope === "next"
            ? "Your next reel"
            : postId
              ? "A specific reel"
              : "No reel chosen yet",
      dmTrigger: dmTriggerEnabled,
      audios: audioLibrary.items
        ? Object.fromEntries(audioLibrary.items.map((a) => [a.id, { name: a.name, durationSec: a.durationSec }]))
        : null,
    }),
    [linkButtonLabel, triggerScope, postId, dmTriggerEnabled, audioLibrary.items]
  );

  const handleRemove = useCallback((nodeId: string) => {
    if (nodeId === "opening") setOpeningDmEnabled(false);
    else if (nodeId === "follow") setRequireFollow(false);
    else if (nodeId === "wait" || nodeId === "followup") setFollowUpEnabled(false);
    setSelectedNodeId((cur) => (cur === nodeId ? "trigger" : cur));
  }, []);

  // Fetch the connected account's real avatar for the preview (cache-first so
  // it shows instantly on a return visit instead of a blank circle).
  useEffect(() => {
    if (!selectedAccountId) return;
    let cancelled = false;
    const cacheKey = `ig-avatar:${selectedAccountId}`;
    const cached = readCache<string | null>(cacheKey, 30 * 60 * 1000);
    // Hydrating state from cache is a legitimate effect use here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (cached.data !== null) setAvatarUrl(cached.data);

    const params = new URLSearchParams({ instagramAccountId: selectedAccountId });
    fetch(`/api/instagram/profile?${params}`)
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        const url = d.success ? d.data.profilePictureUrl ?? null : null;
        setAvatarUrl(url);
        writeCache(cacheKey, url);
      })
      .catch(() => {
        if (!cancelled && cached.data === null) setAvatarUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAccountId]);

  // Load accounts (both modes need them for the preview username + selector).
  useEffect(() => {
    fetch("/api/dashboard/stats")
      .then((r) => r.json())
      .then((payload) => {
        if (!payload.success) return;
        const next: AccountOption[] = payload.data.instagramAccounts ?? [];
        setAccounts(next);
        setSelectedAccountId(
          (prev) => prev || payload.data.selectedInstagramAccountId || next[0]?.id || ""
        );
      })
      .catch(() => setAccounts([]));
  }, []);

  // Prefill when editing.
  useEffect(() => {
    if (mode !== "edit" || !campaignId) return;
    fetch("/api/automations", { cache: "no-store" })
      .then((r) => r.json())
      .then((payload) => {
        if (!payload.success) return setNotFound(true);
        const c = (payload.data as LoadedCampaign[]).find((x) => x.id === campaignId);
        if (!c) return setNotFound(true);
        setName(c.name);
        setSelectedAccountId(c.instagramAccountId);
        setTriggerScope(
          c.matchAnyPost ? "any" : c.pendingNextReel ? "next" : "specific"
        );
        setPostId(c.postId);
        setPostUrl(c.postUrl);
        setMatchMode(c.matchAnyWord ? "any" : "specific");
        setKeywordText(c.keywords.join(", "));
        setDmTriggerEnabled(c.dmTriggerEnabled ?? false);
        setPublicReplyEnabled(c.publicReplyEnabled);
        setPublicReplyMessages(
          c.publicReplyMessages?.length
            ? c.publicReplyMessages
            : c.publicReplyMessage
              ? [c.publicReplyMessage]
              : [""]
        );
        setOpeningDmEnabled(c.openingDmEnabled);
        setOpeningDmMessage(c.openingDmMessage ?? "");
        setOpeningDmButtonLabel(c.openingDmButtonLabel ?? "");
        setDmMessage(c.dmMessage);
        setLinkButtonLabel(c.linkButtonLabel ?? "Open link");
        setIsActive(c.isActive);
        setTrackedLinksForPanel(c.trackedLinks ?? null);
        const link = c.trackedLinks?.[0]?.destinationUrl ?? "";
        setTrackedDestinationUrl(link);
        setLinkOpen(Boolean(link));
        const secondLink = c.trackedLinks?.[1];
        setSecondaryDestinationUrl(secondLink?.destinationUrl ?? "");
        setSecondaryButtonLabel(secondLink?.label ?? "Open link");
        setSecondLinkOpen(Boolean(secondLink?.destinationUrl));
        setRequireFollow(c.requireFollow ?? false);
        setFollowPromptMessage(c.followPromptMessage ?? "");
        setFollowPromptButtonLabel(
          c.followPromptButtonLabel ?? "Ya te sigo"
        );
        setFollowUpEnabled(c.followUpEnabled ?? false);
        setFollowUpMessage(c.followUpMessage ?? "");
        setFollowUpDelayMinutes(c.followUpDelayMinutes ?? 0);
        if (!c.activeFlowVersionId) return;
        // Unlocked campaign: load its graph (the draft, if there is one).
        return fetch(`/api/automations/flow?id=${campaignId}`, { cache: "no-store" })
          .then((r) => r.json())
          .then((flow) => {
            if (!flow.success || !flow.data.unlocked) return;
            const g: FlowGraph | null = flow.data.draft ?? flow.data.published;
            if (!g) return;
            setFreeGraph(withPositions(g));
            setUnlocked(true);
            setFlowVersion(flow.data.version);
            setHasDraft(Boolean(flow.data.draft));
            const trig = g.nodes[g.start];
            if (flow.data.draft && trig?.type === "trigger") applyTriggerToForm(trig.data);
          });
      })
      .catch(() => setNotFound(true))
      .finally(() => setLoading(false));
  }, [mode, campaignId, applyTriggerToForm]);

  // Track which posts on the selected account are already assigned to an
  // automation, so the picker can highlight them. The campaign being edited is
  // excluded — its own post should read as selected, not "taken".
  useEffect(() => {
    if (!selectedAccountId) return;
    let cancelled = false;
    fetch("/api/automations", { cache: "no-store" })
      .then((r) => r.json())
      .then((payload) => {
        if (cancelled || !payload.success) return;
        const map: Record<string, string> = {};
        for (const a of payload.data as LoadedCampaign[]) {
          if (!a.postId) continue;
          if (a.instagramAccountId !== selectedAccountId) continue;
          if (mode === "edit" && a.id === campaignId) continue;
          map[a.postId] = a.name;
        }
        setUsedPosts(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedAccountId, mode, campaignId]);

  // Prefill the editable fields from one queued import row. The reel is left
  // unset so the user picks it per row.
  function prefillFromRow(row: ImportRow) {
    setName(row.name ?? "");
    setTriggerScope("specific");
    setPostId(null);
    setPostUrl(null);
    setPostThumb(null);
    setPostCaption("");
    setMatchMode("specific");
    setKeywordText((row.keywords ?? []).join(", "));
    setDmMessage(row.dmMessage ?? "");
    setPublicReplyEnabled(Boolean(row.publicReply));
    setPublicReplyMessages(row.publicReply ? [row.publicReply] : [""]);
    const hasOpening = Boolean(row.openingDmMessage);
    setOpeningDmEnabled(hasOpening);
    setOpeningDmMessage(row.openingDmMessage ?? "");
    setOpeningDmButtonLabel(
      row.openingDmButtonLabel || (hasOpening ? "Send link" : "")
    );
    const link = row.trackedUrl ?? "";
    setTrackedDestinationUrl(link);
    setLinkOpen(Boolean(link));
    setError(null);
  }

  // Pick up a staged CSV import (new mode only) and prefill the first row.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (mode !== "new") return;
    try {
      const raw = window.localStorage.getItem(IMPORT_QUEUE_KEY);
      const acct = window.localStorage.getItem(IMPORT_ACCOUNT_KEY);
      if (!raw) return;
      const queue = JSON.parse(raw) as ImportRow[];
      if (!Array.isArray(queue) || queue.length === 0) return;
      setImportQueue(queue);
      setImportTotal(queue.length);
      if (acct) setSelectedAccountId(acct);
      prefillFromRow(queue[0]);
    } catch {
      // ignore a malformed queue
    }
  }, [mode]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const username =
    accounts.find((a) => a.id === selectedAccountId)?.username ?? "yourbrand";

  function handlePostSelect(
    id: string,
    url?: string,
    thumb?: string,
    caption?: string
  ) {
    setPostId(id);
    setPostUrl(url ?? null);
    setPostThumb(thumb ?? null);
    setPostCaption(caption ?? "");
  }

  function ensureLinkToken() {
    setDmMessage((cur) => (cur.includes("{link}") ? cur : `${cur.trim()} {link}`.trim()));
  }

  function formProblem(): string | null {
    if (!selectedAccountId) return "Connect an Instagram account first.";
    if (triggerScope === "specific" && !postId)
      return "Pick a post or reel to trigger the campaign.";
    if (matchMode === "specific" && keywords.length === 0)
      return "Add at least one keyword, or switch to any word.";
    if (!dmMessage.trim()) return "Add the DM with the link.";
    if (openingDmEnabled && (!openingDmMessage.trim() || !openingDmButtonLabel.trim()))
      return "Your opening DM needs a message and a button label.";
    return null;
  }

  function buildPayload(activeValue: boolean) {
    return {
      name: name.trim() || `Campaign for @${username}`,
      instagramAccountId: selectedAccountId,
      postId: triggerScope === "specific" ? postId : null,
      postUrl: triggerScope === "specific" ? postUrl : null,
      matchAnyPost: triggerScope === "any",
      pendingNextReel: triggerScope === "next",
      matchAnyWord: matchMode === "any",
      keywords: matchMode === "any" ? [] : keywords,
      dmTriggerEnabled,
      dmMessage,
      openingDmEnabled,
      openingDmMessage: openingDmEnabled ? openingDmMessage : null,
      openingDmButtonLabel: openingDmEnabled ? openingDmButtonLabel : null,
      publicReplyEnabled,
      publicReplyMessages: publicReplyEnabled
        ? publicReplyMessages.map((m) => m.trim()).filter(Boolean)
        : [],
      trackedDestinationUrl: trackedDestinationUrl.trim() || "",
      linkButtonLabel: linkButtonLabel.trim() || "Open link",
      secondaryDestinationUrl: secondaryDestinationUrl.trim() || "",
      secondaryButtonLabel: secondaryButtonLabel.trim() || "Open link",
      requireFollow,
      followPromptMessage: requireFollow ? followPromptMessage.trim() : "",
      followPromptButtonLabel: requireFollow
        ? followPromptButtonLabel.trim() || "Ya te sigo"
        : "",
      followUpEnabled,
      followUpMessage: followUpEnabled ? followUpMessage.trim() : "",
      followUpDelayMinutes: followUpEnabled ? followUpDelayMinutes : 0,
      isActive: activeValue,
    };
  }

  async function handleSubmit(activeValue: boolean) {
    setError(null);

    const problem = formProblem();
    if (problem) return setError(problem);

    setSaving(true);

    const payload = buildPayload(activeValue);

    try {
      const res =
        mode === "new"
          ? await fetch("/api/automations", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            })
          : await fetch(`/api/automations?id=${campaignId}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            });
      const data = await res.json();
      if (data.success) {
        // The post we just assigned is now in use. Reflect it immediately so
        // the picker flags it on the next imported row — the fetch that builds
        // this map doesn't re-run while the builder stays mounted through the
        // import queue.
        if (triggerScope === "specific" && postId) {
          const assignedPostId = postId;
          setUsedPosts((prev) => ({ ...prev, [assignedPostId]: payload.name }));
        }
        // Importing: advance to the next queued row instead of leaving.
        if (importQueue && importQueue.length > 1) {
          const remaining = importQueue.slice(1);
          try {
            window.localStorage.setItem(
              IMPORT_QUEUE_KEY,
              JSON.stringify(remaining)
            );
          } catch {
            // ignore
          }
          setImportQueue(remaining);
          prefillFromRow(remaining[0]);
          setSaving(false);
          if (typeof window !== "undefined") window.scrollTo({ top: 0 });
          return;
        }
        if (importQueue) {
          try {
            window.localStorage.removeItem(IMPORT_QUEUE_KEY);
            window.localStorage.removeItem(IMPORT_ACCOUNT_KEY);
          } catch {
            // ignore
          }
        }
        // refresh() busts the router cache so the list reflects the save
        // instead of landing on a stale (empty) campaigns page.
        router.push("/campaigns");
        router.refresh();
      } else {
        // Surface the specific field that failed validation instead of a
        // generic "Invalid input".
        const fieldErrors = data.details?.fieldErrors as
          | Record<string, string[]>
          | undefined;
        const firstField = fieldErrors && Object.keys(fieldErrors)[0];
        setError(
          firstField
            ? `${firstField}: ${fieldErrors[firstField][0]}`
            : data.error ?? "Failed to save campaign"
        );
        if (typeof window !== "undefined")
          window.scrollTo({ top: 0, behavior: "smooth" });
      }
    } catch {
      setError("Failed to save campaign");
    } finally {
      setSaving(false);
    }
  }

  // ── Unlocked campaigns ────────────────────────────────────────────────────────

  async function postJson(url: string, method: string, body: unknown) {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  /** Converts the campaign to a graph campaign. The form stops being available for it. */
  async function unlockAll() {
    if (!campaignId) return;
    setError(null);
    const problem = formProblem();
    if (problem) return setError(problem);
    if (
      !confirm(
        "Unlock all blocks? Your campaign keeps working exactly as it does now, but from here you edit it on the canvas and the form view is no longer available for it."
      )
    ) {
      return;
    }
    setFlowBusy("unlock");
    try {
      // Save the form first so the graph starts from what you see.
      const saved = await postJson(`/api/automations?id=${campaignId}`, "PATCH", buildPayload(isActive));
      if (!saved.success) return setError(saved.error ?? "Could not save the campaign");
      const res = await postJson(`/api/automations/flow?id=${campaignId}`, "POST", { action: "unlock" });
      if (!res.success) return setError(res.error ?? "Could not unlock the campaign");
      setFreeGraph(withPositions(res.data.graph));
      setUnlocked(true);
      setFlowVersion(1);
      setHasDraft(false);
      setSelectedNodeId("trigger");
      setFlowNotice("Unlocked. Add blocks from the palette and draw arrows between the dots.");
      router.replace(pathname);
    } catch {
      setError("Could not unlock the campaign");
    } finally {
      setFlowBusy(null);
    }
  }

  async function saveFlow(kind: "draft" | "publish") {
    if (!campaignId || !displayGraph) return;
    setError(null);
    setFlowNotice(null);
    if (kind === "publish") {
      if (!selectedAccountId) return setError("Connect an Instagram account first.");
      if (flowErrors.all.length > 0) {
        const first = flowErrors.all.find((e) => e.nodeId);
        if (first?.nodeId) {
          setSelectedNodeId(first.nodeId);
          setSideTab("block");
        }
        return setError(
          `Fix ${flowErrors.all.length} problem${flowErrors.all.length === 1 ? "" : "s"} before publishing.`
        );
      }
    }
    setFlowBusy(kind);
    try {
      const nameRes = await postJson(`/api/automations?id=${campaignId}`, "PATCH", {
        name: name.trim() || `Campaign for @${username}`,
      });
      if (!nameRes.success) return setError(nameRes.error ?? "Could not save the campaign");
      const res =
        kind === "publish"
          ? await postJson(`/api/automations/flow?id=${campaignId}`, "PUT", {
              graph: displayGraph,
              postUrl: triggerScope === "specific" ? postUrl : null,
            })
          : await postJson(`/api/automations/flow?id=${campaignId}`, "POST", {
              action: "draft",
              graph: displayGraph,
            });
      if (!res.success) {
        return setError(
          res.errors?.length === 1 && res.errors[0].message
            ? res.errors[0].message
            : res.errors?.length
              ? `The server found ${res.errors.length} problem(s) in the flow.`
              : res.error ?? "Could not save"
        );
      }
      if (kind === "publish") {
        setFreeGraph(withPositions(res.data.graph));
        setFlowVersion(res.data.version);
        setHasDraft(false);
        setFlowNotice(`Published as version ${res.data.version}. New conversations use it right away.`);
      } else {
        setHasDraft(true);
        setFlowNotice("Draft saved. The published version keeps running until you publish.");
      }
    } catch {
      setError("Could not save the flow");
    } finally {
      setFlowBusy(null);
    }
  }

  /** Stop / Go Live for an unlocked campaign: only the switch, never the old form fields. */
  async function setActiveOnly(value: boolean) {
    if (!campaignId) return;
    setSaving(true);
    setError(null);
    try {
      const res = await postJson(`/api/automations?id=${campaignId}`, "PATCH", { isActive: value });
      if (res.success) setIsActive(value);
      else setError(res.error ?? "Could not update the campaign");
    } catch {
      setError("Could not update the campaign");
    } finally {
      setSaving(false);
    }
  }

  function applyTemplate(id: string) {
    const tpl = FLOW_TEMPLATES.find((t) => t.id === id);
    const trig = displayGraph?.nodes[displayGraph.start];
    if (!tpl || trig?.type !== "trigger") return;
    if (!confirm(`Replace every block after the trigger with the "${tpl.label}" template?`)) return;
    setFreeGraph(withPositions(tpl.build(trig.data)));
    setSelectedNodeId("trigger");
    setFlowNotice("Template applied. Edit the texts and links, then publish.");
  }

  // Skip the current imported row without saving a campaign for it, advancing
  // to the next one (or finishing the import if it was the last).
  function skipRow() {
    if (!importQueue) return;
    setError(null);
    if (importQueue.length > 1) {
      const remaining = importQueue.slice(1);
      try {
        window.localStorage.setItem(IMPORT_QUEUE_KEY, JSON.stringify(remaining));
      } catch {
        // ignore
      }
      setImportQueue(remaining);
      prefillFromRow(remaining[0]);
      if (typeof window !== "undefined") window.scrollTo({ top: 0 });
      return;
    }
    // Last row skipped — finish the import.
    try {
      window.localStorage.removeItem(IMPORT_QUEUE_KEY);
      window.localStorage.removeItem(IMPORT_ACCOUNT_KEY);
    } catch {
      // ignore
    }
    router.push("/campaigns");
    router.refresh();
  }

  if (loading) {
    return <div className="panel h-64 rounded" />;
  }

  if (notFound) {
    return (
      <div className="panel rounded p-8 text-center">
        <p className="text-sm text-muted">Campaign not found.</p>
        <button
          onClick={() => router.push("/campaigns")}
          className="mt-4 rounded border border-border px-4 py-2 text-sm text-muted hover:text-foreground"
        >
          Back to campaigns
        </button>
      </div>
    );
  }

  const triggerPanel = (
    <TriggerPanel
      name={name}
      onNameChange={setName}
      accounts={accounts}
      selectedAccountId={selectedAccountId}
      onAccountChange={(id) => {
        setSelectedAccountId(id);
        setPostId(null);
        setPostUrl(null);
        setPostThumb(null);
      }}
      triggerScope={triggerScope}
      onTriggerScopeChange={setTriggerScope}
      postId={postId}
      usedPosts={usedPosts}
      onPostSelect={handlePostSelect}
      matchMode={matchMode}
      onMatchModeChange={setMatchMode}
      keywordText={keywordText}
      onKeywordTextChange={setKeywordText}
      dmTriggerEnabled={dmTriggerEnabled}
      onDmTriggerEnabledChange={setDmTriggerEnabled}
      publicReplyEnabled={publicReplyEnabled}
      onPublicReplyEnabledChange={setPublicReplyEnabled}
      publicReplyMessages={publicReplyMessages}
      onPublicReplyMessagesChange={setPublicReplyMessages}
    />
  );
  const openingPanel = (
    <OpeningPanel
      enabled={openingDmEnabled}
      onEnabledChange={setOpeningDmEnabled}
      message={openingDmMessage}
      onMessageChange={setOpeningDmMessage}
      buttonLabel={openingDmButtonLabel}
      onButtonLabelChange={setOpeningDmButtonLabel}
    />
  );
  const followPanel = (
    <FollowPanel
      enabled={requireFollow}
      onEnabledChange={setRequireFollow}
      message={followPromptMessage}
      onMessageChange={setFollowPromptMessage}
      buttonLabel={followPromptButtonLabel}
      onButtonLabelChange={setFollowPromptButtonLabel}
    />
  );
  const linksPanel = (
    <LinksPanel
      dmMessage={dmMessage}
      onDmMessageChange={setDmMessage}
      linkOpen={linkOpen}
      onLinkOpen={() => setLinkOpen(true)}
      destinationUrl={trackedDestinationUrl}
      onDestinationUrlChange={setTrackedDestinationUrl}
      onDestinationUrlBlur={ensureLinkToken}
      buttonLabel={linkButtonLabel}
      onButtonLabelChange={setLinkButtonLabel}
      secondLinkOpen={secondLinkOpen}
      onSecondLinkOpen={() => setSecondLinkOpen(true)}
      secondaryDestinationUrl={secondaryDestinationUrl}
      onSecondaryDestinationUrlChange={setSecondaryDestinationUrl}
      secondaryButtonLabel={secondaryButtonLabel}
      onSecondaryButtonLabelChange={setSecondaryButtonLabel}
    />
  );
  const followUpPanel = (
    <FollowUpPanel
      enabled={followUpEnabled}
      onEnabledChange={setFollowUpEnabled}
      message={followUpMessage}
      onMessageChange={setFollowUpMessage}
      delayMinutes={followUpDelayMinutes}
      onDelayMinutesChange={setFollowUpDelayMinutes}
    />
  );
  const preview = (
    <CampaignPreview
      tab={previewTab}
      onTabChange={setPreviewTab}
      username={username}
      avatarUrl={avatarUrl}
      postThumb={postThumb}
      caption={postCaption}
      sampleComment={keywords[0] ?? ""}
      dmTriggerEnabled={dmTriggerEnabled}
      publicReplyEnabled={publicReplyEnabled}
      publicReplyMessage={publicReplyMessages.find((m) => m.trim()) ?? ""}
      openingDmEnabled={openingDmEnabled}
      openingDmMessage={openingDmMessage}
      openingDmButtonLabel={openingDmButtonLabel}
      revealMessage={dmMessage}
      hasLink={Boolean(trackedDestinationUrl.trim())}
      linkButtonLabel={linkButtonLabel || "Open link"}
      linkUrl={trackedDestinationUrl.trim() || undefined}
      hasSecondLink={
        secondLinkOpen && Boolean(secondaryDestinationUrl.trim())
      }
      secondLinkButtonLabel={secondaryButtonLabel || "Open link"}
      requireFollow={requireFollow}
      followPromptMessage={followPromptMessage}
      followPromptButtonLabel={followPromptButtonLabel || "Ya te sigo"}
      followUpEnabled={followUpEnabled}
      followUpMessage={followUpMessage}
      followUpDelayMinutes={followUpDelayMinutes}
    />
  );

  const blockPanel = (() => {
    switch (selectedNodeId) {
      case "opening":
        return (
          <>
            {openingPanel}
            {(!openingDmMessage.trim() || !openingDmButtonLabel.trim()) && (
              <p className="mt-2 text-xs text-warning">
                Add a message and a button label or this block is skipped
              </p>
            )}
          </>
        );
      case "follow":
        return followPanel;
      case "links":
        return linksPanel;
      case "wait":
      case "followup":
        return followUpPanel;
      case "end":
        return <p className="text-sm text-muted">The conversation ends here.</p>;
      default:
        return triggerPanel;
    }
  })();

  const NODE_KIND: Record<string, BlockKind> = {
    trigger: "trigger",
    opening: "opening",
    follow: "followGate",
    links: "links",
    wait: "wait",
    followup: "text",
    end: "end",
  };
  const freeNode: FlowNode | undefined = displayGraph?.nodes[selectedNodeId ?? "trigger"];
  const selectedKind: BlockKind = unlocked
    ? (freeNode?.type ?? "trigger")
    : (NODE_KIND[selectedNodeId ?? "trigger"] ?? "trigger");
  const selectedTitle = KIND_TITLE[selectedKind] ?? "Block";

  const freeBlockPanel =
    unlocked && freeGraph && freeNode ? (
      freeNode.type === "trigger" ? (
        triggerPanel
      ) : (
        <FreePanel
          node={freeNode}
          isPromised={freeGraph.promisedResourceNodeId === selectedNodeId}
          onPromisedChange={(on) =>
            editFree((g) => {
              const next = { ...g };
              if (on) next.promisedResourceNodeId = selectedNodeId!;
              else if (g.promisedResourceNodeId === selectedNodeId) delete next.promisedResourceNodeId;
              return next;
            })
          }
          onChange={(node, shift) => editFree((g) => updateNode(g, selectedNodeId!, node, shift))}
          onRemove={() => handleFreeRemove(selectedNodeId!)}
          campaignLinks={(trackedLinksForPanel ?? []).slice(0, 2).map((l) => ({ label: l.label ?? "Link", url: l.destinationUrl }))}
          errors={flowErrors.byNode[selectedNodeId!] ?? []}
          audioLibrary={audioLibrary}
        />
      )
    ) : null;

  const viewHref = formView ? pathname : `${pathname}?vista=formulario`;

  return (
    <div className="space-y-6">
      {importQueue && (
        <div className="rounded border border-accent/30 bg-accent/5 px-4 py-3 text-sm">
          <span className="font-medium text-foreground">
            Importing {importTotal - importQueue.length + 1} of {importTotal}.
          </span>{" "}
          <span className="text-muted">
            Fields are prefilled from your CSV. Pick the reel, edit anything, and
            save to load the next one — or Skip if you don&rsquo;t want this one.
          </span>
        </div>
      )}

      {/* Top bar */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <div className="flex min-w-0 items-center gap-3">
          {mode === "edit" ? (
            <>
              <span className="truncate text-sm font-semibold text-foreground">
                {name || "Untitled campaign"}
              </span>
              <span
                className={`rounded px-2 py-0.5 text-xs font-semibold ${
                  isActive ? "bg-success/15 text-success" : "bg-zinc-500/15 text-muted"
                }`}
              >
                {isActive ? "LIVE" : "PAUSED"}
              </span>
            </>
          ) : (
            <span className="text-sm text-muted">New campaign</span>
          )}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {unlocked ? (
            <span className="mr-1 text-xs text-muted">
              {flowVersion ? `Published v${flowVersion}` : "Not published"}
              {hasDraft ? " · draft saved" : ""}
            </span>
          ) : (
            <>
              {mode === "edit" && !formView && (
                <button
                  type="button"
                  onClick={unlockAll}
                  disabled={flowBusy !== null || saving}
                  title="Edit this campaign as a free canvas with every block"
                  className="mr-1 inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm font-medium text-foreground hover:border-accent hover:text-accent disabled:opacity-50"
                >
                  <Unlock className="h-4 w-4" />
                  {flowBusy === "unlock" ? "Unlocking..." : "Unlock all blocks"}
                </button>
              )}
              <Link
                href={viewHref}
                replace
                className="mr-1 text-xs text-muted underline-offset-2 hover:text-foreground hover:underline"
              >
                {formView ? "View as canvas" : "View as form"}
              </Link>
            </>
          )}
          {importQueue && (
            <button
              type="button"
              onClick={skipRow}
              disabled={saving}
              className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-muted hover:text-foreground disabled:opacity-50"
            >
              {importQueue.length > 1 ? "Skip" : "Skip & finish"}
            </button>
          )}
          {mode === "edit" &&
            (isActive ? (
              <button
                type="button"
                onClick={() => (unlocked ? setActiveOnly(false) : handleSubmit(false))}
                disabled={saving}
                className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-muted hover:text-foreground disabled:opacity-50"
              >
                Stop
              </button>
            ) : (
              <button
                type="button"
                onClick={() => (unlocked ? setActiveOnly(true) : handleSubmit(true))}
                disabled={saving}
                className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-muted hover:text-foreground disabled:opacity-50"
              >
                Go Live
              </button>
            ))}
          {unlocked ? (
            <>
              <button
                type="button"
                onClick={() => saveFlow("draft")}
                disabled={flowBusy !== null}
                className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-foreground hover:border-border-hover disabled:opacity-50"
              >
                {flowBusy === "draft" ? "Saving..." : "Save draft"}
              </button>
              <button
                type="button"
                onClick={() => saveFlow("publish")}
                disabled={flowBusy !== null}
                className="rounded-lg bg-accent px-5 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
              >
                {flowBusy === "publish" ? "Publishing..." : "Publish"}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => handleSubmit(mode === "new" ? true : isActive)}
              disabled={saving}
              className="rounded-lg bg-accent px-5 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              {saving ? "Saving…" : mode === "new" ? "Go Live" : "Save changes"}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded border border-error/20 bg-error/10 p-3 text-sm text-error">
          {error}
        </div>
      )}

      {flowNotice && (
        <div className="rounded border border-success/30 bg-success/10 p-3 text-sm text-success">
          {flowNotice}
        </div>
      )}

      {unlocked && freeGraph && displayGraph ? (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-8">
          <div className="min-w-0 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-muted">
                Drag a block to move it. Drag from a dot to another block to connect them; select an
                arrow and press Backspace to remove it.
              </p>
              <select
                value=""
                onChange={(e) => e.target.value && applyTemplate(e.target.value)}
                aria-label="Start from a template"
                className="rounded-lg border border-border bg-surface px-3 py-1.5 text-sm text-foreground"
              >
                <option value="">Start from a template...</option>
                {FLOW_TEMPLATES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
            <FreeFlowCanvas
              graph={displayGraph}
              errors={flowErrors.byNode}
              selectedNodeId={selectedNodeId}
              onSelect={(id) => {
                setSelectedNodeId(id);
                setSideTab("block");
              }}
              onConnect={(src, port, target) => editFree((g) => connect(g, src, port, target))}
              onDisconnect={(src, port) => editFree((g) => disconnect(g, src, port))}
              onMove={(id, position) =>
                setFreeGraph((g) =>
                  g && g.nodes[id] ? { ...g, nodes: { ...g.nodes, [id]: { ...g.nodes[id], position } as FlowNode } } : g
                )
              }
              onAdd={handleFreeAdd}
              onRemove={handleFreeRemove}
              extras={canvasExtras}
            />
            {flowErrors.all.length > 0 ? (
              <div className="rounded-lg border border-error/20 bg-error/5 p-4">
                <p className="mb-2 text-sm font-semibold text-error">
                  {flowErrors.all.length} thing{flowErrors.all.length === 1 ? "" : "s"} to fix before publishing
                </p>
                <ul className="space-y-1 text-sm">
                  {flowErrors.all.map((e, i) => (
                    <li key={i}>
                      {e.nodeId ? (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedNodeId(e.nodeId!);
                            setSideTab("block");
                          }}
                          className="text-left text-error underline-offset-2 hover:underline"
                        >
                          <span className="font-medium">{KIND_TITLE[displayGraph.nodes[e.nodeId]?.type ?? "end"]}:</span>{" "}
                          {e.message}
                        </button>
                      ) : (
                        <span className="text-error">{e.message}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="text-sm text-success">The flow is ready to publish.</p>
            )}
          </div>
          <div className="min-w-0 space-y-4">
            <div className="flex items-center gap-2.5 border-b border-border pb-3">
              <IconTile kind={selectedKind} />
              <div className="min-w-0">
                <p className="text-[10px] font-semibold uppercase leading-3 tracking-wider text-muted">
                  {CATEGORY_LABEL[BLOCK_META[selectedKind].category]}
                </p>
                <p className="truncate text-sm font-semibold text-foreground">{selectedTitle}</p>
              </div>
            </div>
            {freeBlockPanel}
          </div>
        </div>
      ) : formView ? (
        /* min-w-0 on the cells: a grid item defaults to min-width:auto, so a
           long string widens the whole page instead of wrapping. */
        <div className="grid gap-6 lg:grid-cols-[300px_1fr] lg:gap-8">
          <div className="min-w-0 space-y-8">
            {triggerPanel}
            <Section title="They will get">
              {openingPanel}
              {followPanel}
            </Section>
            <Section title="And then, they will get">
              {linksPanel}
              {followUpPanel}
            </Section>
          </div>
          <div>
            <p className="mb-4 text-sm text-muted">Preview</p>
            <div className="flex min-w-0 justify-center lg:sticky lg:top-6 lg:block">
              {preview}
            </div>
          </div>
        </div>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-8">
          <div className="min-w-0">
            <FlowCanvas
              graph={graph}
              selectedNodeId={selectedNodeId}
              onSelect={setSelectedNodeId}
              onAdd={handleAdd}
              onRemove={handleRemove}
              extras={canvasExtras}
            />
          </div>
          <div className="min-w-0">
            <div role="tablist" className="mb-4 grid grid-cols-2 gap-1 rounded-lg bg-zinc-100 p-1">
              {(["block", "preview"] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  aria-selected={sideTab === t}
                  onClick={() => setSideTab(t)}
                  className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                    sideTab === t
                      ? "bg-white text-foreground shadow-sm"
                      : "text-muted hover:text-foreground"
                  }`}
                >
                  {t === "block" ? "Block" : "Preview"}
                </button>
              ))}
            </div>
            {sideTab === "block" ? (
              <div className="space-y-4">
                {selectedKind && (
                  <div className="flex items-center gap-2.5 border-b border-border pb-3">
                    <IconTile kind={selectedKind} />
                    <div className="min-w-0">
                      <p className="text-[10px] font-semibold uppercase leading-3 tracking-wider text-muted">
                        {CATEGORY_LABEL[BLOCK_META[selectedKind].category]}
                      </p>
                      <p className="truncate text-sm font-semibold text-foreground">
                        {selectedTitle}
                      </p>
                    </div>
                  </div>
                )}
                {blockPanel}
              </div>
            ) : (
              <div className="flex min-w-0 justify-center lg:block">{preview}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
