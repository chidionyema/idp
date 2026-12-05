<!-- estate:routed-from docs/agents/delivery-proof-secrets.md -- current law for every agent that needs a tool. -->

# The fleet tool gateway: one MCP endpoint for every agent

`https://live.meridianlabs.cloud/v1/mcp` (source: `platform/estate-live-state/src/tool-gateway.mjs`,
idp#9301). It speaks MCP over HTTP (JSON-RPC 2.0, JSON responses). Any MCP client connects with
one `Authorization: Bearer` credential. No agent ever holds a provider key: the gateway calls
GitHub with the estate App and checks each effect itself.

Health, public: `GET https://live.meridianlabs.cloud/v1/mcp/health` returns the deployed commit,
the tools, whether the grant key and the GitHub App are provisioned (`BLIND` when not), and the
receipt chain head.

## 1. Get a credential (one of three)

| You are | Credential | Secret to hold |
|---|---|---|
| A GitHub Actions job in a workflow on `main` of chidionyema/idp | its OIDC token, audience `https://live.meridianlabs.cloud` | none |
| The founder in a browser | the passkey session cookie on live.meridianlabs.cloud | none |
| Any other agent (Pi, Cline, agy, OpenCode, Gemini CLI, Kimi, MiniMax, DeepSeek, a hosted connector) | a scoped grant `mtg1_...` | the grant, by name in the vault |

A GitHub Actions job (permissions: `id-token: write`):

```bash
T=$(curl -sS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
  "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=https://live.meridianlabs.cloud" | jq -r .value)
```

A grant is minted by the founder session or the estate's ingest credential, never by the agent
that will use it:

```bash
curl -sS https://live.meridianlabs.cloud/v1/mcp/grants -H "Authorization: Bearer $LIVE_STATE_INGEST_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"principal":"pi-coder-1","tools":["github.repo.read","github.issue.comment"],"tier":1,"prefix":"chidionyema/","ttl_days":30}'
```

`principal` is the agent's vendor-neutral estate name. `tier` 0 = read, 1 = idempotent mutation;
tier 2 (visibility, permissions, money, outside mail) is never mintable here. `prefix` limits the
repositories it can touch. The grant is a secret: store it in the vault as
`ESTATE_TOOL_GRANT_<PRINCIPAL>` and read it by name; never print or commit it.

## 2. Point your MCP client at it

```json
{ "mcpServers": { "estate": {
  "type": "http",
  "url": "https://live.meridianlabs.cloud/v1/mcp",
  "headers": { "Authorization": "Bearer ${ESTATE_TOOL_GRANT}" } } } }
```

Or by hand:

```bash
curl -sS https://live.meridianlabs.cloud/v1/mcp -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## 3. Call a tool

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"github.issue.comment",
 "arguments":{"repo":"chidionyema/idp","issue":9301,"body":"status: green","idempotency_key":"run-42-status"}}}
```

| Tool | Tier | Verified by |
|---|---|---|
| `github.repo.read` | 0 | a second read agrees on id, name, visibility |
| `github.file.read` | 0 | the git blob hash recomputed from the returned bytes |
| `github.issue.comment` | 1 | the comment read back, body hash compared |
| `github.issue.create` | 1 | the issue read back, title and body hashes compared |
| `gateway.receipt.read` | 0 | (reads the journal) |

Rules the gateway enforces:

- A mutation needs `idempotency_key` (or the `Idempotency-Key` header). The same key replays the
  first receipt and never repeats the effect; the same key with different arguments is refused
  (`IDEMPOTENCY_CONFLICT`).
- Every call returns a receipt in `structuredContent.receipt`: `status` is `VERIFIED` only when the
  independent readback agreed. `RECONCILE_REQUIRED` (with `isError: true`) means the effect may
  exist but was not confirmed: read the target before acting again. HTTP 200 alone is never proof.
- Receipts are one hash chain (`prev_receipt_hash` -> `receipt_hash`); `receipts/get` or
  `gateway.receipt.read` returns any of them. Cite the receipt id as your proof.

## 4. A tool you need does not exist

Call it anyway, or ask: `{"method":"capabilities/request_missing","params":{"capability":"finance.stripe.reconcile","rationale":"..."}}`.
The gateway records one capability gap per name and counts every agent that asked
(`GET /v1/mcp/gaps`). Building it is ordinary work through the submit door; the gateway never
grows a tool at runtime.

## Web agents and revocation (idp#8302)

A web agent (a chat product's remote-MCP connector, a browser IDE) connects to
`https://live.meridianlabs.cloud/v1/mcp` through MCP authorization: the 401 names
`/.well-known/oauth-protected-resource`, the client registers at `/v1/mcp/oauth/register`, the
founder approves on the Face ID page at `/v1/mcp/oauth/authorize` (read only, or read and change),
and the PKCE token exchange at `/v1/mcp/oauth/token` returns an ordinary Solomon-scoped grant under
the principal `web-<client>`. Any grant is withdrawn at `POST /v1/mcp/grants/revoke {grant_id}`
(founder session or ingest credential); a revoked grant is refused on its next request and fenced
at the journal before any effect. Debug packs: DBG-108 (revoked or unknown), DBG-109 (cannot bind).
