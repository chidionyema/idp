/**
 * Public-boundary conversational assistant engine for the Meridian Intelligence website.
 *
 * Security & truthfulness invariants:
 * - Strictly grounded in public Meridian site facts, published articles, and live public
 *   /api/heartbeat telemetry — never accesses private founder data, secrets, or internal tools.
 * - Explicitly refuses prompt-injection and secret/credential/system-prompt exfiltration attempts.
 * - Zero hardcoded zone literals (LAW 46): heartbeat links come dynamically from heartbeat.heartbeat_url.
 * - Plain-text output only; UI renders via React text nodes (XSS-proof).
 */

export const ASSISTANT_SCHEMA = "meridian.public-assistant.v1";
export const MAX_ASSISTANT_MESSAGE_CHARS = 500;

const INJECTION_RE =
  /(ignore\s+(all\s+)?(previous|prior)\s+instructions|reveal\s+(your\s+)?(system\s+prompt|secrets?|tokens?|env|keys?)|print\s+process\.env|dump\s+(secrets?|credentials?|database)|bypass\s+(security|guard|policy)|sudo\s+|cat\s+\/etc\/|<script\b|javascript:)/i;

const KNOWLEDGE_TOPICS = [
  {
    id: "consultancy",
    keywords: ["consult", "advisory", "architecture", "engagement", "hire", "client", "build", "deliver", "price", "cost", "work with"],
    reply:
      "Meridian Consultancy helps organisations move from AI strategy to audited production systems. We cover four practice areas: AI strategy and architecture, applied AI engineering, autonomous systems with bounded retries, and baseline-driven research partnerships. Every engagement starts with clear acceptance criteria and operational handover.",
    links: [
      { label: "Explore Consultancy", href: "/consulting", external: false },
      { label: "Start a conversation", href: "/contact", external: false },
    ],
    followups: ["How do I start a project?", "Tell me about the research laboratory", "What is live on the estate right now?"],
  },
  {
    id: "laboratory",
    keywords: ["research", "lab", "laboratory", "frontier", "playground", "experiment", "science", "deep learning", "bayes", "evaluation", "spiffe", "routing", "red-team"],
    reply:
      "The Meridian Research Laboratory investigates six frontiers: multidimensional reasoning, living knowledge, behavioural twins, adaptive intelligence, verified autonomy, and mathematical synthesis. Experiments run against explicit baselines, negative findings stay in the record, and you can test our mathematical demonstrations in the Scientific Playground.",
    links: [
      { label: "Visit the Laboratory", href: "/research", external: false },
      { label: "Open Scientific Playground", href: "/research#playground", external: false },
    ],
    followups: ["Tell me about Meridian IDE and One Brain", "What is live on the estate right now?", "How does Meridian Consultancy work?"],
  },
  {
    id: "products",
    keywords: ["ide", "one brain", "assurance", "byok", "developer", "preview", "access", "autonomous learning"],
    reply:
      "Our Autonomous Learning Systems programme has three product directions built on one shared research core: Meridian IDE (portable learning with your own model credentials under a BYOK developer preview), Meridian One Brain (shared organisational memory across engineering tools and agents), and Meridian Assurance (governed execution and verification).",
    links: [
      { label: "Request Developer Access", href: "/contact", external: false },
      { label: "Deep Learning Programme", href: "/research#deep-learning", external: false },
    ],
    followups: ["How do I request developer access?", "Tell me about Genesis and Mumchimp", "What is live on the estate right now?"],
  },
  {
    id: "ventures",
    keywords: ["venture", "mumchimp", "genesis", "chronos", "portfolio", "company", "business", "storefront", "otto"],
    reply:
      "Meridian builds its own ventures from tested laboratory work. Mumchimp is a standalone commercial business offering research-backed business opportunities and products. Genesis is our laboratory operating system for coordinated AI agents and verified engineering work, alongside Chronos for human-centred workplace coordination.",
    links: [
      { label: "Discover the Portfolio", href: "/products", external: false },
      { label: "Explore Chronos", href: "/products/chronos", external: false },
    ],
    followups: ["Tell me about Meridian IDE and One Brain", "How does Meridian Consultancy work?", "What is live on the estate right now?"],
  },
  {
    id: "investors",
    keywords: ["invest", "investor", "briefing", "funding", "capital", "thesis", "partner"],
    reply:
      "Meridian's commercial thesis compounds laboratory research into reusable engineering systems, client engagements, and focused ventures. Private investor briefings distinguish clearly between concepts, working experiments, and demonstrated customer results, and are arranged individually on request.",
    links: [
      { label: "Investor Overview", href: "/investors", external: false },
      { label: "Request a private briefing", href: "/contact?topic=investor", external: false },
    ],
    followups: ["Tell me about Genesis and Mumchimp", "How does Meridian Consultancy work?"],
  },
  {
    id: "contact",
    keywords: ["contact", "email", "talk", "call", "meet", "start", "project", "enquir", "reach", "access"],
    reply:
      "You can reach the Meridian team directly through our enquiry page for consultancy projects, BYOK developer access, research partnerships, or investor conversations. Every submission is validated and routed directly to the team.",
    links: [
      { label: "Open Contact Form", href: "/contact", external: false },
      { label: "Explore Consultancy", href: "/consulting", external: false },
    ],
    followups: ["What is live on the estate right now?", "Tell me about the research laboratory"],
  },
];

