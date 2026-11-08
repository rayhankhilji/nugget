import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  ApiError,
  api,
  askInConversation,
  CHAT_TIERS,
  chatHistory,
  events,
  errorMessage,
  isCommandMissing,
  isOpenableUrl,
  onAskRestarted,
  runtimeRetry,
  type AnswerCheck,
  type AskRestarted,
  type AskDateFilter,
  type AskStarted,
  type ChatDone,
  type ChatMessage,
  type Citation,
  type ProviderInfo,
  type QuickAskHandover,
  type RuntimeInfo,
  type StoredChatMessage,
  type StoredConversation,
  type Tier,
} from "../api";
import { useAsync, useEvent, useOpener } from "../hooks";
import { Icon } from "../components/Icon";
import { LiveStatus } from "../components/Live";
import { requestPage, usePendingChatAsk, usePendingChatHandover, usePendingChatOpen, usePendingNewChat } from "../hooks.nav";
import { handoverCitations, handoverExpired } from "../quickask/handover";
import { localityLabel, tierLabel } from "../format";
import { GoToPage } from "../components/GoToPage";
import { Badge, ErrorNote, PageHeader } from "../components/ui";
import { CopyButton } from "../components/CopyButton";
import { Announce, useAnnouncer } from "../components/Announce";
import { Markdown, type CitationLinks } from "../components/Markdown";
import { citedNumbers, groupSources, stripCitationMarkers, withheldNotice, type SourceEntry } from "../citations";
import { Trans, useT } from "../i18n";
import { askCitations } from "../askSearch";
import { AskDateNote, PartialBadge } from "../components/AskSearchNote";
import { textDir } from "../bidi";
import "../styles-chat.css";

interface Turn {
  id: number;
  role: "user" | "assistant";
  text: string;
  /** Assistant turns only. */
  streamId?: string;
  provider?: string;
  state?: "pending" | "streaming" | "done" | "error" | "cancelled";
  error?: string;
  tokens?: { input: number | null; output: number | null };
  /** Sources the reply's `[n]` markers refer to, when the reply came with any. */
  citations?: Citation[];
  /** What was searched, when the daemon rewrote a follow-up (not saved). */
  queryRewrite?: string;
  /** Sensitive items withheld from a cloud model (not saved). */
  excludedSensitive?: number;
  /** The question's date range and how it filtered the search (not saved). */
  dateFilter?: AskDateFilter;
  /** Sources were on but none matched, so this is a plain chat answer. */
  generalAnswer?: boolean;
  /** The daemon's post-check of a sourced answer (`chat.done`), when it came with one. */
  check?: AnswerCheck;
}

const SOURCES_KEY = "nugget.chat.useSources";

/** Whether Chat answers from the user's sources (default on). */
export function readUseSources(): boolean {
  try {
    return localStorage.getItem(SOURCES_KEY) !== "false";
  } catch {
    return true;
  }
}

export function writeUseSources(on: boolean): void {
  try {
    localStorage.setItem(SOURCES_KEY, on ? "true" : "false");
  } catch {
    /* storage unavailable: the choice lasts for this session */
  }
}

/** Deltas/done events that arrive before `chat` returns its stream id. */
interface Early {
  text: string;
  done?: ChatDone;
  /** The latest `ask.restarted`: the stream moved on to another provider before the reply came. */
  restarted?: AskRestarted;
}

/** A sourced reply's stream moved on to another provider: its sources and provider are now these. */
function restartTurn(turn: Turn, r: AskRestarted): Turn {
  return {
    ...turn,
    provider: r.provider,
    citations: r.general ? undefined : askCitations(r),
    excludedSensitive: r.excluded_sensitive ?? 0,
    generalAnswer: r.general ? true : undefined,
    dateFilter: r.date ?? undefined,
  };
}

let nextTurnId = 1;

/**
 * An answer check as the page uses it, from `chat.done` or a saved turn (which may predate it or
 * come from another version); `undefined` when there is nothing usable.
 */
export function answerCheckOf(v: unknown): AnswerCheck | undefined {
  if (!v || typeof v !== "object") return undefined;
  const c = v as Partial<Record<keyof AnswerCheck, unknown>>;
  const count = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  const flagged = (Array.isArray(c.flagged) ? c.flagged : []).flatMap((f: unknown) => {
    const x = f as { text?: unknown; reason?: unknown } | null;
    if (!x || typeof x.text !== "string" || !x.text.trim()) return [];
    // The reason is kept as sent (a newer one is only labelled like `unsupported`); none at all means `unsupported`.
    return [{ text: x.text, reason: typeof x.reason === "string" && x.reason ? x.reason : "unsupported" }];
  });
  return { not_found: c.not_found === true, claims: count(c.claims), flagged, invalid_citations: count(c.invalid_citations) };
}

