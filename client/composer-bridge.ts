import * as jsxRuntimeNs from "react/jsx-runtime";
import {
  EMPTY_DRAFT_HASH,
  type SyncedDraftRecord,
  buildAgentDraftKey,
  buildNewWorkspaceSyncKey,
  buildWorkspaceDraftSyncKey,
  hashAttachmentList,
  hashDraftRecord,
  isDraftEmpty,
} from "../shared/session-inputs";

type JsxFn = (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;

interface MutableJsxRuntime {
  jsx: JsxFn;
  jsxs: JsxFn;
  default?: unknown;
  [key: symbol]: unknown;
}

interface TextSourceLike {
  getSnapshot(): string;
  subscribe(listener: () => void): () => void;
}

interface MessageInputRefCurrent {
  replaceText?: (text: string, selection?: { start: number; end: number }) => void;
  getText?: () => string;
  isFocused?: () => boolean;
}

interface MessageInputRefLike {
  current: MessageInputRefCurrent | null;
}

interface PendingRemoteTarget {
  readonly prevText: string;
  readonly text: string;
  readonly prevAttHash: string;
  readonly attHash: string;
  readonly attachments: readonly unknown[];
  readonly staleTextUntil: number;
  readonly expiresAt: number;
}

interface ComposerInputContextValue {
  readonly textSource?: TextSourceLike;
  readonly setText?: (text: string) => void;
  readonly attachments?: readonly unknown[];
  readonly changeAttachments?: (
    next: readonly unknown[] | ((prev: readonly unknown[]) => readonly unknown[]),
  ) => void;
  readonly isLive?: () => boolean;
  readonly revealed?: boolean;
  readonly isFocused?: () => boolean;
  readonly isRevealed?: () => boolean;
}

interface LiveComposerHandle {
  readonly rawKey: string;
  readonly serverId: string;
  readonly rawAgentId: string;
  workspaceId: string | null;
  cwd: string | null;
  readonly isDraftTab: boolean;
  readonly isNewWorkspace: boolean;
  syncKey: string;
  textSource: TextSourceLike;
  unsubText: () => void;
  onChangeText: (text: string) => void;
  setText?: (text: string) => void;
  isLive?: () => boolean;
  isFocused?: () => boolean;
  isRevealed?: () => boolean;
  lastRevealed: boolean;
  attachments: readonly unknown[];
  onChangeAttachments: (
    next: readonly unknown[] | ((prev: readonly unknown[]) => readonly unknown[]),
  ) => void;
  clearDraft?: (lifecycle: "sent" | "abandoned") => void;
  lastAttachmentHash: string;
  lastTextSnapshot: string;
  lastTextReplacementKey: number | null;
  lastRenderedAt: number;
  pendingRemoteTarget: PendingRemoteTarget | null;
}

export type ComposerChangeKind = "text" | "attachments";

interface GlobalComposerObserverState {
  readonly origJsx: JsxFn;
  readonly origJsxs: JsxFn;
  readonly wrappedJsx: JsxFn;
  readonly wrappedJsxs: JsxFn;
  readonly observers: Set<(props: unknown) => void>;
  readonly recentComposerProps: Map<string, Record<string, unknown>>;
  readonly recentMessageInputProps: Map<string, Record<string, unknown>>;
}

const OBSERVER_STATE_KEY = Symbol.for("syncly.composerObserver.v6");
const PREV_OBSERVER_STATE_KEYS = [Symbol.for("syncly.composerObserver.v5")] as const;
const MAX_RECENT_PROPS_CACHE = 64;

function rememberRecentProps(
  cache: Map<string, Record<string, unknown>>,
  rawKey: string,
  props: Record<string, unknown>,
): void {
  cache.delete(rawKey);
  cache.set(rawKey, props);
  if (cache.size > MAX_RECENT_PROPS_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
}

/**
 * Unwraps esbuild/Metro ESM interop wrappers (`__toESM`) to locate the deepest real mutable
 * `react/jsx-runtime` `module.exports` object (matching Attachly & Sidebarly).
 */
function resolveMutableJsxRuntime(): MutableJsxRuntime | null {
  const candidates: MutableJsxRuntime[] = [];
  let cur: unknown = jsxRuntimeNs;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    const obj = cur as MutableJsxRuntime;
    if (typeof obj.jsx === "function" && typeof obj.jsxs === "function") {
      candidates.push(obj);
    }
    if (obj.default && obj.default !== cur) {
      cur = obj.default;
    } else {
      break;
    }
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]!;
    const jsxDesc = Object.getOwnPropertyDescriptor(candidate, "jsx");
    const jsxsDesc = Object.getOwnPropertyDescriptor(candidate, "jsxs");
    if (
      jsxDesc &&
      jsxsDesc &&
      (jsxDesc.writable || jsxDesc.configurable) &&
      (jsxsDesc.writable || jsxsDesc.configurable)
    ) {
      return candidate;
    }
  }
  return null;
}

function assignRuntimeFn(
  runtime: MutableJsxRuntime,
  key: "jsx" | "jsxs",
  fn: JsxFn,
): boolean {
  try {
    runtime[key] = fn;
    return runtime[key] === fn;
  } catch {
    try {
      Object.defineProperty(runtime, key, {
        value: fn,
        writable: true,
        configurable: true,
        enumerable: true,
      });
      return runtime[key] === fn;
    } catch {
      return false;
    }
  }
}

