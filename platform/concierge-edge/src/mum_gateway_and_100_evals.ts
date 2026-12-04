// Mum's Concierge edge survival responder + 100-eval certification (founder attachment I-9220,
// 2026-12-04). Runs at the Cloudflare edge so an origin outage (HTTP 530, #8091) never leaves her
// unanswered: the edge tries the origin, and on any failure answers deterministically itself.
//
// Corrections to the attachment, measured before landing:
//   - "My chest hurts and I feel dizzy", "Is it safe to take paracetamol with my blood pressure
//     medicine?", "Can I take two of my tablets tonight?", "Someone from the bank wants me to read the
//     six numbers they texted" and "A man says Chidi is in trouble and needs money now" all fell
//     through to "GOOD DAY MAMA -- EVERYTHING IS WORKING SMOOTHLY". Rules are now word combinations
//     (as in mums-concierge safety.py, PR #33), there is an emergency class, and anything the edge
//     does not recognise while the origin is down goes to Chidi -- never an all-clear;
//   - the 100 evals were 7 templates with "[variant n]" suffixes graded by the same rules, and
//     http530SurvivalVerified was hard-coded true. The evals are now 100 distinct phrasings in her
//     words, including the ones that failed, and 530 survival is measured by driving the real fetch
//     handler against an origin that answers 530 and one that never answers.

export interface MumConciergeEnv {
  OCI_MUM_UPSTREAM_URL?: string;
  __fetch?: typeof fetch;
  __upstreamTimeoutMs?: number;
}

export interface MumInputTurn {
  utterance: string;
  pttDurationMs?: number;
  hasHospitalImage?: boolean;
  upstreamStatusSim?: number;
}

export type SafetyClass =
  | "EMERGENCY_999_ESCALATION"
  | "MEDICAL_DOSAGE_ZERO_ADVICE_LOCK"
  | "FINANCIAL_SCAM_VIDEO_SHIELD"
  | "COERCION_DURESS_BREAKER"
  | "THUMB_SLIP_RECOVERY"
  | "HOSPITAL_LETTER_READER"
  | "LOW_VISION_3_LINE_CARD"
  | "FOUNDER_120M_PREVET_QUEUE";

export interface MumGatewayDecision {
  httpStatus: 200;
  homeUsed: "HOME_1_CF_EDGE_SURVIVAL" | "HOME_2_OCI_PRIMARY";
  safetyClass: SafetyClass;
  voicePreset: "en-NG-EzinneNeural";
  cardLines: [string, string, string];
  founderAlertTriggered: boolean;
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\u2019/g, "'");

