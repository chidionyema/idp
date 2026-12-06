"""The lane registry holds facts, and one observation is a fact (CP1).

WHAT THIS GRADES. `platform/llm/lane_registry.py` claims: error classes are facts, not
counts — ONE 402 transitions a lane to dead:credit; a 429 with a reset schedules
recovery at that reset, not after three more failed user requests; a success (real or
probe) heals it; the registry may never fail a request (LAW 38); probes are cadenced by
state and suppressed by fresh traffic.

THE CLAIM IT IS NOT MAKING: that this lowers the bill or saves latency. Those are
effects, measurable only from the router log after this lands (spec §4). What is
checkable here is the mechanism: the facts are held, transitioned once, persisted
atomically, and reloaded.

CALLED THE WAY LITELLM CALLS IT: async_log_success_event(kwargs, response_obj, start_time,
end_time) and async_log_failure_event(...), signatures from
litellm/integrations/custom_logger.py in the installed 1.98.0.
"""

import asyncio
import datetime as dt
import importlib.util
import json
import pathlib
import sys

import pytest

MODULE = (
    pathlib.Path(__file__).resolve().parents[1]
    / "platform"
    / "llm"
    / "lane_registry.py"
)

# Hermetic model_list: the deployments the tests observe, plus one non-chat lane
# (the reconcile tests square loaded state against THIS, never the laptop's real config).
CONFIG_YAML = """
model_list:
  - model_name: moonshot
    litellm_params:
      model: moonshot/kimi-k3
      api_key: os.environ/NO_SUCH_KEY
  - model_name: groq
    litellm_params:
      model: groq/llama-3.3-70b-versatile
      api_key: os.environ/NO_SUCH_KEY
  - model_name: tts
    litellm_params:
      model: groq/canopylabs/orpheus-v1-english
      api_key: os.environ/NO_SUCH_KEY
    model_info:
      mode: audio_speech
  - model_name: voice-asr
    litellm_params:
      model: groq/whisper-large-v3-turbo
      api_key: os.environ/NO_SUCH_KEY
    model_info:
      mode: audio_transcription
"""


def _load():
    spec = importlib.util.spec_from_file_location("lane_registry", MODULE)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["lane_registry"] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture()
def mod(tmp_path, monkeypatch):
    monkeypatch.setenv("ESTATE_ROUTER_STATE_DIR", str(tmp_path / "router"))
    monkeypatch.setenv("ESTATE_ROUTER_PROBES", "0")
    cfg = tmp_path / "config.yaml"
    cfg.write_text(CONFIG_YAML)
    monkeypatch.setenv("ESTATE_ROUTER_CONFIG", str(cfg))
    return _load()


def _registry(m):
    return m.LaneRegistry()


def _kwargs(deployment: str) -> dict:
    """The kwargs shape LiteLLM passes the log hooks."""
    return {
        "model": deployment,
        "litellm_params": {"metadata": {"deployment": deployment}},
        "model_info": {"id": deployment},
    }


class _Resp:
    def __init__(self, status=None, message=""):
        self.status_code = status
        self.message = message
        self.headers = {}


def _log_success(m, reg, dep, ms=120.0):
    asyncio.run(
        reg.async_log_success_event(
            _kwargs(dep), _Resp(), dt.datetime.now(), dt.datetime.now()
        )
    ) or None


# ------------------------------------------------------------------- error classes


@pytest.mark.parametrize(
    "status,text,state,reason",
    [
        (402, "insufficient balance", "dead", "credit"),
        (None, "Account is suspended", "dead", "credit"),
        (401, "invalid api key", "dead", "auth"),
        (403, "forbidden", "dead", "auth"),
        (429, "rate limit exceeded", "exhausted", "rate"),
        (None, "request timed out", "degraded", "timeout"),
        (500, "internal", "degraded", "server"),
    ],
)
def test_error_class_is_a_fact_after_one_observation(mod, status, text, state, reason):
    reg = _registry(mod)
    reg.observe_failure("moonshot/kimi-k3", status, text)
    lane = reg._lanes["moonshot/kimi-k3"]
    assert lane["state"] == state
    assert lane["reason"] == reason


