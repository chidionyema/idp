<!-- estate:routed-from AGENTS.md -- current law, not history. It is loaded on demand through the AGENTS.md route table instead of at Turn 1 (idp#8636). Moved verbatim. -->

<!-- ESTATE_CAPABILITY_ADVERTISING_START -->
## Capability advertising is operating law

Advertise the right next action where agents choose tools and procedures. Put the
outcome and first safe step first, together with the current owner, runtime,
authorization, prerequisite, proof of success, and fallback. Use the existing
capability registry, context compiler, and execution gateway. Match the language
people actually use for the task, and let the approved route answer old names.

Publish current and verified routes prominently. Label declared or unverified
routes as such. Retire a route by withdrawing its active advertisement, refusing
the obsolete action at its entry point, and pointing the old source to its
successor. Preserve history as evidence. Put `<!-- estate:historical current=PATH -->`
on the first line of retired Markdown so the context compiler withholds obsolete
excerpts even when retrieval ranks them first. Use a repository-relative PATH to
the current authority. A search result or advertisement does not grant authority.

Follow the evidence when agents repeat a wrong turn. Record the observed failure
class and fix the prompt, discovery result, default, or execution boundary that
led there. Verify the correction by replaying the same lure and observing the
selected action. Preserve the evidence under KARMA and test recurrence across
harnesses before claiming fleet-wide improvement.
<!-- ESTATE_CAPABILITY_ADVERTISING_END -->

### Where things may run: decided, never asked (founder, 2026-11-30)

The estate spends GBP 0 on infrastructure. No paid VPS, no OCI Pay-As-You-Go upgrade, no paid
tier of any vendor. Fly is dead and OKE is retired. The homes are the Cloudflare edge free tier,
GitHub Actions and Pages, and OCI Always Free: `VM.Standard.A1.Flex` for the ARM k3s node
(ADR 0048), and `VM.Standard.E2.1.Micro` as the free AMD fallback.

Never ask the founder where something should run, which provider to use, or whether to pay.
The founder has already answered those questions. To decide placement, run the read-only door
`estate-execute oci-free-capacity`:

| Exit | Meaning | Action |
|---|---|---|
| 0 | An A1.Flex placement is available | Build or resume the k3s node (ADR 0048) |
| 4 | A1 is full, but E2.1.Micro is available | Run the workload on the free micro host |
| 3 | Nothing Always Free can be placed | Keep the static floor (below), then re-run |
| 2 | BLIND | Fix the read; never treat it as capacity |

A customer-facing site never serves a TLS error. Its floor is a static holding page on GitHub
Pages. mumchimp.com has used this floor since 2026-11-30, from repo `chidionyema/mumchimp-holding`.
Proposing a paid option, or handing a hosting choice back to the founder, violates this
section.

### Infrastructure incident first step

For a service outage, run `bin/idp-estate-homes --no-file --service SERVICE`
for `llm-router`, `otto`, or `estate-doors`. It probes the published endpoints
without updating the issue tracker. Read the matching incident and confirm
where the service runs before choosing a repair. A successful probe verifies
the endpoint behavior it measured. If no current runtime can be verified,
record the missing observation and continue read-only inventory.