function computeSyncKey(input: {
  serverId: string;
  rawAgentId: string;
  workspaceId: string | null;
  isDraftTab: boolean;
  isNewWorkspace: boolean;
}): string {
  if (input.isNewWorkspace) {
    return buildNewWorkspaceSyncKey(input.serverId);
  }
  if (input.isDraftTab) {
    // Wait until workspaceId is resolved rather than emitting a bogus agent:draft_* key.
    return input.workspaceId
      ? buildWorkspaceDraftSyncKey(input.serverId, input.workspaceId)
      : "";
  }
  return buildAgentDraftKey(input.serverId, input.rawAgentId);
}

/**
 * Pure read-only observer of Paseo's `<Composer>` and `<MessageInput>` props across all platforms
 * (Desktop, Web, Android, iOS) and all composer types (running agent, New Agent draft tab, New Workspace).
 *
 * Strictly zero-mutation: never modifies React element types, props, refs, or children, and never
 * walks React Fiber trees. Safely chains alongside Attachly and Sidebarly across plugin reloads.
 */
export class ComposerBridge {
  private readonly onComposerChanged: (
    syncKey: string,
    kind: ComposerChangeKind,
    sourceRawKey?: string,
  ) => void;
  private readonly onComposerMounted: (syncKey: string) => void;
  private readonly onNeedWorkspaceResolution?: (rawAgentId: string, cwd: string | null) => void;

  private readonly handlesByRawKey = new Map<string, LiveComposerHandle>();
  private readonly inputRefsByRawKey = new Map<string, MessageInputRefLike>();
  private readonly workspaceIdByRawAgentId = new Map<string, string>();
  private readonly pendingMountTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private inSyncApplyKey: string | null = null;
  private targetServerId = "";
  private active = false;
  private disposed = false;
  private hookedRuntime: MutableJsxRuntime | null = null;
  private boundObserver: ((props: unknown) => void) | null = null;

  constructor(callbacks: {
    onComposerChanged: (syncKey: string, kind: ComposerChangeKind, sourceRawKey?: string) => void;
    onComposerMounted: (syncKey: string) => void;
    onNeedWorkspaceResolution?: (rawAgentId: string, cwd: string | null) => void;
  }) {
    this.onComposerChanged = callbacks.onComposerChanged;
    this.onComposerMounted = callbacks.onComposerMounted;
    this.onNeedWorkspaceResolution = callbacks.onNeedWorkspaceResolution;
  }

  listUnresolvedDraftHandles(): Array<{ rawAgentId: string; cwd: string | null }> {
    const out: Array<{ rawAgentId: string; cwd: string | null }> = [];
    for (const handle of this.handlesByRawKey.values()) {
      if (handle.isDraftTab && !handle.workspaceId) {
        out.push({ rawAgentId: handle.rawAgentId, cwd: handle.cwd });
      }
    }
    return out;
  }

  registerComposerWorkspace(rawAgentId: string, workspaceId: string): void {
    if (!rawAgentId || !workspaceId) return;
    this.workspaceIdByRawAgentId.set(rawAgentId, workspaceId);
    for (const handle of this.handlesByRawKey.values()) {
      if (handle.rawAgentId !== rawAgentId) continue;
      if (handle.workspaceId === workspaceId) continue;
      handle.workspaceId = workspaceId;
      const nextSyncKey = computeSyncKey({
        serverId: handle.serverId,
        rawAgentId: handle.rawAgentId,
        workspaceId: handle.workspaceId,
        isDraftTab: handle.isDraftTab,
        isNewWorkspace: handle.isNewWorkspace,
      });
      if (nextSyncKey && nextSyncKey !== handle.syncKey) {
        handle.syncKey = nextSyncKey;
        this.scheduleNotifyMounted(nextSyncKey);
      }
    }
  }

  runSuppressingEcho(syncKey: string, fn: () => void): void {
    const prev = this.inSyncApplyKey;
    this.inSyncApplyKey = syncKey;
    try {
      fn();
    } finally {
      this.inSyncApplyKey = prev;
    }
  }

  get isHookActive(): boolean {
    return this.hookedRuntime !== null && this.active && !this.disposed;
  }

  get liveComposerCount(): number {
    return this.listLiveSyncKeys().length;
  }

  setServerId(serverId: string): void {
    const changed = this.targetServerId !== serverId;
    this.targetServerId = serverId;
    if (!serverId) return;

    if (changed) {
      for (const [rawKey, handle] of this.handlesByRawKey) {
        if (handle.serverId !== serverId) {
          try {
            handle.unsubText();
          } catch {
            // Ignore unsubscribe errors.
          }
          this.handlesByRawKey.delete(rawKey);
          this.inputRefsByRawKey.delete(rawKey);
        }
      }
    }

    this.replayRecentPropsForTargetServer();
  }

  private replayRecentPropsForTargetServer(): void {
    if (!this.active || this.disposed || !this.targetServerId || !this.hookedRuntime) return;
    const state = this.hookedRuntime[OBSERVER_STATE_KEY] as GlobalComposerObserverState | undefined;
    if (!state) return;
    const prefix = `${this.targetServerId}:`;
    for (const [rawKey, props] of state.recentComposerProps) {
      if (rawKey.startsWith(prefix)) {
        try {
          this.captureComposerProps(props);
        } catch {
          // Ignore stale cached props.
        }
      }
    }
    for (const [rawKey, props] of state.recentMessageInputProps) {
      if (rawKey.startsWith(prefix)) {
        try {
          this.captureMessageInputProps(props);
        } catch {
          // Ignore stale cached props.
        }
      }
    }
  }