/** Bounds matching `src-tauri/src/history.rs` (chars, so the byte limits always hold). */
const MAX_SAVED_TEXT = 60_000;
const MAX_SAVED_ERROR = 1_000;
const MAX_SAVED_MESSAGES = 200;
const MAX_TITLE = 80;
/** Flagged claims saved per answer (`MAX_FLAGGED` in history.rs), and chars kept of each claim and reason. */
const MAX_SAVED_FLAGGED = 200;
const MAX_SAVED_CLAIM = 1_000;
const MAX_SAVED_REASON = 64;
/** A saved check's JSON size limit (`MAX_MESSAGE_BYTES` in history.rs). */
const MAX_SAVED_CHECK_BYTES = 256 * 1024;

/**
 * A check as saved with its (possibly cut) reply text: only claims that are in that text, bounded
 * so the shell never refuses the conversation; the flagged list goes if it is still too big.
 */
export function storedCheck(check: AnswerCheck, text: string): AnswerCheck {
  const flagged = check.flagged
    .filter((f) => text.includes(f.text))
    .slice(0, MAX_SAVED_FLAGGED)
    .map((f) => ({ text: f.text.slice(0, MAX_SAVED_CLAIM), reason: f.reason.slice(0, MAX_SAVED_REASON) }));
  const out: AnswerCheck = { ...check, flagged };
  if (new TextEncoder().encode(JSON.stringify(out)).length > MAX_SAVED_CHECK_BYTES) out.flagged = [];
  return out;
}

