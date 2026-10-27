import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { reduceSummary, type SummaryContext, type Chunk } from "./bounded-summary.ts";
import { registerCompaction } from "../../extensions/pi-plan-lock/compaction.ts";

const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x), "utf8");
const policy = JSON.parse(readFileSync(new URL("../../platform/llm/context-policy.json", import.meta.url), "utf8"));

for (const tokens of [209_192, 309_207]) {
  test(`recovery of ${tokens} tokens sends bounded requests and covers every source character`, async () => {
    const source = "history ".repeat(Math.ceil(tokens * 4 / 8));
    const seen: Chunk[] = [];
    const sizes: number[] = [];
    const result = await reduceSummary(source, {
      maxRequestBytes: 100_000,
      complete: async (context, chunk) => {
        seen.push(chunk);
        sizes.push(bytes(context));
        return `checkpoint after chunk ${chunk.index}`;
      },
    });
    assert.ok(result.requests > 1);
    assert.equal(seen.map(c => c.source).join(""), source);
    assert.ok(sizes.every(n => n <= 100_000));
    assert.equal(result.maxRequestBytesObserved, Math.max(...sizes));
  });
}

test("one giant message and multibyte Unicode split without losing or corrupting characters", async () => {
  const source = "😀漢字é\n".repeat(30_000);
  const seen: string[] = [];
  await reduceSummary(source, {
    maxRequestBytes: 24_000,
    maxSummaryBytes: 2_000,
    complete: async (context, chunk) => {
      assert.ok(bytes(context) <= 24_000);
      assert.ok(!chunk.source.includes("\uFFFD"));
      assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(chunk.source));
      seen.push(chunk.source);
      return "state";
    },
  });
  assert.equal(seen.join(""), source);
});

test("previous checkpoint is preserved and carried into the next reduction", async () => {
  const previous = "Keep ticket #7259 and the founder's exact requirements.";
  const contexts: SummaryContext[] = [];
  await reduceSummary("next ".repeat(20_000), {
    previousSummary: previous,
    maxRequestBytes: 24_000,
    maxSummaryBytes: 2_000,
    complete: async (context, chunk) => {
      contexts.push(context);
      return `state-${chunk.index}`;
    },
  });
  assert.ok(contexts[0].messages[0].content[0].text.includes(previous));
  assert.ok(contexts[1].messages[0].content[0].text.includes("state-1"));
});

test("an already oversized previous checkpoint is reduced rather than truncated", async () => {
  const previous = "old facts ".repeat(30_000);
  const seen: Chunk[] = [];
  await reduceSummary("new facts", {
    previousSummary: previous,
    maxRequestBytes: 24_000,
    maxSummaryBytes: 2_000,
    complete: async (_context, chunk) => {
      seen.push(chunk);
      return "bounded state";
    },
  });
  assert.equal(seen.filter(c => c.kind === "checkpoint").map(c => c.source).join(""), previous);
  assert.equal(seen.filter(c => c.kind === "history").map(c => c.source).join(""), "new facts");
});

for (const output of ["", "  ", "x".repeat(2_001)]) {
  test(`invalid checkpoint output (${output.length} chars) stops without committing a result`, async () => {
    let calls = 0;
    await assert.rejects(reduceSummary("source ".repeat(10_000), {
      maxRequestBytes: 24_000,
      maxSummaryBytes: 2_000,
      complete: async () => { calls++; return output; },
    }), /empty|exceeds/);
    assert.equal(calls, output.length > 2_000 ? 3 : 1);
  });
}

test("transport failure is not retried by the reducer", async () => {
  let calls = 0;
  await assert.rejects(reduceSummary("source", {
    maxRequestBytes: 24_000,
    maxSummaryBytes: 2_000,
    complete: async () => { calls++; throw new Error("router refused"); },
  }), /router refused/);
  assert.equal(calls, 1);
});

test("cancellation before or during a completion stops without another call", async () => {
  const before = new AbortController();
  before.abort(new Error("cancelled before"));
  await assert.rejects(reduceSummary("source", {
    maxRequestBytes: 24_000, maxSummaryBytes: 2_000, signal: before.signal,
    complete: async () => { throw new Error("must not call"); },
  }), /cancelled before/);
  const during = new AbortController();
  let calls = 0;
  await assert.rejects(reduceSummary("source ".repeat(10_000), {
    maxRequestBytes: 24_000, maxSummaryBytes: 2_000, signal: during.signal,
    complete: async () => { calls++; during.abort(new Error("cancelled during")); return "state"; },
  }), /cancelled during/);
  assert.equal(calls, 1);
});

test("an instruction envelope that cannot fit is rejected before any completion", async () => {
  await assert.rejects(reduceSummary("source", {
    maxRequestBytes: 1_000, maxSummaryBytes: 100,
    customInstructions: "focus ".repeat(1_000),
    complete: async () => { throw new Error("must not call"); },
  }), /budget/);
});

test("a checkpoint that expands the original context is never committed", async () => {
  await assert.rejects(reduceSummary("small source", {
    maxRequestBytes: 24_000, maxSummaryBytes: 2_000,
    complete: async () => "expanded checkpoint containing more bytes than its source",
  }), /does not reduce context/);
});

test("an oversized generated checkpoint is recompressed with a bounded, different request", async () => {
  const seen: Chunk[] = [];
  const result = await reduceSummary("real history ".repeat(1000), {
    maxRequestBytes: 24_000, maxSummaryBytes: 2_000,
    complete: async (context, chunk) => {
      assert.ok(bytes(context) <= 24_000);
      seen.push(chunk);
      return chunk.index === 1 ? "large checkpoint ".repeat(200) : "condensed checkpoint";
    },
  });
  assert.equal(result.requests, 2);
  assert.equal(seen[1].kind, "checkpoint");
  assert.notEqual(seen[0].source, seen[1].source);
  assert.ok(result.summaryBytes < result.sourceBytes);
});