@pytest.mark.parametrize("status", [400, 404, 413, 415, 422])
def test_caller_errors_never_touch_lane_health(mod, status):
    """A wrong model name (404) is the caller's mistake, not the lane's (measured on the
    :4010 canary: wrong-model 404s were landing as degraded)."""
    reg = _registry(mod)
    reg.observe_success("groq/llama-3.3-70b-versatile", 120.0)
    reg.observe_failure("groq/llama-3.3-70b-versatile", status, "no such model")
    assert reg.state("groq/llama-3.3-70b-versatile") == "ready"


def test_router_model_not_found_never_touches_lane_health(mod):
    """The router's own 'model group does not exist' carries no HTTP status; before the
    text rule it landed as degraded (measured on the :4010 canary 2026-10-02)."""
    reg = _registry(mod)
    reg.observe_success("groq/llama-3.3-70b-versatile", 120.0)
    reg.observe_failure(
        "groq/llama-3.3-70b-versatile", None, "model group does not exist"
    )
    assert reg.state("groq/llama-3.3-70b-versatile") == "ready"


def test_one_observation_is_enough_no_three_strikes(mod):
    """The measured defect: three real user requests burned on a fact already known."""
    reg = _registry(mod)
    reg.observe_failure("moonshot/kimi-k3", 402, "insufficient balance")
    assert reg.servable("moonshot/kimi-k3") is False


def test_429_with_retry_after_schedules_recovery(mod):
    reg = _registry(mod)
    reg.observe_failure("groq/llama", 429, "rate limit", headers={"retry-after": "30"})
    lane = reg._lanes["groq/llama"]
    assert lane["state"] == "exhausted"
    assert lane["reset_at"] is not None and lane["reset_at"] > 0


# ------------------------------------------------------------------------ healing


def test_success_heals_a_dead_lane(mod, tmp_path):
    reg = _registry(mod)
    reg.observe_failure("moonshot/kimi-k3", 402, "insufficient balance")
    assert not reg.servable("moonshot/kimi-k3")
    reg.observe_success("moonshot/kimi-k3", 250.0)
    assert reg.servable("moonshot/kimi-k3")
    # the transition is journalled: /fleet reads it
    rows = (tmp_path / "router" / "lanes.jsonl").read_text().strip().splitlines()
    events = [json.loads(r) for r in rows]
    assert any(e["event"] == "transition" and e["to"] == "ready" for e in events)


def test_hook_payload_shape_from_litellm(mod):
    """The failure hook reads the deployment from metadata/model_info, the status from
    the exception, exactly as LiteLLM 1.98.0 passes them."""
    reg = _registry(mod)

    class _Exc:
        status_code = 402
        message = "insufficient balance"

        def __str__(self):
            return "insufficient balance"

    asyncio.run(
        reg.async_log_failure_event(
            _kwargs("moonshot/kimi-k3"), _Exc(), dt.datetime.now(), dt.datetime.now()
        )
    )
    assert reg.state("moonshot/kimi-k3") == "dead"


# --------------------------------------------------------------------- LAW 38


def test_the_registry_never_fails_a_request(mod, monkeypatch, tmp_path):
    """Unwritable state dir, garbage kwargs: every hook returns, none raises."""
    blocker = tmp_path / "blocker"
    blocker.write_text("i am a file")
    monkeypatch.setenv("ESTATE_ROUTER_STATE_DIR", str(blocker / "router"))
    reg = _registry(mod)
    reg.observe_failure("groq/llama", 429, "rate limit")  # persist fails, no raise
    reg.observe_success("groq/llama", 100.0)
    asyncio.run(reg.async_log_failure_event({"model": None}, None, None, None))
    asyncio.run(reg.async_log_success_event({"litellm_params": {}}, None, None, None))


# ------------------------------------------------------------------- probe cadence