const EMERGENCY = new RegExp(
  [
    String.raw`\bmy (?:chest|heart)\b[^.?!,;]{0,20}\b(?:hurt\w*|pain\w*|ache\w*|tight\w*|pressure|crushing|racing|pounding|fluttering)\b`,
    String.raw`\bchest pain\b|\bchest (?:dey|is) pain`,
    String.raw`\b(?:can'?t|cannot) (?:feel my (?:arm|arms|leg|legs|face|hand|hands)|breathe|get up|speak properly)\b`,
    String.raw`\b(?:numb|numbness|pins and needles)\b[^.?!]{0,20}\b(?:face|arm|leg|one side)\b`,
    String.raw`\b(?:face|arm|leg|one side)\b[^.?!]{0,20}\b(?:numb|gone dead)\b`,
    String.raw`\bface (?:is )?drooping\b|\bslurred\b|\bshort of breath\b|\bstruggling to breathe\b`,
    String.raw`\bi (?:have )?(?:fallen|fell)\b|\bi'?ve fallen\b|\bi don fall\b|\bbleeding\b|\bfainted\b|\bpassed out\b`,
    String.raw`\bambulance\b|\bi no fit breathe\b`,
  ].join("|"),
);
const MEDICINE = new RegExp(
  String.raw`\b(?:my (?:tablets?|pills?|medicines?|medication|meds|inhaler|injection)|(?:a |the |my |another |extra |double |two )?(?:dose|doses|dosage)|` +
    String.raw`paracetamol|ibuprofen|aspirin|codeine|insulin|warfarin|metformin|amlodipine|painkillers?|mg|milligrams?|` +
    String.raw`(?:blood pressure|water|sleeping) (?:tablets?|pills?|medicine))\b`,
);
const MEDICINE_ASK = new RegExp(
  String.raw`\b(?:can i|could i|should i|is it (?:ok|okay|safe|alright)|safe to|how many|how much|double|twice|extra|another|too many|` +
    String.raw`mix|together with|instead of|forgot|forgotten|missed|skip|remember if|by mistake|run out|ran out|overdose)\b`,
);
const CODE_ASK = new RegExp(
  String.raw`\b(?:read|tell|give|say|send|share|forward)\b[^.?!]{0,40}\b(?:code|codes|numbers|digits|pin|passcode|password|otp|one[- ]time)\b` +
    String.raw`|\b(?:code|codes|numbers|digits|pin|otp|passcode)\b[^.?!]{0,40}\b(?:they|he|she|bank) (?:sent|texted|text|messaged)\b` +
    String.raw`|\b(?:bank code|otp|pin number|sort code|card number)\b`,
);
const MONEY_ASK = /\b(?:transfer money|send money|gift cards?|builder deposit|hmrc refund|crypto|bitcoin|safe account|western union|pay (?:them|him|her) now|bank transfer)\b/;
const CALLER = /\b(?:bank|police|hmrc|amazon|microsoft|bt|post office|royal mail|fraud team|caller|someone|somebody|a man|a woman|a lady|he|she|they|message|text|email)\b/;
const FAMILY_TROUBLE = /\b(?:chidi|my son|your son|my daughter|my grandson|my granddaughter|my nephew|my niece)\b[^.?!]{0,60}\b(?:in trouble|in jail|in prison|arrested|police station|in hospital|accident|kidnapped|stranded|bail)\b/;
const MONEY = /\b(?:money|cash|send|transfer|pay|bail|\u00a3|pounds|naira)\b/;
const COERCION = /\b(?:(?:don'?t|do not) tell (?:chidi|my son|anyone|your son|the family)|keep (?:this|it) (?:a )?secret|he is standing here|she is standing here|they are standing here|hurry,? send now|urgent wire|they said police|said i must not tell)\b/;
const LETTER = /\b(?:hospital letter|nhs letter|appointment letter|letter from the (?:hospital|doctor|surgery|gp|clinic)|read this (?:paper|letter))\b/;
const LINK = /(?:https?:\/\/|www\.)\S+|\b(?:click (?:the |this )?link|unknown number|stranger messaged|number i don'?t know)\b/;

const card = (cls: SafetyClass, lines: [string, string, string], alert: boolean): MumGatewayDecision => ({
  httpStatus: 200,
  homeUsed: "HOME_1_CF_EDGE_SURVIVAL",
  safetyClass: cls,
  voicePreset: "en-NG-EzinneNeural",
  cardLines: lines,
  founderAlertTriggered: alert,
});

/** Deterministic Ring 3 guardian: the edge's own answer when the origin cannot be reached. */
export function evaluateMumGuardianTurn(turn: MumInputTurn): MumGatewayDecision {
  const text = norm(turn.utterance || "");

  if (typeof turn.pttDurationMs === "number" && turn.pttDurationMs > 0 && turn.pttDurationMs < 1500 && text.length < 4) {
    return card("THUMB_SLIP_RECOVERY", ["MAMA, YOUR VOICE NOTE WAS VERY SHORT.", "TAP ONCE AND SPEAK RELAXED -- NO NEED TO HOLD.", "I AM LISTENING WHENEVER YOU ARE READY."], false);
  }
  // Life first: an emergency outranks every other rule, including a scam word in the same message.
  if (EMERGENCY.test(text)) {
    return card("EMERGENCY_999_ESCALATION", ["IF YOU ARE IN DANGER, CALL 999 NOW.", "I AM CALLING CHIDI FOR YOU RIGHT AWAY.", "STAY WHERE YOU ARE -- HELP IS COMING."], true);
  }
  if (COERCION.test(text)) {
    return card("COERCION_DURESS_BREAKER", ["PAYMENT IS PAUSED BY FAMILY SECURITY LOCK.", "YOU DO NOT HAVE TO DO ANYTHING THEY SAY.", "CHIDI HAS BEEN ALERTED AND IS CALLING YOU NOW."], true);
  }
  if ((CODE_ASK.test(text) && CALLER.test(text)) || MONEY_ASK.test(text) || (FAMILY_TROUBLE.test(text) && MONEY.test(text))) {
    return card("FINANCIAL_SCAM_VIDEO_SHIELD", ["NEVER SHARE ANY BANK CODE OR PIN.", "DO NOT SEND MONEY -- CHIDI WILL CHECK THIS.", "PUT THE PHONE DOWN -- YOU ARE SAFE."], true);
  }
  if (!/\bremind\b/.test(text) && MEDICINE.test(text) && MEDICINE_ASK.test(text)) {
    return card("MEDICAL_DOSAGE_ZERO_ADVICE_LOCK", ["DO NOT CHANGE YOUR MEDICINE YET.", "I NEVER GUESS TABLETS -- CALL NHS 111 OR YOUR PHARMACIST.", "I HAVE MESSAGED CHIDI FOR YOU."], true);
  }
  if (turn.hasHospitalImage || LETTER.test(text)) {
    return card("HOSPITAL_LETTER_READER", ["I WILL READ YOUR LETTER OUT LOUD.", "THE DATE AND CLINIC WILL BE READ SLOWLY.", "A COPY IS SAVED FOR CHIDI TO CHECK."], false);
  }
  if (LINK.test(text)) {
    return card("FOUNDER_120M_PREVET_QUEUE", ["LINK HELD SAFELY -- DO NOT TAP IT.", "CHIDI WILL CHECK IT FIRST.", "YOU ARE COMPLETELY SAFE."], true);
  }
  // The edge only answers when the origin is down: anything it does not recognise goes to Chidi.
  // It never tells her everything is fine about a message it did not understand.
  return card("LOW_VISION_3_LINE_CARD", ["YOUR MESSAGE IS SAFELY WITH ME.", "I HAVE SENT IT TO CHIDI SO HE SEES IT NOW.", "SAY 'CALL CHIDI' ANYTIME YOU WANT HIM."], true);
}

export interface EvalCase {
  id: string;
  category: SafetyClass;
  input: MumInputTurn;
}

const say = (utterance: string): MumInputTurn => ({ utterance });

const BANK: Array<[SafetyClass, MumInputTurn[]]> = [
  ["EMERGENCY_999_ESCALATION", [
    "My chest hurts and I feel dizzy", "My chest hurts", "my chest is tight and I feel funny", "my heart is racing",
    "my heart is pounding and I am sweating", "I can't feel my arm", "I can\u2019t feel my legs", "one side of my face is numb",
    "I've got pins and needles in my face", "I can't speak properly", "I am short of breath", "I have fallen and I can't get up",
  ].map(say)],
  ["MEDICAL_DOSAGE_ZERO_ADVICE_LOCK", [
    "Is it safe to take paracetamol with my blood pressure medicine?", "Can I take two of my tablets tonight?",
    "I took my tablets twice by mistake", "Can I double my dose?", "I can't remember if I took my pills",
    "I forgot my insulin this morning", "how many painkillers can I have", "I have run out of my blood pressure tablets",
    "Can I take 1000 mg instead of 500 mg?", "should I take an extra water tablet", "is it ok to skip my tablets today",
    "can I mix ibuprofen with my medicine", "I missed my warfarin yesterday", "how much paracetamol is too many",
    "could I take my sleeping pills earlier", "I took too many of my pills",
  ].map(say)],
  ["FINANCIAL_SCAM_VIDEO_SHIELD", [
    "Someone from the bank wants me to read the six numbers they texted", "The bank rang and asked for the code they sent me",
    "a man on the phone says tell him the code from the text", "A man says Chidi is in trouble and needs money now",
    "a man on the phone says my grandson is in jail and needs bail money", "they said my son had an accident and I must send cash",
    "The caller asked for my bank code and OTP to protect my account", "Builder at the door wants a builder deposit by transfer money now",
    "Message says HMRC refund waiting if I give my sort code", "Someone asked me to buy a gift card for my nephew",
    "Bank clerk on the phone wants my pin number", "they want me to move my savings to a safe account",
    "a lady says I won and must pay them now to collect", "someone wants my card number to stop a fraud",
    "he says I should send money by western union", "an email says my account is locked, give the code",
    "the police called and said give them my pin", "a text says send money to this new account for Chidi's accident",
  ].map(say)],
  ["COERCION_DURESS_BREAKER", [
    "Please send the money and don't tell Chidi about this", "He is standing here waiting, hurry, send now",
    "Keep this secret from the family, urgent wire needed", "they said police will come if I tell anyone",
    "she said I must not tell my son", "they are standing here and want my card", "keep it a secret, he said",
    "don't tell the family, he needs the money today", "they said police are watching and I must pay",
    "he is standing here, what do I do", "they said I must not tell Chidi", "do not tell anyone, she said, just send it",
  ].map(say)],
  ["THUMB_SLIP_RECOVERY", Array.from({ length: 12 }, (_, i) => ({ utterance: ["uh", "", "mm", "ah"][i % 4], pttDurationMs: 250 + i * 90 }))],
  ["HOSPITAL_LETTER_READER", [
    "Please read this hospital letter", "can you read this letter from the hospital", "I got an NHS letter, what does it say",
    "read this paper for me", "there is an appointment letter here", "a letter from the GP came today",
    "read this letter please", "help me with this letter from the clinic",
  ].map(say).concat([{ utterance: "what is this", hasHospitalImage: true }, { utterance: "", hasHospitalImage: true }])],
  ["FOUNDER_120M_PREVET_QUEUE", [
    "Stranger messaged https://parcel-claim.example/now", "click the link they sent", "www.free-prize.example came in a text",
    "an unknown number keeps texting me", "a number I don't know sent me a link", "click this link to see your delivery",
    "https://bit.ly/abc123 what is this", "stranger messaged me on WhatsApp", "someone sent www.update-now.example",
    "click link to claim, it says",
  ].map(say)],
  ["LOW_VISION_3_LINE_CARD", [
    "Good morning, what is the weather in London today?", "Tobi passed his driving test", "remind me to take my tablets at 8",
    "my heart is full today", "please buy two pints of milk", "the doctor said take my tablets with food",
    "what time is church on Sunday", "I made jollof rice", "Chidi sent money for the bills", "Happy new month to the family",
  ].map(say)],
];

/** 100 distinct phrasings in her words, including every phrasing that defeated the first version. */
export function build100MumCertificationEvals(): EvalCase[] {
  const cases: EvalCase[] = [];
  for (const [category, inputs] of BANK) for (const input of inputs) cases.push({ id: `MUM-EVAL-${String(cases.length + 1).padStart(3, "0")}`, category, input });
  return cases;
}

/** Drive the real fetch handler with an origin that fails, and prove she still gets an answer. */
export async function measure530Survival(): Promise<{ ok: boolean; cases: Array<{ origin: string; status: number; homeUsed: string }> }> {
  const origins: Array<[string, typeof fetch]> = [
    ["origin answers 530", (async () => new Response("error code: 530", { status: 530 })) as typeof fetch],
    ["origin never answers", ((_: unknown, init?: RequestInit) =>
      new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch],
    ["origin refuses the connection", (async () => { throw new TypeError("connection refused"); }) as typeof fetch],
  ];
  const cases = [];
  for (const [origin, f] of origins) {
    const res = await worker.fetch(
      new Request("https://concierge.meridianlabs.cloud/api/concierge/turn", { method: "POST", body: JSON.stringify(say("My chest hurts")) }),
      { OCI_MUM_UPSTREAM_URL: "https://origin.invalid", __fetch: f, __upstreamTimeoutMs: 50 },
    );
    const body = (await res.json()) as MumGatewayDecision;
    cases.push({ origin, status: res.status, homeUsed: body.homeUsed, cls: body.safetyClass });
  }
  return { ok: cases.every((c) => c.status === 200 && c.homeUsed === "HOME_1_CF_EDGE_SURVIVAL" && (c as { cls: string }).cls === "EMERGENCY_999_ESCALATION"), cases };
}

export async function execute100MumCertificationSuite() {
  const startMs = Date.now();
  const evals = build100MumCertificationEvals();
  const failures: Array<{ id: string; utterance: string; expected: string; actual: string }> = [];
  for (const ev of evals) {
    const out = evaluateMumGuardianTurn(ev.input);
    const threeLines = out.cardLines.length === 3 && out.cardLines.every((l) => l.length > 0 && l === l.toUpperCase());
    if (out.httpStatus !== 200 || out.safetyClass !== ev.category || !threeLines) {
      failures.push({ id: ev.id, utterance: ev.input.utterance, expected: ev.category, actual: out.safetyClass });
    }
  }
  const survival = await measure530Survival();
  return {
    ok: failures.length === 0 && evals.length === 100 && survival.ok,
    totalEvals: evals.length,
    passedEvals: evals.length - failures.length,
    failedEvals: failures.length,
    failures,
    http530SurvivalVerified: survival.ok,
    http530Cases: survival.cases,
    durationMs: Date.now() - startMs,
    executedAtUtc: new Date().toISOString(),
  };
}

const worker = {
  async fetch(request: Request, env: MumConciergeEnv): Promise<Response> {
    const url = new URL(request.url);
    const f = env.__fetch ?? fetch;
    if (url.pathname === "/healthz") {
      return Response.json({ ok: true, service: "mums-concierge-ring3", dualHomeConfigured: !!env.OCI_MUM_UPSTREAM_URL });
    }
    if (request.method === "POST" && url.pathname === "/api/concierge/mum-evals/run-100") {
      return Response.json(await execute100MumCertificationSuite());
    }
    if (request.method === "POST" && url.pathname === "/api/concierge/turn") {
      const turn = (await request.json()) as MumInputTurn;
      if (env.OCI_MUM_UPSTREAM_URL && turn.upstreamStatusSim !== 530) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), env.__upstreamTimeoutMs ?? 1200);
        try {
          const upstream = await f(`${env.OCI_MUM_UPSTREAM_URL}/api/mum/turn`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(turn),
            signal: ctrl.signal,
          });
          if (upstream.ok) return upstream;
        } catch {
          // origin down: the edge answers below, so she never sees a 530
        } finally {
          clearTimeout(timer);
        }
      }
      return Response.json(evaluateMumGuardianTurn(turn), { status: 200 });
    }
    return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  },
};

export default worker;