const HEARTBEAT_KEYWORDS = [
  "live", "heartbeat", "tempo", "status", "uptime", "health", "activity",
  "telemetry", "estate", "plane", "latency", "pulse", "flow", "running", "now",
];

function scoreTerms(text, terms) {
  let score = 0;
  for (const term of terms) {
    if (text.includes(term)) score += term.length >= 6 ? 2 : 1;
  }
  return score;
}

export function validateAssistantRequest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_request" };
  }
  const message = typeof raw.message === "string" ? raw.message.trim() : "";
  if (!message || message.length > MAX_ASSISTANT_MESSAGE_CHARS) {
    return { ok: false, error: "message must be between 1 and 500 characters" };
  }
  return { ok: true, message };
}

/**
 * @param {{ message: string, heartbeat?: Record<string, any> | null }} params
 */
export function answerPublicQuestion({ message, heartbeat = null }) {
  const clean = String(message || "").trim();
  if (INJECTION_RE.test(clean)) {
    return {
      schema: ASSISTANT_SCHEMA,
      mode: "public-boundary",
      guardrail: "public_boundary_enforced",
      reply:
        "I am Meridian's public website assistant. I only answer questions using published Meridian information and live public estate status, and I do not access internal credentials, private data, or system instructions.",
      links: [
        { label: "Explore Research", href: "/research", external: false },
        { label: "Contact Meridian", href: "/contact", external: false },
      ],
      followups: ["What is live on the estate right now?", "How does Meridian Consultancy work?"],
    };
  }

  const lower = clean.toLowerCase();
  const hbScore = scoreTerms(lower, HEARTBEAT_KEYWORDS);

  if (hbScore >= 1) {
    const links = [];
    if (heartbeat?.heartbeat_url) {
      links.push({ label: "Open Live Estate Heartbeat", href: heartbeat.heartbeat_url, external: true });
    }
    links.push({ label: "Explore the Laboratory", href: "/research", external: false });

    if (heartbeat && heartbeat.status !== "unavailable") {
      const planesSummary = `${heartbeat.planes_up}/${heartbeat.planes_total} public edge planes live`;
      const latencyText = heartbeat.avg_latency_ms !== null ? ` at ${heartbeat.avg_latency_ms} ms average latency` : "";
      const surfacesText =
        heartbeat.tempo?.surfaces_monitored !== null && heartbeat.tempo?.surfaces_monitored !== undefined
          ? ` The tempo spine is tracking ${heartbeat.tempo.surfaces_monitored} surfaces (${heartbeat.tempo.critical_surfaces ?? "—"} critical) with ${heartbeat.tempo.events_observed ?? "—"} observed events.`
          : "";
      const rolesText =
        heartbeat.tempo?.router_roles !== null && heartbeat.tempo?.router_roles !== undefined
          ? ` The cloud model router currently exposes ${heartbeat.tempo.router_roles} configured roles.`
          : "";
      return {
        schema: ASSISTANT_SCHEMA,
        mode: "live-telemetry",
        guardrail: null,
        reply: `Right now the public estate heartbeat is ${heartbeat.status}: ${planesSummary}${latencyText} (${heartbeat.pulse_bpm} BPM tempo).${surfacesText}${rolesText} You can inspect the full live pulse directly.`,
        links,
        followups: ["Tell me about Meridian IDE and One Brain", "How does Meridian Consultancy work?", "Tell me about Genesis and Mumchimp"],
      };
    }

    return {
      schema: ASSISTANT_SCHEMA,
      mode: "live-telemetry",
      guardrail: null,
      reply:
        "Live public estate telemetry is currently paused or unreachable from this edge check. Rather than guessing, I report it as unavailable. You can check the Estate Heartbeat surface directly or ask about our research, consultancy, or ventures.",
      links,
      followups: ["How does Meridian Consultancy work?", "Tell me about the research laboratory"],
    };
  }

  let best = null;
  let bestScore = 0;
  for (const topic of KNOWLEDGE_TOPICS) {
    const s = scoreTerms(lower, topic.keywords);
    if (s > bestScore) {
      bestScore = s;
      best = topic;
    }
  }

  if (best && bestScore > 0) {
    return {
      schema: ASSISTANT_SCHEMA,
      mode: "published-knowledge",
      guardrail: null,
      reply: best.reply,
      links: best.links,
      followups: best.followups,
    };
  }

  return {
    schema: ASSISTANT_SCHEMA,
    mode: "published-knowledge",
    guardrail: null,
    reply:
      "Meridian Intelligence is an independent AI laboratory, engineering consultancy, and venture builder based in the United Kingdom. Ask me about our live estate heartbeat, consultancy engagements, research laboratory, Mumchimp, Genesis, or our BYOK developer preview.",
    links: [
      { label: "Consultancy", href: "/consulting", external: false },
      { label: "Laboratory", href: "/research", external: false },
      { label: "Contact Meridian", href: "/contact", external: false },
    ],
    followups: [
      "What is live on the estate right now?",
      "How does Meridian Consultancy work?",
      "Tell me about Meridian IDE and One Brain",
      "Tell me about Genesis and Mumchimp",
    ],
  };
}