def test_probe_cadence_by_state(mod):
    reg = _registry(mod)
    now = 1000.0

    def lane(dep, state, last_obs, last_probe, reset_at=None):
        reg._lanes[dep] = mod._blank(dep)
        reg._lanes[dep].update(
            state=state,
            last_observation=last_obs,
            last_probe=last_probe,
            reset_at=reset_at,
        )

    lane("a/fresh", "ready", now - 10, 0)  # fresh traffic: never probed
    lane("b/idle", "ready", now - 61, 0)  # idle: 60s cadence
    lane("c/dead", "dead", now - 120, 0)  # dead: 10min cadence
    lane("d/wait", "exhausted", now - 120, 0, reset_at=now + 60)  # before reset: no
    lane("e/after", "exhausted", now - 120, 0, reset_at=now - 1)  # reset passed: yes

    assert reg.probe_due("a/fresh", now) is False
    assert reg.probe_due("b/idle", now) is True
    assert reg.probe_due("c/dead", now) is False
    assert reg.probe_due("c/dead", now + 601) is True
    assert reg.probe_due("d/wait", now) is False
    assert reg.probe_due("e/after", now) is True


# ------------------------------------------------------------------ persistence


def test_snapshot_persists_and_reloads(mod):
    reg = _registry(mod)
    reg.observe_failure("moonshot/kimi-k3", 402, "insufficient balance")
    fresh = _registry(mod)  # same state dir: the fact survives
    assert fresh.state("moonshot/kimi-k3") == "dead"
    snap = fresh.snapshot()
    assert any(l["deployment"] == "moonshot/kimi-k3" for l in snap["lanes"])


# ------------------------------------- measured live defects, 2026-10-02 (fix lane)


def test_unresolved_failure_is_never_attributed(mod):
    """A model-group miss carries no deployment metadata: the requested name is not a
    lane, and must not grow a ghost record (measured on the live router: 'gemini' and
    'cheap' sat dead:auth with no params and no healing path, pure noise)."""
    reg = _registry(mod)
    kwargs = {"model": "brand-new-alias", "litellm_params": {}}
    asyncio.run(
        reg.async_log_failure_event(kwargs, None, dt.datetime.now(), dt.datetime.now())
    )
    assert "brand-new-alias" not in reg._lanes


def test_alias_named_failure_is_not_a_lane_fact(mod):
    """The same failure whose bare model IS an alias ('groq'): aliases are not
    deployments; only a name present in the staged model_list counts."""
    reg = _registry(mod)
    kwargs = {"model": "groq", "litellm_params": {}}
    asyncio.run(
        reg.async_log_failure_event(
            kwargs,
            _Resp(status=401, message="bad key"),
            dt.datetime.now(),
            dt.datetime.now(),
        )
    )
    assert "groq" not in reg._lanes


def test_probe_params_skip_non_chat_modes(mod):
    """A completion-shaped probe cannot grade audio_speech: the TTS lane is
    real-traffic-only (the chat-probe era is what killed voice-tts for good)."""
    params = _registry(mod)._deployment_params()
    assert "groq/canopylabs/orpheus-v1-english" not in params
    assert params["moonshot/kimi-k3"]["model"] == "moonshot/kimi-k3"


def test_load_reconciles_ghost_and_probe_era_deaths(mod, tmp_path):
    """Boot-window state squares with the config actually staged: ghosts drop, a
    non-chat lane stuck dead OR exhausted-no-reset heals (real traffic re-condemns in
    one observation if it is truly out — the measured orpheus shape), a chat lane's
    death is real evidence."""
    d = tmp_path / "router"
    d.mkdir(parents=True)
    (d / "lanes.json").write_text(
        json.dumps(
            {
                "lanes": [
                    {
                        "deployment": "gemini",
                        "state": "dead",
                        "reason": "auth",
                        "since": 1,
                        "last_observation": 1,
                        "last_probe": 0,
                    },
                    {
                        "deployment": "groq/canopylabs/orpheus-v1-english",
                        "state": "exhausted",
                        "reason": "rate",
                        "reset_at": None,
                        "since": 1,
                        "last_observation": 1,
                        "last_probe": 0,
                    },
                    {
                        "deployment": "groq/whisper-large-v3-turbo",
                        "state": "dead",
                        "reason": "credit",
                        "since": 1,
                        "last_observation": 1,
                        "last_probe": 0,
                    },
                    {
                        "deployment": "moonshot/kimi-k3",
                        "state": "dead",
                        "reason": "credit",
                        "since": 1,
                        "last_observation": 1,
                        "last_probe": 0,
                    },
                ]
            }
        )
    )
    reg = _registry(mod)
    assert "gemini" not in reg._lanes  # ghost: dropped
    # the measured orpheus shape (exhausted, rate, no reset) and a dead non-chat lane
    # both heal: real traffic is their only observer now
    assert reg.state("groq/canopylabs/orpheus-v1-english") == "ready"
    assert reg.state("groq/whisper-large-v3-turbo") == "ready"
    assert reg.state("moonshot/kimi-k3") == "dead"  # chat death is evidence, kept


