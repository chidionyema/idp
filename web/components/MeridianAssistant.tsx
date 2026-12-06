"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

interface AssistantLink {
  label: string;
  href: string;
  external: boolean;
}

interface Turn {
  id: string;
  role: "user" | "assistant";
  text: string;
  links?: AssistantLink[];
  followups?: string[];
  mode?: string;
}

const STARTERS = [
  "What is live on the estate right now?",
  "How does Meridian Consultancy work?",
  "Tell me about Meridian IDE and One Brain",
  "Tell me about Genesis and Mumchimp",
];

export function MeridianAssistant({ initialHeartbeatHref }: { initialHeartbeatHref: string | null }) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([
    {
      id: "welcome",
      role: "assistant",
      text: "Ask me about Meridian's live estate heartbeat, research laboratory, consultancy practice, or ventures.",
      links: initialHeartbeatHref
        ? [{ label: "Live Estate Heartbeat", href: initialHeartbeatHref, external: true }]
        : [],
      followups: STARTERS,
      mode: "ready",
    },
  ]);
  const inputRef = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => {
    if (open && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [turns, open]);

  async function send(question: string) {
    const clean = question.trim();
    if (!clean || busy) return;
    setOpen(true);
    setBusy(true);
    setInput("");
    const userTurn: Turn = { id: "u-" + Date.now(), role: "user", text: clean };
    setTurns((prev) => [...prev, userTurn]);

    try {
      const res = await fetch("/api/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: clean }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data.reply !== "string") {
        throw new Error(data?.error || "Assistant temporarily unavailable.");
      }
      setTurns((prev) => [
        ...prev,
        {
          id: "a-" + Date.now(),
          role: "assistant",
          text: data.reply,
          links: Array.isArray(data.links) ? data.links : [],
          followups: Array.isArray(data.followups) ? data.followups : [],
          mode: typeof data.mode === "string" ? data.mode : undefined,
        },
      ]);
    } catch (err) {
      setTurns((prev) => [
        ...prev,
        {
          id: "e-" + Date.now(),
          role: "assistant",
          text: err instanceof Error ? err.message : "Could not reach the Meridian assistant. Try again shortly.",
          links: [{ label: "Contact Meridian", href: "/contact", external: false }],
        },
      ]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mi-agent-dock">
      {open && (
        <section
          id="mi-agent-panel"
          className="mi-agent-panel"
          role="dialog"
          aria-label="Meridian conversational assistant"
        >
          <div className="mi-agent-head">
            <div className="mi-agent-brand">
              <i className="mi-heartbeat-dot mi-heartbeat-dot-operational" aria-hidden="true" />
              <div>
                <strong>Meridian Guide</strong>
                <span>Public knowledge · Live estate telemetry</span>
              </div>
            </div>
            <button
              type="button"
              className="mi-agent-close"
              aria-label="Close assistant"
              onClick={() => setOpen(false)}
            >
              Close ×
            </button>
          </div>

          <div className="mi-agent-log" ref={logRef} aria-live="polite">
            {turns.map((turn) => (
              <div key={turn.id} className={`mi-agent-msg mi-agent-msg-${turn.role}`}>
                <p>{turn.text}</p>
                {turn.links && turn.links.length > 0 && (
                  <div className="mi-agent-links">
                    {turn.links.map((item) =>
                      item.external ? (
                        <a
                          key={item.href + item.label}
                          href={item.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mi-agent-link"
                        >
                          {item.label} <span aria-hidden="true">↗</span>
                        </a>
                      ) : (
                        <Link
                          key={item.href + item.label}
                          href={item.href}
                          className="mi-agent-link"
                          onClick={() => setOpen(false)}
                        >
                          {item.label} <span aria-hidden="true">→</span>
                        </Link>
                      ),
                    )}
                  </div>
                )}
                {turn.followups && turn.followups.length > 0 && turn.id === turns[turns.length - 1]?.id && (
                  <div className="mi-agent-chips">
                    {turn.followups.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        className="mi-agent-chip"
                        disabled={busy}
                        onClick={() => void send(prompt)}
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {busy && (
              <div className="mi-agent-msg mi-agent-msg-assistant">
                <p>Checking Meridian knowledge and live estate pulse…</p>
              </div>
            )}
          </div>

          <form
            className="mi-agent-form"
            onSubmit={(ev) => {
              ev.preventDefault();
              void send(input);
            }}
          >
            <label htmlFor="mi-agent-input" className="mi-visually-hidden">
              Ask Meridian a question
            </label>
            <input
              id="mi-agent-input"
              ref={inputRef}
              type="text"
              value={input}
              onChange={(ev) => setInput(ev.target.value)}
              placeholder="Ask about Meridian, research, or live status…"
              maxLength={500}
              autoComplete="off"
            />
            <button type="submit" disabled={busy || !input.trim()}>
              Send <span aria-hidden="true">→</span>
            </button>
          </form>
        </section>
      )}

      <button
        type="button"
        className="mi-agent-fab"
        aria-expanded={open}
        aria-controls="mi-agent-panel"
        onClick={() => setOpen((v) => !v)}
      >
        <i className="mi-live-dot" aria-hidden="true" />
        <span>{open ? "Hide Meridian Guide" : "Ask Meridian"}</span>
      </button>
    </div>
  );
}
