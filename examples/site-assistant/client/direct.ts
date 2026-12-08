/**
 * Direct mode: the widget talks to Labs itself, with an agent key, and needs no server of the site's own.
 *
 * An agent key is a publishable key tied to one agent and to the site's addresses (Labs > API keys). It can read
 * that agent, chat with it, speak in its voice and open the microphone, and nothing else; Labs limits each visitor
 * (6 questions and 12 clips a minute) and the key as a whole (its daily credit cap). So it is safe in the page.
 *
 *   <script>window.siteAssistant = { title: "Ask Saltmarsh", routes: [...], prompts: [...] };</script>
 *   <script type="module" src="https://…/site-assistant/widget.js"
 *           data-labs-key="rzlb_live_pk_…" data-labs-agent="…"></script>
 *
 * `window.siteAssistant` holds the owner's answers, as `/api/site` would (CONTRACT.md); anything left out takes the
 * defaults below, and the name and welcome come from the agent. This file does in the browser what the example
 * server does: whole sentences out of the agent's stream, `Read more:` lines as links to the owner's routes,
 * markdown taken out, the owner's pronunciations applied before speech, and Labs refusals as the widget's codes.
 */
import { mark } from "./debug.js";
import type { ChatEvent, Link, Route, Site, Turn } from "./api.js";

export interface Direct { key: string; agent: string; base: string }

/** The agent key and agent from the page's script tag, or null for the usual mode (a server of the site's own). */
export function direct(): Direct | null {
  const tag = document.querySelector<HTMLScriptElement>("script[data-labs-key]");
  const key = tag?.dataset.labsKey?.trim(), agent = tag?.dataset.labsAgent?.trim();
  if (!tag || !key || !agent) return null;
  return { key, agent, base: (tag.dataset.labsApi || "https://api.rezolvelabs.com/api/v1").replace(/\/$/, "") };
}

const MESSAGES: Record<string, string> = {
  bad_request: "Sorry, I couldn't read that. Please try again.",
  not_allowed: "The assistant isn't available on this page.",
  not_found: "That conversation has ended. Ask again to start a new one.",
  too_long: "That's a bit long for me. Please ask in fewer words.",
  slow_down: "One moment, please. Try again in a few seconds.",
  budget_reached: "The assistant has reached its limit for now.",
  unavailable: "The assistant can't answer right now. Please try again later, or use the contact page.",
};
const FALLBACK = "Sorry, I couldn't put a reply together"; // how the platform's fallback sentence starts
const QUESTION_CHARS = 500, SPEECH_CHARS = 300, LISTEN_SECONDS = 60;

interface Pronunciation { word: string; sayAs: string }
type Owner = Partial<Site> & { pronunciations?: Pronunciation[]; atLimitMessage?: string };

export class Refusal extends Error {
  constructor(readonly code: string, readonly retryAfter?: number) { super(code); }
}

let routes: Route[] = [];
let pronunciations: Pronunciation[] = [];
let voice = "";

export class Labs {
  private spare: Promise<string | null> | null = null; // a chat opened ahead of the first question (warm start)

  constructor(private readonly d: Direct) {}

  /** Warm start: opens a chat (free) while the visitor is still typing, so the first question doesn't wait for it. */
  warm(): void {
    this.spare ??= this.call("POST", "/developer-platform/chats", { agentId: this.d.agent })
      .then(async (res) => (await res.json()).data.chatId as string)
      .catch(() => null); // the first question opens one instead
  }