def test_a_probe_success_passes_the_cost_routing_handler_cleanly(mod, monkeypatch):
    """The router runs cost-based-routing; its success handler crashed on every probe because a
    direct acompletion carries model_info=None (2,244 tracebacks on 2026-10-10)."""
    litellm = pytest.importorskip("litellm")
    from litellm.router_strategy.lowest_cost import LowestCostLoggingHandler

    seen = {}

    async def fake_acompletion(**kwargs):
        seen.update(kwargs)
        return {"choices": []}

    monkeypatch.setattr(litellm, "acompletion", fake_acompletion)
    reg = _registry(mod)
    asyncio.run(reg._probe_one("groq/llama", {"model": "groq/llama", "api_key": "k"}))

    # The kwargs LiteLLM hands its success callbacks for a direct call: litellm_params carries
    # whatever model_info the caller passed, and metadata is never None.
    handler = LowestCostLoggingHandler(router_cache=litellm.DualCache())
    logged = []
    monkeypatch.setattr(
        "litellm.router_strategy.lowest_cost.verbose_logger.exception",
        lambda *a, **k: logged.append(a),
    )
    kwargs = {
        "litellm_params": {
            "metadata": {"hidden_params": {}},
            "model_info": seen.get("model_info"),
        }
    }
    asyncio.run(handler.async_log_success_event(kwargs, None, None, None))
    assert logged == []


# ------------------------------------- credit outranks rate, and a quota is not a blip

# The payload Gemini returns for an account with no money left: a 402 credit error inside a
# 500, which ALSO carries RESOURCE_EXHAUSTED. Copied from
# ~/.estate/router/lanes.jsonl, 2026-10-12 (gemini/gemini-2.5-flash).
GEMINI_EMPTY = (
    'litellm.APIConnectionError: GeminiException - {\n  "error": {\n    "code": 402,\n'
    '    "message": "Your prepayment credits are depleted. Please go to AI Studio",\n'
    '    "status": "RESOURCE_EXHAUSTED"\n  }\n}'
)


def test_a_depleted_balance_is_credit_even_though_the_vendor_says_resource_exhausted(
    mod,
):
    """Measured 2026-10-12. Gemini answers a call on an empty account with a 500 whose body is
    `"code": 402, "message": "Your prepayment credits are depleted"` -- and which also carries
    `"status": "RESOURCE_EXHAUSTED"`. The rate test matched that string first, so
    gemini/gemini-2.5-flash classified as EXHAUSTED/rate: a state whose reset_at is None and
    whose probe cadence is 30 s. A lane that is out of money was therefore probed every 30 s
    (584 probes in 6 h, 579 of them failed) where DEAD/credit would have waited 600 s. Nothing
    about an empty balance is transient and nothing about it recovers by waiting, so it is the
    stronger fact and must be read first."""
    assert mod.classify_failure(500, GEMINI_EMPTY) == ("dead", "credit")

    reg = _registry(mod)
    reg.observe_failure("moonshot/kimi-k3", 500, GEMINI_EMPTY)
    assert reg.state("moonshot/kimi-k3") == "dead"
    assert reg._lanes["moonshot/kimi-k3"]["reason"] == "credit"