test("a request-count budget prevents unbounded recovery spend", async () => {
  let calls = 0;
  await assert.rejects(reduceSummary("source ".repeat(50_000), {
    maxRequestBytes: 24_000, maxSummaryBytes: 2_000, maxRequests: 2,
    complete: async () => { calls++; return "state"; },
  }), /request count/);
  assert.equal(calls, 2);
});

function adapterHarness(overrides: any = {}) {
  let handler: any;
  const requests: any[] = [];
  const notices: any[] = [];
  const entries: any[] = [];
  const model = { id: policy.summary_lane, provider: "estate", baseUrl: "http://127.0.0.1:4000/v1", contextWindow: 200_000, maxTokens: 4096 };
  registerCompaction({ on: (name: string, fn: any) => { assert.equal(name, "session_before_compact"); handler = fn; },
    appendEntry: (name: string, data: any) => entries.push({ name, data }) },
    (messages) => messages.map(m => m.text).join("\n"));
  const ctx = {
    ui: { notify: (...args: any[]) => notices.push(args) },
    modelRegistry: {
      find: (provider: string, lane: string) => { assert.equal(provider, "estate"); assert.equal(lane, policy.summary_lane); return model; },
      complete: async (m: any, context: any, options: any) => {
        assert.equal(m, model);
        requests.push({ context, options });
        return { stopReason: "stop", content: [{ type: "text", text: `checkpoint-${requests.length}` }],
          usage: { input: 10, output: 2, totalTokens: 12, cost: { total: 0.001 } } };
      },
      ...overrides,
    },
  };
  const tail = [{ role: "user", content: "retained next step" }];
  const event = {
    preparation: {
      messagesToSummarize: [{ text: "old history ".repeat(100_000) }],
      turnPrefixMessages: [{ text: "unfinished tool turn" }],
      firstKeptEntryId: "retained-uuid", tokensBefore: 309_207,
      fileOps: { read: new Set(["read.py", "edited.py"]), edited: new Set(["edited.py"]) },
    } as any,
    signal: new AbortController().signal,
  };
  return { handler, ctx, event, requests, notices, entries, model, tail };
}

test("Pi hook uses the router, preserves the tail and files, and accumulates all chunk usage", async () => {
  const h = adapterHarness();
  const result = await h.handler(h.event, h.ctx);
  assert.equal(result.compaction.firstKeptEntryId, "retained-uuid");
  assert.equal(result.compaction.tokensBefore, 309_207);
  assert.deepEqual(result.compaction.details.readFiles, ["read.py"]);
  assert.deepEqual(result.compaction.details.modifiedFiles, ["edited.py"]);
  assert.ok(h.requests.length > 1);
  assert.equal(result.compaction.usage.totalTokens, h.requests.length * 12);
  assert.ok(Math.abs(result.compaction.usage.cost.total - h.requests.length * 0.001) < 1e-12);
  assert.ok(h.requests.every(r => bytes(r.context) <= 100_000));
  assert.ok(h.requests.every(r => r.options.cacheRetention === "none"));
  assert.equal(new Set(h.requests.map(r => r.options.sessionId)).size, 1);
});

test("Pi bundled retainedTail format is preserved unchanged", async () => {
  const h = adapterHarness();
  delete h.event.preparation.firstKeptEntryId;
  h.event.preparation.retainedTail = h.tail;
  const result = await h.handler(h.event, h.ctx);
  assert.equal(result.compaction.retainedTail, h.tail);
});

test("an unknown Pi context boundary cancels rather than discarding recent messages", async () => {
  const h = adapterHarness();
  delete h.event.preparation.firstKeptEntryId;
  assert.deepEqual(await h.handler(h.event, h.ctx), { cancel: true });
  assert.equal(h.requests.length, 0);
});

test("a router failure cancels Pi compaction without falling through to the oversized summarizer", async () => {
  const h = adapterHarness({ complete: async () => { throw new Error("router unavailable"); } });
  const original = h.event.preparation.messagesToSummarize[0].text;
  assert.deepEqual(await h.handler(h.event, h.ctx), { cancel: true });
  assert.equal(h.event.preparation.messagesToSummarize[0].text, original);
  assert.ok(h.notices.some(n => n[0].includes("transcript retained") && n[1] === "error"));
  assert.equal(h.entries[0].name, "estate_compaction_failed");
  assert.equal(h.entries[0].data.transcriptRetained, true);
});

test("missing router route and direct-provider drift are refused without an inference call", async () => {
  for (const model of [undefined, { baseUrl: "https://vendor.example/v1" }]) {
    const h = adapterHarness({ find: () => model });
    assert.deepEqual(await h.handler(h.event, h.ctx), { cancel: true });
    assert.equal(h.requests.length, 0);
  }
});

test("truncated model output is rejected rather than saved as a complete checkpoint", async () => {
  const h = adapterHarness({ complete: async () => ({ stopReason: "length", content: [{ type: "text", text: "partial" }] }) });
  assert.deepEqual(await h.handler(h.event, h.ctx), { cancel: true });
});

test("headless failure evidence retains provider detail and redacts bearer credentials", async () => {
  const h = adapterHarness({ complete: async () => ({ stopReason: "error", content: [], errorMessage: "Connection error, Bearer secret-value sk-123456789abcdef" }) });
  assert.deepEqual(await h.handler(h.event, h.ctx), { cancel: true });
  assert.match(h.entries[0].data.error, /Connection error/);
  assert.ok(!JSON.stringify(h.entries).includes("secret-value"));
  assert.ok(!JSON.stringify(h.entries).includes("sk-123456789abcdef"));
});