  private async call(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${this.d.base}${path}`, {
          method, signal,
          headers: { "X-API-KEY": this.d.key, ...(body !== undefined && { "Content-Type": "application/json" }) },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        throw new Refusal("unavailable");
      }
      mark(`${method} ${path.split("?")[0]} -> ${res.status}`);
      if (res.ok) return res;
      if (res.status >= 500 && attempt === 0) { // brief, and never charged: try once more
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      const raw = await res.text().catch(() => "");
      let code = "";
      try { code = JSON.parse(raw).code ?? ""; } catch { /* not JSON */ }
      if (raw.includes("CHAT_CONTEXT_FULL")) code = "CHAT_CONTEXT_FULL"; // too long to continue: a new chat helps
      throw new Refusal(codeFor(res.status, code), Number(res.headers.get("Retry-After")) || undefined);
    }
  }

  async site(): Promise<Site> {
    const owner: Owner = (window as unknown as { siteAssistant?: Owner }).siteAssistant ?? {};
    const agent = (await (await this.call("GET", `/developer-platform/agents/${encodeURIComponent(this.d.agent)}`)).json()).data ?? {};
    voice = agent.voiceId ?? "";
    routes = owner.routes ?? [];
    pronunciations = owner.pronunciations ?? [];
    const name = owner.name ?? agent.name ?? "Assistant";
    return {
      name, title: owner.title ?? name, storeName: owner.storeName ?? name,
      welcomeMessage: owner.welcomeMessage ?? agent.welcomeMessage ?? "",
      welcome: { playOnFirstTap: true, autoListen: false, back: "", ...owner.welcome },
      acknowledgements: owner.acknowledgements ?? ["One moment.", "Let me check."],
      prompts: owner.prompts ?? [], routes,
      contact: owner.contact ?? { path: "/contact", email: "" },
      mode: owner.mode ?? "turn", bargeIn: owner.bargeIn ?? false,
      placement: owner.placement ?? ["dock"],
      theme: { inherit: true, colorScheme: "auto", animation: true, ...owner.theme },
      followUp: { offerNavigation: true, ...owner.followUp }, navigation: { enabled: true, ...owner.navigation },
      retention: { keepTranscripts: true, askMicConsent: true, askStorageConsent: true, ...owner.retention },
      limits: { questionChars: QUESTION_CHARS, speechChars: SPEECH_CHARS, listenSeconds: LISTEN_SECONDS },
      messages: { ...MESSAGES, ...(owner.atLimitMessage && { budget_reached: owner.atLimitMessage }), ...owner.messages },
      photos: false,
    };
  }

  /** The answer as the widget's events, `chat` first and `done` last, as the server's stream gives them. */
  async *chat(text: string, chatId: string | null, signal?: AbortSignal): AsyncGenerator<ChatEvent> {
    if (text.length > QUESTION_CHARS) throw new Refusal("too_long");
    let res: Response | null = null;
    if (!chatId && this.spare) {
      chatId = await this.spare;
      this.spare = null;
    }
    for (let tries = 0; !res; tries++) {
      if (!chatId) {
        const opened = await this.call("POST", "/developer-platform/chats", { agentId: this.d.agent }, signal);
        chatId = (await opened.json()).data.chatId as string;
      }
      try {
        res = await this.call("POST", `/developer-platform/chats/${encodeURIComponent(chatId)}/messages`, { text }, signal);
      } catch (err) {
        if (!(err instanceof Refusal && err.code === "not_found") || tries) throw err;
        chatId = null; // gone, or too long to continue: only a new chat helps
      }
    }
    yield { event: "chat", data: { chatId: chatId! } };
    let pending = "", index = 0, failed = false;
    const release = (sentence: string): ChatEvent | null => {
      const item = tidy(sentence);
      if (failed || !item) return null;
      if ("link" in item) return { event: "link", data: item.link };
      if (index === 0 && item.text.startsWith(FALLBACK)) { // the platform's fallback is a failure
        failed = true;
        return { event: "error", data: { code: "unavailable", message: MESSAGES.unavailable } };
      }
      return { event: "sentence", data: { index: index++, text: item.text } };
    };
    try {
      for await (const [event, data] of events(res)) {
        if (event === "tool.started") yield { event: "tool", data: { name: String(data.name ?? "") } };
        else if (event === "message.delta") {
          const [ready, rest] = sentences(pending + String(data.text ?? ""));
          pending = rest;
          for (const s of ready) { const e = release(s); if (e) yield e; }
        } else if (event === "error" && !failed) {
          failed = true;
          yield { event: "error", data: { code: "unavailable", message: MESSAGES.unavailable } };
        }
      }
      for (const s of sentences(pending, true)[0]) { const e = release(s); if (e) yield e; }
    } catch (err) {
      if ((err as Error).name === "AbortError") { yield { event: "done", data: { cancelled: true } }; return; }
      if (!failed) yield { event: "error", data: { code: "unavailable", message: MESSAGES.unavailable } };
    }
    yield { event: "done", data: { cancelled: false } };
  }

  async transcript(chatId: string): Promise<Turn[]> {
    const res = await this.call("GET", `/developer-platform/chats/${encodeURIComponent(chatId)}/messages`);
    const out: Turn[] = [];
    for (const t of (await res.json()).data?.turns ?? []) {
      if (t.role === "user" && t.text && !t.text.startsWith("(On screen now")) out.push({ role: "user", text: t.text, link: null });
      else if (t.role === "bot" && t.text) {
        const items = sentences(t.text, true)[0].map(tidy).filter((i) => i !== null);
        out.push({
          role: "assistant",
          text: items.map((i) => ("text" in i ? i.text : "")).filter(Boolean).join(" "),
          link: items.map((i) => ("link" in i ? i.link : null)).find(Boolean) ?? null,
        });
      }
    }
    return out;
  }

  /** One clip, as audio. The agent key speaks only in its agent's voice, read in site(). */
  speech(text: string, signal?: AbortSignal): Promise<Response> {
    if (text.length > SPEECH_CHARS) return Promise.reject(new Refusal("too_long"));
    return this.call("POST", `/voice-audio/voices/${encodeURIComponent(voice)}/speech`, speechBody(respell(plain(text))), signal);
  }

  /** The live transcription socket's address, with a session token: a browser can't put the key on a WebSocket. */
  async listenUrl(): Promise<string> {
    const { token } = await (await this.call("POST", "/api-keys/session-token")).json();
    const url = new URL(`${this.d.base}/transcription/voices/transcriptions/live`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("session_token", token);
    return url.href;
  }
}

/** The widget's code for a Labs refusal: a status and its `code`. */
function codeFor(status: number, code: string): string {
  if (status === 402) return "budget_reached"; // out of credits, or the key's daily cap
  if (status === 404) return "not_found";
  if (status === 409 || status === 429) return "slow_down";
  if (status === 413 || code === "text_too_long") return "too_long";
  if (code === "CHAT_CONTEXT_FULL") return "not_found";
  if (status === 403 && (code === "origin_not_allowed" || code === "origin_required")) return "not_allowed";
  return status >= 400 && status < 500 && status !== 401 && status !== 403 ? "bad_request" : "unavailable";
}

async function* events(res: Response): AsyncGenerator<[string, Record<string, unknown>]> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "", event = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value; // a chunk can end mid-line, so only whole lines are parsed
    for (let i; (i = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(i + 1)) {
      const line = buffer.slice(0, i).replace(/\r$/, "");
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) {
        try { yield [event, JSON.parse(line.slice(5))]; } catch { /* a line that isn't JSON: skipped */ }
      }
    }
  }
}

// The same rules as the example server (server-python/labs.py), so both modes give the same sentences.
const MARKER = /(^|\n)[ \t]*(?:[-*+•]|\d+[.)]|#{1,6})[ \t]+/g; // list and heading markers at a line start
const DONE = /^[\s\S]*(?:[.!?…]\s|\n)/; // everything up to the last sentence end or line break
const LINK = /\[([^\]]*)\]\([^)]*\)/g; // [label](address)
const READ_MORE = /^Read more:\s*(\/\S*?)[.!?]?$/; // the agent's last line names the page it used
const MARKS = /\*\*|__|`/g;

/** Splits off the whole sentences in `pending`: [sentences, what is left over]. */
export function sentences(pending: string, final = false): [string[], string] {
  pending = pending.replace(MARKER, "$1");
  const cut = final ? pending.length : (DONE.exec(pending)?.[0].length ?? 0);
  const ready = pending.slice(0, cut).replace(MARKS, "");
  return [ready.split(/(?<=[.!?…])\s+|\n+/).map((s) => s.trim()).filter(Boolean), pending.slice(cut)];
}

/** Text without markdown: list and heading markers, bold, code marks and link syntax removed. */
export const plain = (text: string): string => text.replace(MARKER, "$1").replace(LINK, "$1").replace(MARKS, "").trim();

/** One sentence as the widget gets it: a link to one of the owner's routes, a sentence, or null. */
export function tidy(sentence: string): { link: Link } | { text: string } | null {
  const m = READ_MORE.exec(sentence);
  if (m) {
    const link = routeFor(m[1]);
    return link ? { link } : null;
  }
  const text = plain(sentence);
  if (!text) return null;
  return { text: /[.!?…:;,]$/.test(text) ? text : text + "." }; // a list item has no full stop of its own
}

/** The owner's route a `Read more:` path names, or null: only pages the owner listed are offered. */
function routeFor(path: string): Link | null {
  const [rawBase, anchor = ""] = path.split("#", 2);
  const base = rawBase.replace(/\/+$/, "") || "/";
  for (const r of routes) {
    if (r.path.includes("#") && r.path === `${base}#${anchor}`) return { path: r.path, label: r.label };
    if (r.path === base && (!anchor || r.anchorsAllowed)) return { path: anchor ? path : base, label: r.label };
  }
  mark(`dropped a link to ${path}: not one of the owner's routes`);
  return null;
}

/** The text to speak: each of the owner's words replaced by how it is said, as a whole word in any case. */
function respell(text: string): string {
  for (const p of [...pronunciations].sort((a, b) => b.word.length - a.word.length)) {
    const word = p.word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${word}(?![\\p{L}\\p{N}_])`, "giu"), () => p.sayAs);
  }
  return text;
}

const SPACES = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g;
const speechBody = (text: string) => ({ text: text.normalize("NFC").replace(SPACES, " ").trim(), outputFormat: "mp3_44100_64" });