def test_a_plain_rate_limit_is_still_exhausted(mod):
    """The other half of the ordering: a real 429 with no credit signal must not be read as a
    dead lane, which would quarantine a lane that recovers on its own."""
    assert mod.classify_failure(429, "Rate limit reached on requests per day") == (
        "exhausted",
        "rate",
    )
    assert mod.classify_failure(None, "resource_exhausted: quota") == (
        "exhausted",
        "rate",
    )


def test_one_success_does_not_clear_a_daily_quota(mod):
    """Measured 2026-10-12. openai/openai/gpt-oss-120b is on a DAILY request quota: it failed
    194 of 200 probes with `Rate limit reached ... on requests per d[ay]` and named no reset,
    yet every real call that squeezed through promoted it straight back to ready -- the old code
    called `_transition(READY)` on any success while EXHAUSTED. The router therefore kept serving
    it real traffic at p50 8,998 ms. A success proves the lane answers; it does not prove the
    window rolled. With no reset named, only the probe brings this lane back."""
    dep = "groq/llama-3.3-70b-versatile"
    reg = _registry(mod)
    reg.observe_failure(dep, 429, "Rate limit reached for model on requests per day")
    assert reg.state(dep) == "exhausted"
    assert reg._lanes[dep].get("reset_at") is None

    for _ in range(5):
        reg.observe_success(dep, 120.0)

    assert reg.state(dep) == "exhausted"


def test_a_dated_exhaustion_heals_once_the_reset_it_named_has_passed(mod):
    """The lane the vendor put a clock on: after the reset it named, a real call is the
    strongest probe again and heals it."""
    dep = "groq/llama-3.3-70b-versatile"
    reg = _registry(mod)
    reg.observe_failure(dep, 429, "rate limit reached")
    reg._lanes[dep]["reset_at"] = 1.0  # a reset that has long since passed
    reg.observe_success(dep, 120.0)
    assert reg.state(dep) == "ready"


def test_one_success_still_clears_a_dead_lane(mod):
    """DEAD is credit or auth, and an answered call disproves both outright -- the
    credit-came-back path, which this change must not break."""
    reg = _registry(mod)
    reg.observe_failure("moonshot/kimi-k3", 402, "insufficient balance")
    assert reg.state("moonshot/kimi-k3") == "dead"
    reg.observe_success("moonshot/kimi-k3", 120.0)
    assert reg.state("moonshot/kimi-k3") == "ready"


# ------------------------------------------------- the forecast sees the vendor's numbers


class _HiddenResp:
    """A LiteLLM 1.98 ModelResponse: vendor headers in _hidden_params, `llm_provider-` prefixed."""

    def __init__(self, remaining, reset="30"):
        self._hidden_params = {
            "additional_headers": {
                "llm_provider-x-ratelimit-remaining-requests": str(remaining),
                "llm_provider-x-ratelimit-reset-requests": reset,
            }
        }


def test_remaining_quota_is_read_where_litellm_puts_it(mod):
    """Measured 2026-10-29: 298,231 observations, not one remaining-quota number -- the
    registry read only `.headers`, and LiteLLM 1.98 forwards the vendor's headers in
    `_hidden_params["additional_headers"]`. The forecast had never had an input."""
    hdrs = mod._hdrs_of(_HiddenResp(512))
    assert hdrs["x-ratelimit-remaining-requests"] == "512"


def test_a_lane_is_condemned_before_its_429(mod):
    """The vendor says 3 requests are left: no user request is sent to find out."""
    dep = "groq/llama-3.3-70b-versatile"
    reg = _registry(mod)
    reg.observe_success(dep, 120.0, mod._hdrs_of(_HiddenResp(3)))
    assert reg.state(dep) == "exhausted"
    assert reg._lanes[dep]["reason"] == "headroom"
    assert not reg.servable(dep)