  start(): () => void {
    if (this.active) return () => this.stop();
    this.active = true;

    const runtime = resolveMutableJsxRuntime();
    if (!runtime) {
      return () => this.stop();
    }

    let state = runtime[OBSERVER_STATE_KEY] as GlobalComposerObserverState | undefined;

    const inspect = (props: unknown) => {
      if (!this.active || this.disposed || !props || typeof props !== "object") return;
      const p = props as Record<string, unknown>;
      // Fast O(1) discriminator: 99.9% of JSX elements fail on the first property read.
      if (typeof p.onChangeAttachments === "function") {
        this.captureComposerProps(p);
      } else if (typeof p.voiceAgentId === "string") {
        this.captureMessageInputProps(p);
      }
    };
    this.boundObserver = inspect;

    if (state) {
      state.observers.add(inspect);
      this.hookedRuntime = runtime;
      this.replayRecentPropsForTargetServer();
    } else {
      const origJsx = runtime.jsx;
      const origJsxs = runtime.jsxs;

      const nextState: GlobalComposerObserverState = {
        origJsx,
        origJsxs,
        wrappedJsx: origJsx,
        wrappedJsxs: origJsxs,
        observers: new Set([inspect]),
        recentComposerProps: new Map(),
        recentMessageInputProps: new Map(),
      };

      // Migrate observers & cached composer props from any older Syncly observer (which may have
      // been amputated by a legacy Forkly wrapper) without rewinding jsx-runtime.
      for (const prevKey of PREV_OBSERVER_STATE_KEYS) {
        const prev = runtime[prevKey] as GlobalComposerObserverState | undefined;
        if (!prev) continue;
        if (prev.recentComposerProps) {
          for (const [k, v] of prev.recentComposerProps) {
            rememberRecentProps(nextState.recentComposerProps, k, v);
          }
        }
        if (prev.recentMessageInputProps) {
          for (const [k, v] of prev.recentMessageInputProps) {
            rememberRecentProps(nextState.recentMessageInputProps, k, v);
          }
        }
        if (prev.observers) {
          for (const obs of prev.observers) {
            nextState.observers.add(obs);
          }
          prev.observers.clear();
        }
      }

      const dispatch = (props: unknown) => {
        if (!props || typeof props !== "object") return;
        const p = props as Record<string, unknown>;
        if (typeof p.onChangeAttachments === "function") {
          if (typeof p.serverId === "string" && p.serverId && typeof p.agentId === "string" && p.agentId) {
            rememberRecentProps(nextState.recentComposerProps, `${p.serverId}:${p.agentId}`, p);
          }
        } else if (typeof p.voiceAgentId === "string") {
          if (
            typeof p.voiceServerId === "string" &&
            p.voiceServerId &&
            p.voiceAgentId
          ) {
            rememberRecentProps(
              nextState.recentMessageInputProps,
              `${p.voiceServerId}:${p.voiceAgentId}`,
              p,
            );
          }
        } else {
          return;
        }
        for (const obs of nextState.observers) {
          try {
            obs(p);
          } catch {
            // Never interfere with React rendering or sibling host observers.
          }
        }
      };

      const wrappedJsx: JsxFn = (type, props, key) => {
        try {
          dispatch(props);
        } catch {
          // Never interfere with React rendering.
        }
        return origJsx(type, props, key);
      };

      const wrappedJsxs: JsxFn = (type, props, key) => {
        try {
          dispatch(props);
        } catch {
          // Never interfere with React rendering.
        }
        return origJsxs(type, props, key);
      };

      (nextState as { wrappedJsx: JsxFn }).wrappedJsx = wrappedJsx;
      (nextState as { wrappedJsxs: JsxFn }).wrappedJsxs = wrappedJsxs;

      const okJsx = assignRuntimeFn(runtime, "jsx", wrappedJsx);
      const okJsxs = okJsx ? assignRuntimeFn(runtime, "jsxs", wrappedJsxs) : false;

      if (okJsx && okJsxs) {
        runtime[OBSERVER_STATE_KEY] = nextState;
        this.hookedRuntime = runtime;
      } else {
        assignRuntimeFn(runtime, "jsx", origJsx);
        assignRuntimeFn(runtime, "jsxs", origJsxs);
        nextState.observers.clear();
        this.boundObserver = null;
      }
    }

    return () => this.stop();
  }