function newConversationId(): string {
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const isActive = (x: Turn) => x.state === "pending" || x.state === "streaming";

/** The conversation so far as the model gets it: questions and settled replies. */
function historyOf(turns: readonly Turn[]): ChatMessage[] {
  return (
    turns
      .filter((x) => x.role === "user" || x.state === "done" || (x.state === "cancelled" && x.text))
      // An earlier reply's `[n]` markers pointed at that reply's passages: drop them.
      .map((x) => ({ role: x.role, text: x.role === "assistant" ? stripCitationMarkers(x.text) : x.text }))
  );
}

/**
 * Whether a failed reply came from an on-device model server (so Status has the details and a
 * Retry): its provider is a local runtime's, or it failed before any provider answered while the
 * local chat model is down.
 */
export function failedOnDevice(turn: Pick<Turn, "provider">, runtimes: readonly RuntimeInfo[] | null): boolean {
  if (turn.provider) {
    return turn.provider.startsWith("local-") || !!runtimes?.some((r) => r.provider === turn.provider);
  }
  // `stopped` is an installed model at rest (not started yet, or stopped when idle): not a failure.
  return !!runtimes?.some((r) => r.role === "chat" && (r.state === "failed" || r.gave_up === true || (r.state === "starting" && !!r.error)));
}

/** Settled turns as saved; a turn still streaming (e.g. when leaving the page) counts as stopped. */
function toStored(turns: readonly Turn[]): StoredChatMessage[] {
  return turns.slice(-MAX_SAVED_MESSAGES).map((x) => {
    const text = x.text.slice(0, MAX_SAVED_TEXT);
    if (x.role === "user") return { role: "user", text };
    const state = isActive(x) ? "cancelled" : (x.state as "done" | "error" | "cancelled");
    const m: StoredChatMessage = { role: "assistant", text, state };
    if (x.provider) m.provider = x.provider.slice(0, 200);
    if (x.error) m.error = x.error.slice(0, MAX_SAVED_ERROR);
    if (x.tokens?.output != null) m.output_tokens = x.tokens.output;
    if (x.citations?.length) m.citations = x.citations;
    if (x.generalAnswer) m.general_answer = true;
    if (x.check) m.check = storedCheck(x.check, text);
    return m;
  });
}

function fromStored(messages: readonly StoredChatMessage[]): Turn[] {
  return messages.map((m) =>
    m.role === "user"
      ? { id: nextTurnId++, role: "user", text: m.text }
      : {
          id: nextTurnId++,
          role: "assistant",
          text: m.text,
          provider: m.provider ?? undefined,
          state: m.state ?? "done",
          error: m.error ?? undefined,
          tokens: m.output_tokens != null ? { input: null, output: m.output_tokens } : undefined,
          citations: m.citations ?? undefined,
          generalAnswer: m.general_answer === true || undefined,
          check: answerCheckOf(m.check),
        },
  );
}

function titleOf(turns: readonly Turn[]): string {
  const first = turns.find((x) => x.role === "user")?.text ?? "";
  const line = first.replace(/\s+/g, " ").trim();
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line;
}

/** History commands missing (older shell) or not running in the app at all. */
function historyUnavailable(err: unknown): boolean {
  return isCommandMissing(err) || ApiError.from(err).kind === "unavailable";
}

export function ChatPage() {
  const t = useT();
  const providers = useAsync(api.providersList);
  const opener = useOpener();
  const [tier, setTier] = useState<Tier>("synthesis");
  const [provider, setProvider] = useState("");
  const [useSources, setUseSources] = useState(readUseSources);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [announcement, announce] = useAnnouncer();
  const early = useRef(new Map<string, Early>());
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // ---- history ----
  const [convId, setConvId] = useState(newConversationId);
  const [convs, setConvs] = useState<StoredConversation[]>([]);
  const [historyOn, setHistoryOn] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  /** What was last saved (or loaded) for the current conversation, to skip identical saves. */
  const lastSaved = useRef("");
  const historyOnRef = useRef(true);
  historyOnRef.current = historyOn;
  const tRef = useRef(t);
  tRef.current = t;

  const active = turns.find(isActive);

  const persist = useCallback(async (id: string, ts: readonly Turn[]) => {
    if (!historyOnRef.current) return;
    const messages = toStored(ts);
    if (messages.length === 0) return;
    const sig = `${id}\n${JSON.stringify(messages)}`;
    if (sig === lastSaved.current) return;
    lastSaved.current = sig;
    const conv: StoredConversation = { id, title: titleOf(ts), updated_at: Date.now(), messages };
    try {
      await chatHistory.save(conv);
      setConvs((cs) => [conv, ...cs.filter((c) => c.id !== id)]);
      setHistoryError(null);
    } catch (err) {
      if (historyUnavailable(err)) setHistoryOn(false);
      else setHistoryError(tRef.current("chat.history.saveFailed", { error: errorMessage(err) }));
    }
  }, []);

  /** "New chat" was asked for (e.g. from the command palette) before history loaded. */
  const freshChat = useRef(false);
  const latest = useRef({ turns, convId });
  latest.current = { turns, convId };

  // Resume the most recent conversation.
  useEffect(() => {
    let alive = true;
    chatHistory
      .load()
      .then((list) => {
        if (!alive) return;
        setConvs(list);
        const last = list[0];
        // Unless the user already started a (new) chat while this loaded.
        if (last && latest.current.turns.length === 0 && !freshChat.current) {
          const restored = fromStored(last.messages);
          lastSaved.current = `${last.id}\n${JSON.stringify(toStored(restored))}`;
          setConvId(last.id);
          setTurns(restored);
        }
      })
      .catch((err: unknown) => {
        if (!alive) return;
        if (historyUnavailable(err)) setHistoryOn(false);
        else setHistoryError(t("chat.history.loadFailed", { error: errorMessage(err) }));
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Save once a turn settles (done, stopped or failed), never per delta.
  useEffect(() => {
    if (!active && turns.length > 0) void persist(convId, turns);
  }, [turns, active, convId, persist]);

  // Leaving the page mid-reply: stop the stream and keep what arrived, marked as stopped.
  useEffect(
    () => () => {
      const { turns: ts, convId: id } = latest.current;
      const running = ts.find(isActive);
      if (!running) return;
      if (running.streamId) void api.chatCancel(running.streamId).catch(() => {});
      void persist(id, ts);
    },
    [persist],
  );

  const finish = (turn: Turn, done: ChatDone): Turn => ({
    ...turn,
    state: done.error ? (/cancel/i.test(done.error) ? "cancelled" : "error") : "done",
    error: done.error ?? undefined,
    tokens: { input: done.input_tokens, output: done.output_tokens },
    check: done.error ? undefined : answerCheckOf(done.check),
  });

  // Stream ids already attached to a turn. Updated synchronously (unlike state), so an event
  // is either applied through `setTurns` (queued after the attach) or buffered in `early`.
  const attached = useRef(new Set<string>());
  // `chat` calls in flight. Unknown stream ids are buffered only while one is pending;
  // otherwise they belong to a stopped stream and are dropped.
  const awaiting = useRef(0);
  // Streams dropped before they were attached (a sourced answer with nothing to cite).
  const dropped = useRef(new Set<string>());

  useEvent(events.onChatDelta, (d) => {
    if (dropped.current.has(d.stream_id)) return;
    if (attached.current.has(d.stream_id)) {
      setTurns((ts) =>
        ts.map((x) => (x.streamId === d.stream_id && isActive(x) ? { ...x, text: x.text + d.text, state: "streaming" } : x)),
      );
    } else if (awaiting.current > 0) {
      const e = early.current.get(d.stream_id) ?? { text: "" };
      e.text += d.text;
      early.current.set(d.stream_id, e);
    }
  });

  useEvent(events.onChatDone, (d) => {
    if (dropped.current.delete(d.stream_id)) return;
    if (attached.current.has(d.stream_id)) {
      attached.current.delete(d.stream_id);
      setTurns((ts) => ts.map((x) => (x.streamId === d.stream_id && x.state !== "cancelled" ? finish(x, d) : x)));
    } else if (awaiting.current > 0) {
      const e = early.current.get(d.stream_id) ?? { text: "" };
      e.done = d;
      early.current.set(d.stream_id, e);
    }
  });

  // An Ask stream moved on to another provider (before any delta of it): new sources.
  useEvent(onAskRestarted, (r) => {
    if (dropped.current.has(r.stream_id)) return;
    if (attached.current.has(r.stream_id)) {
      setTurns((ts) => ts.map((x) => (x.streamId === r.stream_id && isActive(x) ? restartTurn(x, r) : x)));
    } else if (awaiting.current > 0) {
      const e = early.current.get(r.stream_id) ?? { text: "" };
      e.restarted = r;
      early.current.set(r.stream_id, e);
    }
  });

  // A reply that streamed here is announced once it is complete, never per delta. A failed one
  // announces itself through its alert; a stopped one through `stop`.
  const streamed = useRef(new Set<number>());
  useEffect(() => {
    for (const x of turns) {
      if (isActive(x)) streamed.current.add(x.id);
      else if (streamed.current.delete(x.id) && x.state === "done") {
        if (x.check?.not_found) {
          announce(t("chat.notFoundAnnounce"));
          continue;
        }
        const citations = x.citations ?? [];
        const cited = citedNumbers(x.text, new Set(citations.map((c) => c.n)));
        const sources = groupSources(citations, cited).cited.length;
        const flagged = x.check?.flagged.length ?? 0;
        announce(
          flagged > 0
            ? t("announce.answerFlagged", { sources, flagged })
            : t("announce.answerReady", { count: sources }),
        );
      }
    }
  }, [turns, announce, t]);

  // Keep the newest output in view while streaming.
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns]);

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    await submit(input.trim(), historyOf(turns));
  };

  const submit = async (text: string, history: ChatMessage[]) => {
    if (!text || active) return;
    const userTurn: Turn = { id: nextTurnId++, role: "user", text };
    const reply: Turn = { id: nextTurnId++, role: "assistant", text: "", state: "pending" };
    setTurns((ts) => [...ts, userTurn, reply]);
    setInput("");
    announce(t("announce.answering"));
    await answer(text, history, reply);
  };

  // The runtimes, read when the newest reply failed, to tell an on-device failure (Status
  // has its details and Retry) from any other.
  const [runtimes, setRuntimes] = useState<RuntimeInfo[] | null>(null);
  const lastTurn = turns[turns.length - 1];
  const failedId = lastTurn?.role === "assistant" && lastTurn.state === "error" ? lastTurn.id : null;
  useEffect(() => {
    if (failedId === null) return;
    let alive = true;
    api
      .runtimeStatus()
      .then((rs) => alive && setRuntimes(rs))
      .catch(() => alive && setRuntimes(null));
    return () => {
      alive = false;
    };
  }, [failedId]);

  /** Ask the failed newest reply's question again, in its place. */
  const retry = async (replyId: number) => {
    if (active) return;
    const at = turns.findIndex((x) => x.id === replyId);
    const question = turns[at - 1];
    if (at !== turns.length - 1 || turns[at]!.state !== "error" || question?.role !== "user") return;
    const failed = turns[at]!;
    const history = historyOf(turns.slice(0, at - 1));
    const reply: Turn = { id: nextTurnId++, role: "assistant", text: "", state: "pending" };
    setTurns((ts) => ts.map((x) => (x.id === replyId ? reply : x)));
    announce(t("chat.retryAnnounce"));
    inputRef.current?.focus();
    // A local model server that stopped restarting by itself is started again first.
    try {
      const rs = await api.runtimeStatus();
      const down = rs.find(
        (r) => r.role === "chat" && r.state === "failed" && r.gave_up && (!failed.provider || r.provider === failed.provider),
      );
      if (down) await runtimeRetry(down.role);
    } catch {
      /* an older daemon, or the restart failed: the answer below says why */
    }
    await answer(question.text, history, reply);
  };

  const answer = async (text: string, history: ChatMessage[], reply: Turn) => {
    awaiting.current++;
    try {
      const route = { provider: provider || null, tier };
      // With sources, the daemon retrieves for the question (rewritten from the conversation
      // when it is a follow-up) and the reply cites what it was given.
      let asked: AskStarted | null = useSources ? await askInConversation(text, history, route) : null;
      // Nothing in the sources matched: the daemon answers as a plain chat itself (`general`).
      // An older daemon doesn't, so stop that stream and ask as a plain chat instead.
      let general: AskStarted | null = null;
      if (asked?.general) {
        general = asked;
      } else if (asked && asked.citations.length === 0) {
        general = asked;
        dropped.current.add(general.stream_id);
        early.current.delete(general.stream_id);
        void api.chatCancel(general.stream_id).catch(() => {});
      }
      if (general) asked = null;
      const started =
        asked ?? (general?.general ? general : await api.chat({ ...route, messages: [...history, { role: "user", text }] }));
      const buffered = early.current.get(started.stream_id);
      early.current.delete(started.stream_id);
      if (!buffered?.done) attached.current.add(started.stream_id);
      setTurns((ts) =>
        ts.map((x) => {
          if (x.id !== reply.id) return x;
          let next: Turn = {
            ...x,
            streamId: started.stream_id,
            provider: started.provider,
            text: buffered?.text ?? "",
            state: buffered?.text ? "streaming" : "pending",
          };
          if (asked) {
            next.citations = askCitations(asked);
            next.queryRewrite = asked.query_rewrite ?? undefined;
            next.excludedSensitive = asked.excluded_sensitive ?? 0;
            next.dateFilter = asked.date ?? undefined;
          } else if (general) {
            next.generalAnswer = true;
            next.excludedSensitive = general.excluded_sensitive ?? 0;
            next.dateFilter = general.date ?? undefined;
          }
          if (buffered?.restarted && (asked || general)) next = restartTurn(next, buffered.restarted);
          if (buffered?.done) next = finish(next, buffered.done);
          return next;
        }),
      );
    } catch (err) {
      setTurns((ts) => ts.map((x) => (x.id === reply.id ? { ...x, state: "error", error: errorMessage(err) } : x)));
    } finally {
      awaiting.current--;
      if (awaiting.current === 0) early.current.clear();
      inputRef.current?.focus();
    }
  };

  const stop = async () => {
    if (!active?.streamId) return;
    const streamId = active.streamId;
    // Detach first so deltas still in flight don't land after "Stopped".
    attached.current.delete(streamId);
    setTurns((ts) => ts.map((x) => (x.id === active.id && x.state !== "done" ? { ...x, state: "cancelled" } : x)));
    announce(t("chat.stoppedAnnounce"));
    try {
      await api.chatCancel(streamId);
    } catch {
      /* the stream is detached either way */
    }
    inputRef.current?.focus();
  };

  const startNew = () => {
    if (active) return;
    freshChat.current = true;
    setConvId(newConversationId());
    setTurns([]);
    setConfirmClear(false);
    lastSaved.current = "";
    inputRef.current?.focus();
  };
  usePendingNewChat(startNew);

  // A question asked from Home: a new conversation that sends it at once (into the composer
  // instead while a reply is still streaming).
  usePendingChatAsk((q) => {
    if (active) {
      setInput(q);
      return;
    }
    startNew();
    void submit(q.trim(), []);
  });

  // A conversation picked in the sidebar's recent chats (it may arrive before history loaded).
  const pendingOpen = useRef<string | null>(null);
  usePendingChatOpen((id) => {
    const c = convs.find((x) => x.id === id);
    if (c) open(c);
    else pendingOpen.current = id;
  });
  useEffect(() => {
    const id = pendingOpen.current;
    const c = id ? convs.find((x) => x.id === id) : undefined;
    if (!c) return;
    pendingOpen.current = null;
    open(c);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convs]);

  // Quick ask's "Open in Chat": a new conversation with its question and finished answer
  // (saved like any other), or with the question in the composer when there was no answer yet.
  // While a reply streams it waits for it to end; a draft in the composer is never replaced.
  const queuedHandover = useRef<QuickAskHandover | null>(null);
  const applyHandover = (h: QuickAskHandover) => {
    const question = h.question.trim();
    if (!question) return;
    freshChat.current = true;
    setConvId(newConversationId());
    setConfirmClear(false);
    lastSaved.current = "";
    const a = h.answer;
    if (a && a.text.trim()) {
      const citations = handoverCitations(a.citations);
      setTurns([
        { id: nextTurnId++, role: "user", text: question },
        {
          id: nextTurnId++,
          role: "assistant",
          text: a.text,
          state: "done",
          provider: a.provider ?? undefined,
          citations: citations.length ? citations : undefined,
          generalAnswer: a.general === true || undefined,
          dateFilter: a.date ?? undefined,
        },
      ]);
    } else {
      setTurns([]);
      setInput((draft) => (draft.trim() ? draft : question));
    }
    inputRef.current?.focus();
  };
  usePendingChatHandover((h) => {
    if (handoverExpired(h)) return;
    if (active) queuedHandover.current = h;
    else applyHandover(h);
  });
  useEffect(() => {
    const h = queuedHandover.current;
    if (active || !h) return;
    queuedHandover.current = null;
    applyHandover(h);
    // Once the reply that held it back has ended.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const open = (c: StoredConversation) => {
    if (active || c.id === convId) return;
    const restored = fromStored(c.messages);
    lastSaved.current = `${c.id}\n${JSON.stringify(toStored(restored))}`;
    setConvId(c.id);
    setTurns(restored);
    inputRef.current?.focus();
  };

  const remove = async (c: StoredConversation) => {
    try {
      await chatHistory.remove(c.id);
      setConvs((cs) => cs.filter((x) => x.id !== c.id));
      if (c.id === convId) startNew();
    } catch (err) {
      if (historyUnavailable(err)) setHistoryOn(false);
      else setHistoryError(errorMessage(err));
    }
  };

  const clearAll = async () => {
    setConfirmClear(false);
    try {
      await chatHistory.clear();
      setConvs([]);
      setHistoryError(null);
      startNew();
      announce(t("chat.history.cleared"));
    } catch (err) {
      if (historyUnavailable(err)) setHistoryOn(false);
      else setHistoryError(errorMessage(err));
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  // Escape stops a reply from anywhere on the page.
  const onPageKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && active) {
      e.preventDefault();
      void stop();
    }
  };

  const list: ProviderInfo[] = providers.data ?? [];
  const noProviders = !providers.loading && !providers.error && providers.data !== undefined && list.length === 0;

  return (
    <div className="page page-chat" onKeyDown={onPageKeyDown}>
      <PageHeader
        title={t("chat.title")}
        actions={
          <>
            <label className="field-inline">
              <span>{t("chat.tier")}</span>
              <select value={tier} onChange={(e) => setTier(e.target.value as Tier)}>
                {CHAT_TIERS.map((tr) => (
                  <option key={tr} value={tr}>
                    {tierLabel(tr)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field-inline">
              <span>{t("chat.provider")}</span>
              <select value={provider} onChange={(e) => setProvider(e.target.value)} aria-busy={providers.loading || undefined}>
                <option value="">{t("chat.providerAuto")}</option>
                {list.map((p) => (
                  <option key={p.id} value={p.id} disabled={!!p.error}>
                    {t(p.error ? "chat.providerOptionUnavailable" : "chat.providerOption", {
                      id: p.id,
                      model: p.model,
                      locality: localityLabel(p.locality),
                    })}
                  </option>
                ))}
              </select>
            </label>
            <label className="field-inline" title={t("chat.useSourcesHint")}>
              <input
                type="checkbox"
                checked={useSources}
                onChange={(e) => {
                  setUseSources(e.target.checked);
                  writeUseSources(e.target.checked);
                }}
              />
              <span>{t("chat.useSources")}</span>
            </label>
            <button type="button" className="btn btn-ghost" onClick={startNew} disabled={!!active || turns.length === 0}>
              {t("chat.newChat")}
            </button>
          </>
        }
      />
      {providers.error ? <ErrorNote error={providers.error} onRetry={providers.reload} /> : null}
      {noProviders && (
        <p className="note note-warn">
          {t("chat.noProviders")} <GoToPage page="models" className="btn btn-ghost btn-small" />
        </p>
      )}

      <div className="chat-main">
        {historyOn && (
          <nav className="chat-history" aria-labelledby="chat-history-title">
            <h2 className="chat-history-title" id="chat-history-title">
              {t("chat.history.title")}
            </h2>
            {convs.length === 0 ? (
              <p className="muted small">{t("chat.history.empty")}</p>
            ) : (
              <ul className="chat-history-list">
                {convs.map((c) => {
                  const title = c.title || t("chat.history.untitled");
                  return (
                    <li key={c.id} className="chat-history-item">
                      <button
                        type="button"
                        className="chat-history-open"
                        aria-current={c.id === convId ? "true" : undefined}
                        disabled={!!active && c.id !== convId}
                        onClick={() => open(c)}
                        title={title}
                      >
                        <span dir="auto">{title}</span>
                      </button>
                      <button
                        type="button"
                        className="chat-history-delete"
                        aria-label={t("chat.history.delete", { title })}
                        disabled={!!active && c.id === convId}
                        onClick={() => void remove(c)}
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="chat-history-foot">
              {confirmClear ? (
                <div className="chat-history-confirm" role="group" aria-label={t("chat.history.clearConfirm")}>
                  <span className="small">{t("chat.history.clearConfirm")}</span>
                  <button type="button" className="btn btn-small btn-danger" onClick={() => void clearAll()}>
                    {t("chat.history.clearYes")}
                  </button>
                  <button type="button" className="btn btn-small btn-ghost" onClick={() => setConfirmClear(false)} autoFocus>
                    {t("chat.history.cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  onClick={() => setConfirmClear(true)}
                  disabled={!!active || convs.length === 0}
                >
                  {t("chat.history.clear")}
                </button>
              )}
              <p className="muted small">{t("chat.history.note")}</p>
              {historyError && (
                <p className="note note-error small" role="alert">
                  {historyError}
                </p>
              )}
            </div>
          </nav>
        )}

        <div className="chat-pane">
          <h2 id="chat-log-title" className="visually-hidden">
            {t("chat.conversation")}
          </h2>
          {/* The log region wraps the list: role="log" on the <ol> itself would hide its list semantics.
              It is not live (a reply would be read token by token): the status below announces a
              reply's start and end instead. */}
          <div className="chat-log" ref={logRef} role="log" aria-labelledby="chat-log-title" aria-live="off" aria-busy={!!active}>
            <ol className="chat-list">
              {turns.length === 0 && (
                <li className="chat-empty muted">
                  {providers.loading ? (
                    t("chat.loadingProviders")
                  ) : (
                    <Trans
                      k={provider ? "chat.emptyPinned" : "chat.empty"}
                      args={{ tier: tierLabel(tier), provider }}
                      tags={{ strong: (c) => <strong>{c}</strong> }}
                    />
                  )}
                </li>
              )}
              {turns.map((turn) => (
                <MessageItem
                  key={turn.id}
                  turn={turn}
                  onOpenLink={(url, label) => void opener.open(url, label)}
                  onRetry={turn.id === failedId && !active ? () => void retry(turn.id) : undefined}
                  onDevice={turn.id === failedId && failedOnDevice(turn, runtimes)}
                />
              ))}
            </ol>
          </div>

          {opener.status && (
            <p className={`chat-status small ${opener.status.error ? "note note-error" : "muted"}`} role="status">
              {opener.status.text}
            </p>
          )}
          <Announce message={announcement} />

          <form className="composer" onSubmit={send}>
            <label htmlFor="chat-input" className="visually-hidden">
              {t("chat.message")}
            </label>
            <textarea
              id="chat-input"
              ref={inputRef}
              rows={1}
              dir="auto"
              value={input}
              placeholder={t("chat.placeholder")}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              autoFocus
            />
            {active ? (
              <button type="button" className="composer-send is-stop" onClick={stop} disabled={!active.streamId} aria-label={t("chat.stop")} title={t("chat.stop")}>
                <span className="composer-stop-glyph" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="submit"
                className={input.trim() ? "composer-send is-ready" : "composer-send"}
                disabled={!input.trim()}
                aria-label={t("chat.send")}
                title={t("chat.send")}
              >
                <Icon name="up" size={18} />
              </button>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}

/** Element id of the source `n` belongs to, in the list under reply `turnId`. */
const citeId = (turnId: number, n: number) => `msg-${turnId}-cite-${n}`;

function MessageItem({
  turn,
  onOpenLink,
  onRetry,
  onDevice = false,
}: {
  turn: Turn;
  onOpenLink: (url: string, label: string) => void;
  /** The newest reply failed: ask its question again in place. */
  onRetry?: () => void;
  /** It failed on an on-device model server: link to its details on Status. */
  onDevice?: boolean;
}) {
  const t = useT();
  const opener = onOpenLink;
  const sourcesRef = useRef<HTMLDivElement>(null);
  const [showMore, setShowMore] = useState(false);
  const [showFlagged, setShowFlagged] = useState(false);
  /** A source to focus once the list that holds it has been expanded. */
  const [pendingFocus, setPendingFocus] = useState<number | null>(null);

  // Cited sources first; passages the model saw but the reply doesn't cite go behind a toggle.
  // An item retrieved as several passages shows once, under its first marker's id.
  const sources = useMemo(() => {
    const citations = turn.citations ?? [];
    const cited = citedNumbers(turn.text, new Set(citations.map((c) => c.n)));
    const groups = groupSources(citations, cited);
    const entryOf = new Map<number, { anchor: number; cited: boolean }>();
    for (const e of [...groups.cited, ...groups.uncited]) {
      for (const c of e.citations) entryOf.set(c.n, { anchor: e.citations[0]!.n, cited: e.cited });
    }
    return { ...groups, entryOf };
  }, [turn.citations, turn.text]);

  const focusSource = useCallback(
    (n: number) =>
      sourcesRef.current?.querySelector<HTMLElement>(`[data-cite-ns~="${n}"]`)?.focus(),
    [turn.id],
  );
  useEffect(() => {
    if (pendingFocus === null) return;
    focusSource(pendingFocus);
    setPendingFocus(null);
  }, [pendingFocus, focusSource]);

  // A source with a URL the shell can open opens; any other moves focus to it in the list below.
  const cite = useMemo<CitationLinks | undefined>(() => {
    const citations = turn.citations ?? [];
    if (citations.length === 0) return undefined;
    const byN = new Map(citations.map((c) => [c.n, c]));
    const titleOf = (n: number) => byN.get(n)?.title || byN.get(n)?.item.key || "";
    return {
      valid: new Set(byN.keys()),
      label: (n) => t("chat.citationLabel", { n, title: titleOf(n) }),
      onCite: (n) => {
        const c = byN.get(n);
        if (c && isOpenableUrl(c.url)) {
          opener(c.url, titleOf(n));
          return;
        }
        const entry = sources.entryOf.get(n);
        if (!entry) return;
        if (entry.cited || showMore) focusSource(entry.anchor);
        else {
          setShowMore(true);
          setPendingFocus(entry.anchor);
        }
      },
    };
  }, [turn.citations, opener, t, sources, showMore, focusSource]);
  const withheld = turn.provider ? withheldNotice(turn.excludedSensitive, turn.provider) : null;
  const moreId = `msg-${turn.id}-more-sources`;
  const flaggedId = `msg-${turn.id}-flagged`;
  const check = turn.state === "done" ? turn.check : undefined;
  const flagged = check && !check.not_found ? check.flagged : [];

  const sourceItem = (e: SourceEntry<Citation>) => {
    const first = e.citations[0]!;
    const title = first.title || first.item.key;
    const url = e.citations.find((c) => isOpenableUrl(c.url))?.url;
    return (
      <li key={e.key} id={citeId(turn.id, first.n)} data-cite-ns={e.ns.join(" ")} tabIndex={-1} className="citation">
        <span className="cite-n">{e.ns.map((n) => `[${n}]`).join(" ")}</span>
        <span className="citation-body">
          <span className="citation-title" dir="auto">
            {title}
          </span>
          {e.citations.some((c) => c.partial) && <PartialBadge />}
        </span>
        {url && isOpenableUrl(url) && (
          <button
            type="button"
            className="btn btn-small"
            onClick={() => opener(url, title)}
            aria-label={t("search.openTitle", { title })}
          >
            {t("search.open")}
          </button>
        )}
      </li>
    );
  };

  const streaming = isActive(turn);
  // The sources arrive with the reply, long before its first words on a slow model: while
  // the model reads them, say so and list them all (nothing is cited yet).
  const reading = turn.role === "assistant" && turn.state === "pending" && !turn.text && !!turn.citations?.length;
  return (
    <li className={`msg msg-${turn.role}`}>
      <div className="msg-meta">
        <span className="msg-who">{turn.role === "user" ? t("chat.you") : (turn.provider ?? t("app.name"))}</span>
        {turn.state === "cancelled" && <Badge tone="warn">{t("chat.stopped")}</Badge>}
        {turn.state === "done" && turn.tokens?.output != null && (
          <span className="muted small">{t("chat.tokens", { n: turn.tokens.output })}</span>
        )}
        {turn.role === "assistant" && !streaming && turn.text && (
          <span className="msg-actions">
            <CopyButton text={turn.text} what={t("chat.replyWhat")} className="btn btn-small btn-ghost" />
          </span>
        )}
      </div>
      {turn.role === "user" ? (
        <div className="msg-body" dir={textDir(turn.text)}>
          {turn.text}
        </div>
      ) : (
        <div className="msg-body msg-md" dir={textDir(turn.text)}>
          {turn.text && <Markdown text={turn.text} onOpenLink={onOpenLink} citations={cite} streaming={streaming} />}
          {reading ? (
            <LiveStatus label={t("chat.reading", { count: turn.citations!.length })} />
          ) : (
            turn.state === "pending" && !turn.text && <LiveStatus label={t("quickAsk.thinking")} />
          )}
        </div>
      )}
      {turn.queryRewrite && <p className="muted small chat-rewrite">{t("chat.searchedFor", { query: turn.queryRewrite })}</p>}
      <AskDateNote date={turn.dateFilter} className="chat-dates" />
      {turn.generalAnswer && <p className="muted small chat-general">{t("chat.generalAnswer")}</p>}
      {check?.not_found && <p className="muted small chat-not-found">{t("chat.notFound")}</p>}
      {flagged.length > 0 && (
        <div className="chat-check">
          <button
            type="button"
            className="btn btn-ghost btn-small chat-check-toggle"
            aria-expanded={showFlagged}
            aria-controls={flaggedId}
            onClick={() => setShowFlagged((v) => !v)}
          >
            {t("chat.check.flagged", { count: flagged.length })}
          </button>
          {showFlagged && (
            <ul className="chat-check-list small" id={flaggedId}>
              {flagged.map((f, i) => (
                <li key={i} className="chat-check-claim">
                  <Trans
                    k={f.reason === "uncited" ? "chat.check.uncited" : "chat.check.unsupported"}
                    args={{ text: f.text }}
                    tags={{
                      reason: (c) => <span className="chat-check-reason muted">{c}</span>,
                      claim: (c) => <span dir="auto">{c}</span>,
                    }}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {withheld && <p className="note small">{withheld}</p>}
      {turn.role === "assistant" && !!turn.citations?.length && (
        <div className="chat-sources" ref={sourcesRef}>
          <h3 className="chat-sources-title small muted">{t("chat.sources")}</h3>
          {sources.cited.length > 0 && <ol className="citations chat-citations">{sources.cited.map(sourceItem)}</ol>}
          {reading ? (
            <ol className="citations chat-citations chat-citations-reading">{sources.uncited.map(sourceItem)}</ol>
          ) : sources.uncited.length > 0 && (
            <>
              <button
                type="button"
                className="btn btn-ghost btn-small chat-sources-more"
                aria-expanded={showMore}
                aria-controls={moreId}
                onClick={() => setShowMore((v) => !v)}
              >
                {t("chat.sourcesMore", { n: sources.uncited.length })}
              </button>
              {showMore && (
                <ol className="citations chat-citations chat-citations-more" id={moreId}>
                  {sources.uncited.map(sourceItem)}
                </ol>
              )}
            </>
          )}
        </div>
      )}
      {turn.state === "error" && (
        <div className="note note-error chat-error">
          <p role="alert" dir="auto">
            {turn.error || t("chat.failed")}
          </p>
          {(onRetry || onDevice) && (
            <div className="chat-error-actions">
              {onRetry && (
                <button type="button" className="btn btn-small" onClick={onRetry}>
                  {t("chat.retry")}
                </button>
              )}
              {onDevice && (
                <button type="button" className="btn btn-small btn-ghost" onClick={() => requestPage("status")}>
                  {t("chat.statusDetails")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}