def test_a_sliding_daily_window_is_not_readmitted_by_one_request(mod):
    """Measured 2026-10-29: Groq's daily quota readmitted 370 times in a day, a median 33 s
    after exhausting. The reset it named passed, one request squeezed through, the lane went
    back to ready, and the next user got the 429. Room, not a clock, readmits."""
    dep = "groq/llama-3.3-70b-versatile"
    reg = _registry(mod)
    reg.observe_failure(dep, 429, "Rate limit reached on requests per day (RPD)")
    reg._lanes[dep]["reset_at"] = (
        1.0  # the short reset the sliding window named, passed
    )
    reg.observe_success(dep, 120.0, mod._hdrs_of(_HiddenResp(1)))
    assert reg.state(dep) == "exhausted"


def test_headroom_readmits(mod):
    """With room again, the lane rejoins -- and its wait is forgotten."""
    dep = "groq/llama-3.3-70b-versatile"
    reg = _registry(mod)
    reg.observe_success(dep, 120.0, mod._hdrs_of(_HiddenResp(3)))
    assert reg.state(dep) == "exhausted"
    reg._lanes[dep]["reset_at"] = 1.0
    reg.observe_success(dep, 120.0, mod._hdrs_of(_HiddenResp(800)))
    assert reg.state(dep) == "ready"
    assert reg._lanes[dep]["headroom_wait_s"] == 0


def test_a_groq_reset_duration_is_read(mod):
    """Measured 2026-10-29, a real Groq answer: `x-ratelimit-reset-requests: 24h0m0s`. float()
    refused it, so the reset was dropped and the hold fell back to a guess."""
    now = 1000.0
    assert (
        mod._reset_epoch({"x-ratelimit-reset-requests": "24h0m0s"}, now) == now + 86400
    )
    assert (
        mod._reset_epoch({"x-ratelimit-reset-requests": "1m26.5s"}, now) == now + 86.5
    )
    assert mod._go_duration_s("547ms") == 0.547
    assert mod._go_duration_s("soon") is None


def test_a_200_that_says_zero_left_condemns_until_the_vendor_reset(mod):
    """The exact answer Groq gave on 2026-10-29: HTTP 200, remaining-requests 0, reset 24h0m0s.
    It is the request that 'squeezed through' -- it must hold the lane for the vendor's day."""
    dep = "groq/llama-3.3-70b-versatile"
    reg = _registry(mod)
    hdrs = {
        "x-ratelimit-remaining-requests": "0",
        "x-ratelimit-limit-requests": "1000",
        "x-ratelimit-reset-requests": "24h0m0s",
    }
    reg.observe_success(dep, 120.0, hdrs)
    assert reg.state(dep) == "exhausted"
    assert reg._lanes[dep]["reset_at"] > __import__("time").time() + 86000


def test_request_quota_learning_is_wired_to_passive_observations(mod, monkeypatch):
    reg = _registry(mod)
    dep = "groq/llama-3.3-70b-versatile"
    clock = [1000.0]
    monkeypatch.setattr(mod.time, "time", lambda: clock[0])
    for i in range(13):
        clock[0] = 1000.0 + i * 5
        reg.observe_success(dep, 120, {
            "x-ratelimit-remaining-requests": str(100 - 2 * i),
            "x-ratelimit-reset-requests": str(2000 - clock[0]),
        })
    lane = reg._lanes[dep]
    assert lane["request_quota_prediction"]["state"] == "validated_trend"
    assert lane["request_quota_prediction"]["exhausts_at"] == 1250
    assert reg.state(dep) == mod.READY
    clock[0] += 5
    reg.observe_success(dep, 120, {"x-ratelimit-remaining-tokens": "500"})
    assert lane["request_quota_prediction"]["state"] == "unknown"


def test_request_quota_model_abstains_on_refill_reset_invalid_or_flat_data(mod):
    samples = [[i * 5, 100 - i * 2, 1000] for i in range(12)]
    for remaining, reset in [(100, 1000), (76, 2000), (float("nan"), 1000), (76, 50)]:
        assert mod.learn_request_quota(samples, 60, remaining, reset)[1]["state"] == "unknown"
    flat = [[i * 5, 100, 1000] for i in range(12)]
    assert mod.learn_request_quota(flat, 60, 100, 1000)[1]["state"] == "unknown"