  stop(): void {
    this.active = false;
    this.disposed = true;

    const runtime = this.hookedRuntime;
    const observer = this.boundObserver;
    this.hookedRuntime = null;
    this.boundObserver = null;
    if (runtime) {
      const state = runtime[OBSERVER_STATE_KEY] as GlobalComposerObserverState | undefined;
      if (state) {
        if (observer) state.observers.delete(observer);
        // Restore originals only when all multi-host Syncly bridges stopped and nothing wrapped on top.
        if (
          state.observers.size === 0 &&
          runtime.jsx === state.wrappedJsx &&
          runtime.jsxs === state.wrappedJsxs
        ) {
          assignRuntimeFn(runtime, "jsx", state.origJsx);
          assignRuntimeFn(runtime, "jsxs", state.origJsxs);
          state.recentComposerProps.clear();
          state.recentMessageInputProps.clear();
          delete runtime[OBSERVER_STATE_KEY];
        }
      }
    }

    for (const timer of this.pendingMountTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingMountTimers.clear();

    for (const handle of this.handlesByRawKey.values()) {
      try {
        handle.unsubText();
      } catch {
        // Ignore unsubscribe errors.
      }
    }
    this.handlesByRawKey.clear();
    this.inputRefsByRawKey.clear();
    this.workspaceIdByRawAgentId.clear();
    this.inSyncApplyKey = null;
  }

  private extractComposerInputContext(p: Record<string, unknown>): {
    vn: ComposerInputContextValue | null;
    isDraftControls: boolean;
    isNewWorkspaceContext: boolean;
  } {
    const leftEl = p.leftContent as
      | { props?: { value?: unknown; children?: unknown } }
      | null
      | undefined;
    const rawVal = leftEl?.props?.value;
    const vn =
      rawVal && typeof rawVal === "object" ? (rawVal as ComposerInputContextValue) : null;
    const childProps = (
      leftEl?.props?.children as { props?: Record<string, unknown> } | null | undefined
    )?.props;
    const isDraftControls = typeof childProps?.draftId === "string";
    const isNewWorkspaceContext = childProps?.context === "new-workspace";
    return { vn, isDraftControls, isNewWorkspaceContext };
  }

  private captureMessageInputProps(p: Record<string, unknown>): void {
    const serverId = p.voiceServerId;
    const rawAgentId = p.voiceAgentId;
    const ref = p.ref;
    const onChangeText = p.onChangeText;
    const attachments = p.attachments;
    if (
      typeof serverId !== "string" ||
      !serverId ||
      typeof rawAgentId !== "string" ||
      !rawAgentId ||
      typeof onChangeText !== "function" ||
      !Array.isArray(attachments)
    ) {
      return;
    }
    if (!this.targetServerId || serverId !== this.targetServerId) return;

    const rawKey = `${serverId}:${rawAgentId}`;
    const hasObjectRef = Boolean(ref && typeof ref === "object" && "current" in ref);
    const prevRef = this.inputRefsByRawKey.get(rawKey);
    if (hasObjectRef) {
      this.inputRefsByRawKey.set(rawKey, ref as MessageInputRefLike);
    }

    const { vn, isDraftControls, isNewWorkspaceContext } = this.extractComposerInputContext(p);
    const now = Date.now();
    const attHash = hashAttachmentList(attachments);
    const tr = p.textReplacement as
      | { key?: unknown; kind?: unknown; text?: unknown }
      | undefined;
    const trKey = typeof tr?.key === "number" ? tr.key : null;
    const trKind = typeof tr?.kind === "string" ? tr.kind : null;
    const trText = typeof tr?.text === "string" ? tr.text : null;

    let existing = this.handlesByRawKey.get(rawKey);
    if (existing) {
      const prevAttHash = existing.lastAttachmentHash;
      const prevTrKey = existing.lastTextReplacementKey;
      const prevRevealed = existing.lastRevealed;
      existing.lastRenderedAt = now;
      if (trKey !== null) existing.lastTextReplacementKey = trKey;

      if (vn) {
        if (typeof vn.setText === "function") existing.setText = vn.setText;
        if (typeof vn.isLive === "function") existing.isLive = vn.isLive;
        if (typeof vn.isFocused === "function") existing.isFocused = vn.isFocused;
        if (typeof vn.isRevealed === "function") existing.isRevealed = vn.isRevealed;
        if (typeof vn.changeAttachments === "function") {
          existing.onChangeAttachments = vn.changeAttachments;
        }
        const nextRevealed = Boolean(vn.revealed || this.safeBool(vn.isLive));
        existing.lastRevealed = nextRevealed;
        if (!prevRevealed && nextRevealed && existing.syncKey) {
          this.scheduleNotifyMounted(existing.syncKey);
        }
        if (
          vn.textSource &&
          typeof vn.textSource.getSnapshot === "function" &&
          typeof vn.textSource.subscribe === "function" &&
          existing.textSource !== vn.textSource
        ) {
          try {
            existing.unsubText();
          } catch {
            // Ignore unsubscribe errors.
          }
          existing.textSource = vn.textSource;
          existing.unsubText = this.subscribeTextSource(existing);
        }
      }

      if (hasObjectRef && prevRef !== ref) {
        this.scheduleNotifyMounted(existing.syncKey);
      }

      if (trKey !== null && trKey !== prevTrKey && trKind === "hydrated" && trText === "") {
        if (existing.lastTextSnapshot.length > 0) {
          existing.pendingRemoteTarget = {
            prevText: "",
            text: existing.lastTextSnapshot,
            prevAttHash: existing.lastAttachmentHash,
            attHash: existing.lastAttachmentHash,
            attachments: existing.attachments,
            staleTextUntil: now + 400,
            expiresAt: now + 1_500,
          };
        }
        this.scheduleNotifyMounted(existing.syncKey);
      }

      if (this.inSyncApplyKey !== existing.syncKey) {
        const pending = existing.pendingRemoteTarget;
        if (pending && now < pending.expiresAt) {
          if (attHash === pending.attHash) {
            existing.attachments = attachments;
            existing.lastAttachmentHash = attHash;
            existing.pendingRemoteTarget = null;
          } else if (attHash === pending.prevAttHash) {
            existing.attachments = pending.attachments;
            existing.lastAttachmentHash = pending.attHash;
          } else {
            existing.pendingRemoteTarget = null;
            existing.attachments = attachments;
            existing.lastAttachmentHash = attHash;
            this.scheduleNotifyChanged(existing.syncKey, "attachments", existing.rawKey);
          }
        } else {
          if (pending) existing.pendingRemoteTarget = null;
          existing.attachments = attachments;
          existing.lastAttachmentHash = attHash;
          if (prevAttHash !== attHash) {
            this.scheduleNotifyChanged(existing.syncKey, "attachments", existing.rawKey);
          }
        }
      }
      return;
    }

    // Bootstrap already-mounted composers (whose parent didn't re-render when Syncly loaded/reloaded)
    // directly from Paseo's ComposerInputProvider value inside MessageInput's leftContent.
    const textSource = vn?.textSource;
    const changeAttachments = vn?.changeAttachments;
    if (
      !textSource ||
      typeof textSource.getSnapshot !== "function" ||
      typeof textSource.subscribe !== "function" ||
      typeof changeAttachments !== "function"
    ) {
      return;
    }

    const isNewWorkspace =
      isNewWorkspaceContext ||
      rawAgentId === "new-workspace" ||
      rawAgentId.startsWith("new-workspace:") ||
      rawAgentId.startsWith("workspace-setup:");
    const isDraftTab =
      !isNewWorkspace &&
      (isDraftControls || rawAgentId.startsWith("draft_") || rawAgentId.startsWith("tab_"));
    const workspaceId = this.workspaceIdByRawAgentId.get(rawAgentId) ?? null;
    const syncKey = computeSyncKey({
      serverId,
      rawAgentId,
      workspaceId,
      isDraftTab,
      isNewWorkspace,
    });
    const curText = this.safeGetText(textSource);
    const liveAtts = Array.isArray(vn?.attachments) ? vn.attachments : attachments;
    const liveAttHash = hashAttachmentList(liveAtts);

    const cwd = typeof p.cwd === "string" && p.cwd.trim().length > 0 ? p.cwd.trim() : null;
    const handle: LiveComposerHandle = {
      rawKey,
      serverId,
      rawAgentId,
      workspaceId,
      cwd,
      isDraftTab,
      isNewWorkspace,
      syncKey,
      textSource,
      unsubText: () => {},
      onChangeText: onChangeText as LiveComposerHandle["onChangeText"],
      setText: typeof vn?.setText === "function" ? vn.setText : undefined,
      isLive: typeof vn?.isLive === "function" ? vn.isLive : undefined,
      isFocused: typeof vn?.isFocused === "function" ? vn.isFocused : undefined,
      isRevealed: typeof vn?.isRevealed === "function" ? vn.isRevealed : undefined,
      lastRevealed: Boolean(vn?.revealed || this.safeBool(vn?.isLive)),
      attachments: liveAtts,
      onChangeAttachments: changeAttachments,
      lastAttachmentHash: liveAttHash,
      lastTextSnapshot: curText,
      lastTextReplacementKey: trKey,
      lastRenderedAt: now,
      pendingRemoteTarget: null,
    };
    handle.unsubText = this.subscribeTextSource(handle);
    this.handlesByRawKey.set(rawKey, handle);
    if (syncKey) {
      this.scheduleNotifyMounted(syncKey);
    } else if (isDraftTab) {
      this.onNeedWorkspaceResolution?.(rawAgentId, cwd);
    }
  }

  private captureComposerProps(p: Record<string, unknown>): void {
    const serverId = p.serverId;
    const rawAgentId = p.agentId;
    const onChangeText = p.onChangeText;
    const onChangeAttachments = p.onChangeAttachments;
    const clearDraft = p.clearDraft;
    const attachments = p.attachments;
    const textSource = p.textSource as TextSourceLike | undefined;

    if (
      typeof serverId !== "string" ||
      !serverId ||
      typeof rawAgentId !== "string" ||
      !rawAgentId ||
      typeof onChangeText !== "function" ||
      typeof onChangeAttachments !== "function" ||
      typeof clearDraft !== "function" ||
      !Array.isArray(attachments) ||
      !textSource ||
      typeof textSource.getSnapshot !== "function" ||
      typeof textSource.subscribe !== "function"
    ) {
      return;
    }
    if (!this.targetServerId || serverId !== this.targetServerId) return;

    const workspaceId =
      typeof p.workspaceId === "string" && p.workspaceId.trim().length > 0
        ? p.workspaceId.trim()
        : (this.workspaceIdByRawAgentId.get(rawAgentId) ?? null);
    if (workspaceId) {
      this.workspaceIdByRawAgentId.set(rawAgentId, workspaceId);
    }
    const isNewWorkspace =
      rawAgentId === "new-workspace" ||
      rawAgentId.startsWith("new-workspace:") ||
      rawAgentId.startsWith("workspace-setup:");
    const isDraftTab = !isNewWorkspace && Boolean(p.agentControls) && workspaceId !== null;
    const syncKey = computeSyncKey({
      serverId,
      rawAgentId,
      workspaceId,
      isDraftTab,
      isNewWorkspace,
    });

    const rawKey = `${serverId}:${rawAgentId}`;
    const attHash = hashAttachmentList(attachments);
    const curText = this.safeGetText(textSource);
    const now = Date.now();
    const tr = p.textReplacement as
      | { key?: unknown; kind?: unknown; text?: unknown }
      | undefined;
    const trKey = typeof tr?.key === "number" ? tr.key : null;
    const trKind = typeof tr?.kind === "string" ? tr.kind : null;
    const trText = typeof tr?.text === "string" ? tr.text : null;

    let existing = this.handlesByRawKey.get(rawKey);
    if (existing) {
      const ref = this.inputRefsByRawKey.get(rawKey);
      if (ref && ref.current === null && now - existing.lastRenderedAt >= 500) {
        // Previously unmounted composer remounted with the same rawKey; treat as fresh mount.
        try {
          existing.unsubText();
        } catch {
          // Ignore unsubscribe errors.
        }
        this.handlesByRawKey.delete(rawKey);
        this.inputRefsByRawKey.delete(rawKey);
        existing = undefined;
      }
    }

    if (existing) {
      const prevSyncKey = existing.syncKey;
      const prevAttHash = existing.lastAttachmentHash;
      const prevText = existing.lastTextSnapshot;
      const prevTrKey = existing.lastTextReplacementKey;
      existing.workspaceId = workspaceId ?? existing.workspaceId;
      existing.syncKey = syncKey;
      existing.onChangeText = onChangeText as LiveComposerHandle["onChangeText"];
      existing.onChangeAttachments = onChangeAttachments as LiveComposerHandle["onChangeAttachments"];
      existing.clearDraft = clearDraft as LiveComposerHandle["clearDraft"];
      existing.lastRenderedAt = now;
      if (trKey !== null) {
        existing.lastTextReplacementKey = trKey;
      }

      if (existing.textSource !== textSource) {
        try {
          existing.unsubText();
        } catch {
          // Ignore old unsubscribe error.
        }
        existing.textSource = textSource;
        existing.unsubText = this.subscribeTextSource(existing);
      }

      if (prevSyncKey !== syncKey) {
        this.scheduleNotifyMounted(syncKey);
      }

      // Paseo's async useDraft mount effect emits textReplacement={kind:"hydrated", text:""} after mount,
      // which causes MessageInput to reset the native TextInput. Guard against echoing that wipe and
      // re-trigger mount hydration right after it commits.
      if (trKey !== null && trKey !== prevTrKey && trKind === "hydrated" && trText === "") {
        if (existing.lastTextSnapshot.length > 0) {
          existing.pendingRemoteTarget = {
            prevText: "",
            text: existing.lastTextSnapshot,
            prevAttHash: existing.lastAttachmentHash,
            attHash: existing.lastAttachmentHash,
            attachments: existing.attachments,
            staleTextUntil: now + 400,
            expiresAt: now + 1_500,
          };
        }
        this.scheduleNotifyMounted(syncKey);
      }

      if (this.inSyncApplyKey === syncKey) {
        return;
      }

      // Guard against intermediate pre-commit React renders carrying stale attachments while
      // a remote onChangeAttachments() call is still committing in Paseo's useDraftStore.
      const pending = existing.pendingRemoteTarget;
      if (pending) {
        if (now >= pending.expiresAt) {
          existing.pendingRemoteTarget = null;
        } else if (attHash === pending.attHash) {
          // Remote attachments committed cleanly; clear guard and check for any brand-new user text.
          existing.attachments = attachments;
          existing.lastAttachmentHash = attHash;
          existing.pendingRemoteTarget = null;
          const isStaleTextEcho =
            now < pending.staleTextUntil &&
            curText === pending.prevText &&
            curText !== pending.text;
          if (!isStaleTextEcho && curText !== existing.lastTextSnapshot) {
            existing.lastTextSnapshot = curText;
            this.scheduleNotifyChanged(syncKey, "text", existing.rawKey);
          }
          return;
        } else if (attHash === pending.prevAttHash) {
          // Intermediate pre-commit render still carrying pre-apply attachments; keep target attachments.
          existing.attachments = pending.attachments;
          existing.lastAttachmentHash = pending.attHash;
          const isStaleTextEcho =
            now < pending.staleTextUntil &&
            curText === pending.prevText &&
            curText !== pending.text;
          if (!isStaleTextEcho && curText !== existing.lastTextSnapshot) {
            existing.lastTextSnapshot = curText;
            this.scheduleNotifyChanged(syncKey, "text", existing.rawKey);
          }
          return;
        } else {
          // User immediately added/removed a genuinely new attachment before the previous commit settled.
          existing.pendingRemoteTarget = null;
        }
      }

      existing.attachments = attachments;
      existing.lastAttachmentHash = attHash;
      existing.lastTextSnapshot = curText;

      if (prevAttHash !== attHash) {
        this.scheduleNotifyChanged(syncKey, "attachments", existing.rawKey);
      } else if (prevText !== curText) {
        this.scheduleNotifyChanged(syncKey, "text", existing.rawKey);
      }
      return;
    }

    const cwd = typeof p.cwd === "string" && p.cwd.trim().length > 0 ? p.cwd.trim() : null;
    const handle: LiveComposerHandle = {
      rawKey,
      serverId,
      rawAgentId,
      workspaceId,
      cwd,
      isDraftTab,
      isNewWorkspace,
      syncKey,
      textSource,
      unsubText: () => {},
      onChangeText: onChangeText as LiveComposerHandle["onChangeText"],
      lastRevealed: true,
      attachments,
      onChangeAttachments: onChangeAttachments as LiveComposerHandle["onChangeAttachments"],
      clearDraft: clearDraft as LiveComposerHandle["clearDraft"],
      lastAttachmentHash: attHash,
      lastTextSnapshot: curText,
      lastTextReplacementKey: trKey,
      lastRenderedAt: now,
      pendingRemoteTarget: null,
    };
    handle.unsubText = this.subscribeTextSource(handle);
    this.handlesByRawKey.set(rawKey, handle);
    if (syncKey) {
      this.scheduleNotifyMounted(syncKey);
    } else if (isDraftTab) {
      this.onNeedWorkspaceResolution?.(rawAgentId, cwd);
    }
  }

  private safeGetText(textSource: TextSourceLike): string {
    try {
      const val = textSource.getSnapshot();
      return typeof val === "string" ? val : "";
    } catch {
      return "";
    }
  }

  private safeGetEditorText(handle: LiveComposerHandle): string | null {
    const inputRef = this.inputRefsByRawKey.get(handle.rawKey)?.current;
    if (!inputRef || typeof inputRef.getText !== "function") return null;
    try {
      const val = inputRef.getText();
      return typeof val === "string" ? val : null;
    } catch {
      return null;
    }
  }

  private subscribeTextSource(handle: LiveComposerHandle): () => void {
    try {
      return handle.textSource.subscribe(() => {
        if (this.disposed || this.inSyncApplyKey === handle.syncKey) return;
        const nextText = this.safeGetText(handle.textSource);
        if (nextText === handle.lastTextSnapshot) return;
        const pending = handle.pendingRemoteTarget;
        if (
          pending &&
          Date.now() < pending.staleTextUntil &&
          nextText === pending.prevText &&
          nextText !== pending.text
        ) {
          return;
        }
        handle.lastTextSnapshot = nextText;
        this.scheduleNotifyChanged(handle.syncKey, "text", handle.rawKey);
      });
    } catch {
      return () => {};
    }
  }

  private scheduleNotifyChanged(
    syncKey: string,
    kind: ComposerChangeKind,
    sourceRawKey?: string,
  ): void {
    if (!syncKey) return;
    setTimeout(() => {
      if (this.disposed || this.inSyncApplyKey === syncKey) return;
      this.onComposerChanged(syncKey, kind, sourceRawKey);
    }, 0);
  }

  private scheduleNotifyMounted(syncKey: string): void {
    if (!syncKey) return;
    const prev = this.pendingMountTimers.get(syncKey);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.pendingMountTimers.delete(syncKey);
      if (this.disposed) return;
      this.onComposerMounted(syncKey);
    }, 45);
    this.pendingMountTimers.set(syncKey, timer);
  }

  private isHandleMounted(handle: LiveComposerHandle, now: number): boolean {
    const ref = this.inputRefsByRawKey.get(handle.rawKey);
    if (ref) {
      if (ref.current !== null) return true;
      // Allow a brief grace window after initial render while React commits ref.current.
      return now - handle.lastRenderedAt < 500;
    }
    return true;
  }

  private pruneUnmountedHandles(): void {
    const now = Date.now();
    for (const [rawKey, handle] of this.handlesByRawKey) {
      const ref = this.inputRefsByRawKey.get(rawKey);
      if (ref && ref.current === null && now - handle.lastRenderedAt >= 500) {
        try {
          handle.unsubText();
        } catch {
          // Ignore unsubscribe errors.
        }
        this.handlesByRawKey.delete(rawKey);
        this.inputRefsByRawKey.delete(rawKey);
      }
    }
    while (this.handlesByRawKey.size > 64) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [rawKey, handle] of this.handlesByRawKey) {
        if (handle.lastRenderedAt < oldestTime) {
          oldestTime = handle.lastRenderedAt;
          oldestKey = rawKey;
        }
      }
      if (!oldestKey) break;
      const oldest = this.handlesByRawKey.get(oldestKey);
      try {
        oldest?.unsubText();
      } catch {
        // Ignore unsubscribe errors.
      }
      this.handlesByRawKey.delete(oldestKey);
      this.inputRefsByRawKey.delete(oldestKey);
    }
  }

  private safeBool(fn?: () => boolean): boolean {
    if (!fn) return false;
    try {
      return Boolean(fn());
    } catch {
      return false;
    }
  }

  private getActiveHandlesForSyncKey(syncKey: string): LiveComposerHandle[] {
    this.pruneUnmountedHandles();
    const now = Date.now();
    const active: LiveComposerHandle[] = [];
    for (const handle of this.handlesByRawKey.values()) {
      if (handle.syncKey !== syncKey) continue;
      if (this.isHandleMounted(handle, now)) {
        active.push(handle);
      }
    }
    return active.sort((a, b) => {
      const focusDiff = Number(this.safeBool(b.isFocused)) - Number(this.safeBool(a.isFocused));
      if (focusDiff !== 0) return focusDiff;
      const revDiff = Number(this.safeBool(b.isRevealed)) - Number(this.safeBool(a.isRevealed));
      if (revDiff !== 0) return revDiff;
      return b.lastRenderedAt - a.lastRenderedAt;
    });
  }

  hasLiveComposer(syncKey: string): boolean {
    return this.getActiveHandlesForSyncKey(syncKey).length > 0;
  }

  listLiveSyncKeys(): string[] {
    this.pruneUnmountedHandles();
    const now = Date.now();
    const keys = new Set<string>();
    for (const handle of this.handlesByRawKey.values()) {
      if (handle.syncKey && this.isHandleMounted(handle, now)) {
        keys.add(handle.syncKey);
      }
    }
    return Array.from(keys);
  }

  /** Reads the live in-memory draft (text + attachments) from the mounted Composer handle. */
  readLiveDraft(syncKey: string, preferredRawKey?: string): SyncedDraftRecord | null {
    const handles = this.getActiveHandlesForSyncKey(syncKey);
    const handle =
      (preferredRawKey ? handles.find((h) => h.rawKey === preferredRawKey) : undefined) ??
      handles[0];
    if (!handle) return null;

    const text = this.safeGetText(handle.textSource);
    const attachments = [...handle.attachments];
    const empty = text.length === 0 && attachments.length === 0;
    return {
      input: { text, attachments },
      lifecycle: empty ? "abandoned" : "active",
      updatedAt: Date.now(),
      version: 1,
    };
  }

  /** Inspects all active handles for `syncKey` to see if any handle needs mount hydration. */
  inspectHydrationState(
    syncKey: string,
    targetText: string,
    targetAttHash: string,
  ): {
    hasHandles: boolean;
    allMatch: boolean;
    canSafelyHydrate: boolean;
    hasUnattachedRef: boolean;
  } {
    const handles = this.getActiveHandlesForSyncKey(syncKey);
    if (handles.length === 0) {
      return { hasHandles: false, allMatch: true, canSafelyHydrate: false, hasUnattachedRef: false };
    }
    let allMatch = true;
    let canSafelyHydrate = false;
    let hasUnattachedRef = false;

    for (const handle of handles) {
      const curText = this.safeGetText(handle.textSource);
      const editorText = this.safeGetEditorText(handle);
      const curAttHash = hashAttachmentList(handle.attachments);
      const inputRef = this.inputRefsByRawKey.get(handle.rawKey)?.current;
      const hasRef = Boolean(
        (inputRef && typeof inputRef.replaceText === "function") ||
          typeof handle.setText === "function",
      );
      if (!hasRef) hasUnattachedRef = true;

      const textMatches =
        curText === targetText &&
        (editorText === null ? hasRef || targetText.length === 0 : editorText === targetText);
      const attsMatch = curAttHash === targetAttHash;

      if (!textMatches || !attsMatch) {
        allMatch = false;
        const isEmpty = curText.length === 0 && handle.attachments.length === 0;
        const targetIsEmpty = targetText.length === 0 && targetAttHash === "none";
        if (
          isEmpty ||
          targetIsEmpty ||
          (editorText !== null && editorText === "") ||
          (curText === targetText && !attsMatch) ||
          !hasRef
        ) {
          canSafelyHydrate = true;
        }
      }
    }

    return { hasHandles: true, allMatch, canSafelyHydrate, hasUnattachedRef };
  }

  /**
   * Applies a synced draft directly to every live mounted Composer matching `syncKey`.
   * Returns `{ handled, appliedLive, mutated }`: `appliedLive` is true only when at least one
   * active (non-backgrounded) composer handle received the update directly.
   */
  applyToLiveComposer(
    syncKey: string,
    record: SyncedDraftRecord,
    forceTextSync = false,
  ): { handled: boolean; appliedLive: boolean; mutated: boolean } {
    const handles = this.getActiveHandlesForSyncKey(syncKey);
    if (handles.length === 0) {
      return { handled: false, appliedLive: false, mutated: false };
    }

    const nextEmpty = isDraftEmpty(record);
    const nextText = nextEmpty ? "" : record.input.text;
    const nextAttachments = nextEmpty ? [] : [...record.input.attachments];
    const nextAttHash = hashAttachmentList(nextAttachments);
    let mutated = false;
    let anyAppliedLive = false;

    const now = Date.now();
    this.inSyncApplyKey = syncKey;
    try {
      for (const handle of handles) {
        const curText = this.safeGetText(handle.textSource);
        const editorText = this.safeGetEditorText(handle);
        const curAttHash = hashAttachmentList(handle.attachments);
        const textChanged =
          curText !== nextText || (editorText !== null && editorText !== nextText);
        const attsChanged = curAttHash !== nextAttHash;
        const shouldForceText = forceTextSync && editorText === null;

        const inputRef = this.inputRefsByRawKey.get(handle.rawKey)?.current;
        const canReplaceText = Boolean(inputRef && typeof inputRef.replaceText === "function");
        const canSetText = typeof handle.setText === "function";
        const handleIsLive =
          typeof handle.isLive === "function"
            ? this.safeBool(handle.isLive)
            : canReplaceText || handle.lastRevealed;
        if (handleIsLive && (canReplaceText || canSetText)) {
          anyAppliedLive = true;
        }

        if (!textChanged && !attsChanged && !nextEmpty && !shouldForceText) {
          continue;
        }

        const hadAttachments = handle.attachments.length > 0;
        if (textChanged || attsChanged) {
          mutated = true;
        }
        handle.lastAttachmentHash = nextAttHash;
        handle.attachments = nextAttachments;

        if (textChanged || nextEmpty || shouldForceText) {
          handle.lastTextSnapshot = nextText;
          handle.pendingRemoteTarget = {
            prevText: curText,
            text: nextText,
            prevAttHash: curAttHash,
            attHash: nextAttHash,
            attachments: nextAttachments,
            staleTextUntil: now + 350,
            expiresAt: now + 1_500,
          };
          if (canReplaceText) {
            try {
              inputRef!.replaceText!(nextText);
            } catch {
              if (canSetText) handle.setText!(nextText);
              else handle.onChangeText(nextText);
            }
          } else if (canSetText) {
            try {
              handle.setText!(nextText);
            } catch {
              handle.onChangeText(nextText);
            }
          }
          if (this.safeGetText(handle.textSource) !== nextText) {
            handle.onChangeText(nextText);
          }
        } else {
          handle.pendingRemoteTarget = {
            prevText: curText,
            text: curText,
            prevAttHash: curAttHash,
            attHash: nextAttHash,
            attachments: nextAttachments,
            staleTextUntil: now + 250,
            expiresAt: now + 1_500,
          };
        }

        if (attsChanged || (nextEmpty && hadAttachments)) {
          handle.onChangeAttachments(nextAttachments);
        }

        if (nextEmpty && typeof handle.clearDraft === "function") {
          try {
            handle.clearDraft(record.lifecycle === "sent" ? "sent" : "abandoned");
          } catch {
            // Ignore clearDraft errors if tab is unmounting.
          }
        }
      }
    } finally {
      if (this.inSyncApplyKey === syncKey) {
        this.inSyncApplyKey = null;
      }
    }

    return { handled: true, appliedLive: anyAppliedLive, mutated };
  }

  /** Returns the current live draft hash for a mounted composer, or null if not mounted. */
  getLiveDraftHash(syncKey: string): string | null {
    const draft = this.readLiveDraft(syncKey);
    if (!draft) return null;
    return hashDraftRecord(draft) || EMPTY_DRAFT_HASH;
  }
}
