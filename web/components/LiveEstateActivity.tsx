"use client";

import { useEffect, useState } from "react";

type PlaneStatus = "operational" | "unavailable";
type OverallStatus = "checking" | "operational" | "degraded" | "unavailable";

interface PlaneReading {
  id: string;
  label: string;
  status: PlaneStatus;
  latency_ms: number | null;
}

interface TempoReading {
  surfaces_monitored: number | null;
  critical_surfaces: number | null;
  events_observed: number | null;
  router_roles: number | null;
  predicates_passed: number | null;
  predicates_total: number | null;
}

interface HeartbeatPayload {
  schema: string;
  status: "operational" | "degraded" | "unavailable";
  planes_up: number;
  planes_total: number;
  avg_latency_ms: number | null;
  pulse_bpm: number;
  observed_at: string;
  heartbeat_url: string | null;
  tempo?: TempoReading;
  planes: PlaneReading[];
}

const DEFAULT_PLANES: PlaneReading[] = [
  { id: "pulse", label: "Estate Pulse", status: "unavailable", latency_ms: null },
  { id: "router", label: "Model Router", status: "unavailable", latency_ms: null },
  { id: "delivery", label: "Delivery Engine", status: "unavailable", latency_ms: null },
];

const EMPTY_TEMPO: TempoReading = {
  surfaces_monitored: null,
  critical_surfaces: null,
  events_observed: null,
  router_roles: null,
  predicates_passed: null,
  predicates_total: null,
};

const NODE_COORDS = [0.2, 2.25, 4.35];

function project(u: number, v: number): [number, number] {
  const radius = 1.62 + 0.58 * Math.cos(v);
  const x = radius * Math.cos(u);
  const y = radius * Math.sin(u);
  const z = 0.58 * Math.sin(v);
  return [300 + 104 * (0.88 * x - 0.48 * y), 222 + 104 * (0.28 * x + 0.51 * y - 0.81 * z)];
}

function curve(fixed: number, along: boolean): string {
  return Array.from({ length: 97 }, (_, i) => {
    const t = (i * Math.PI * 2) / 96;
    const [x, y] = along ? project(t, fixed) : project(fixed, t);
    return (i ? "L" : "M") + x.toFixed(2) + " " + y.toFixed(2);
  }).join(" ");
}

const U_PATHS = Array.from({ length: 24 }, (_, i) => ({
  key: "u" + i,
  d: curve((i * Math.PI) / 12, true),
  opacity: i % 4 === 0 ? 0.85 : 0.38,
}));

const V_PATHS = Array.from({ length: 44 }, (_, i) => ({
  key: "v" + i,
  d: curve((i * Math.PI) / 22, false),
  opacity: i % 11 === 0 ? 0.88 : 0.34,
}));

// Four primary toroidal flow streams carrying real estate data packets when the tempo feed is live.
const FLOW_STREAMS = [
  { id: "mi-flow-0", d: curve(0, true), durBase: 4.8, delay: "0s", tone: "live" },
  { id: "mi-flow-1", d: curve(Math.PI / 2, true), durBase: 5.6, delay: "-1.8s", tone: "gold" },
  { id: "mi-flow-2", d: curve(Math.PI, true), durBase: 6.2, delay: "-3.1s", tone: "live" },
  { id: "mi-flow-3", d: curve((3 * Math.PI) / 2, true), durBase: 5.1, delay: "-0.9s", tone: "gold" },
];

const ECG_PATH =
  "M 52 418 L 138 418 L 154 418 L 164 404 L 174 430 L 186 382 L 198 442 L 210 412 L 222 418 " +
  "L 310 418 L 326 418 L 336 406 L 346 428 L 358 386 L 370 438 L 382 414 L 394 418 L 548 418";

function formatUtcTime(iso: string | null): string {
  if (!iso) return "—";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "—";
  return dt.toISOString().slice(11, 19) + " UTC";
}

export function LiveEstateActivity({ initialHeartbeatHref }: { initialHeartbeatHref: string | null }) {
  const [status, setStatus] = useState<OverallStatus>("checking");
  const [planes, setPlanes] = useState<PlaneReading[]>(DEFAULT_PLANES);
  const [tempo, setTempo] = useState<TempoReading>(EMPTY_TEMPO);
  const [planesUp, setPlanesUp] = useState<number | null>(null);
  const [planesTotal, setPlanesTotal] = useState<number>(3);
  const [avgLatency, setAvgLatency] = useState<number | null>(null);
  const [pulseBpm, setPulseBpm] = useState<number>(0);
  const [observedAt, setObservedAt] = useState<string | null>(null);
  const [heartbeatUrl, setHeartbeatUrl] = useState<string | null>(initialHeartbeatHref);
  const [reducedMotion, setReducedMotion] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window !== "undefined" && window.matchMedia) {
      setReducedMotion(window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    }
    let cancelled = false;
    let controller: AbortController | null = null;

    const refresh = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      controller?.abort();
      controller = new AbortController();
      try {
        const res = await fetch("/api/heartbeat", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) throw new Error("heartbeat_http_" + res.status);
        const data = (await res.json()) as HeartbeatPayload;
        if (cancelled || data?.schema !== "meridian.public-heartbeat.v1") return;
        setStatus(data.status);
        setPlanes(Array.isArray(data.planes) && data.planes.length ? data.planes : DEFAULT_PLANES);
        setTempo(data.tempo ?? EMPTY_TEMPO);
        setPlanesUp(typeof data.planes_up === "number" ? data.planes_up : 0);
        setPlanesTotal(typeof data.planes_total === "number" ? data.planes_total : 3);
        setAvgLatency(typeof data.avg_latency_ms === "number" ? data.avg_latency_ms : null);
        setPulseBpm(typeof data.pulse_bpm === "number" ? data.pulse_bpm : 0);
        setObservedAt(typeof data.observed_at === "string" ? data.observed_at : null);
        if (typeof data.heartbeat_url === "string" && data.heartbeat_url.startsWith("https://")) {
          setHeartbeatUrl(data.heartbeat_url);
        }
      } catch {
        if (!cancelled) setStatus("unavailable");
      }
    };

    void refresh();
    const timer = window.setInterval(() => {
      void refresh();
    }, 20_000);
    const onVisibility = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const isFlowing = (status === "operational" || status === "degraded") && !reducedMotion;
  const speedFactor = pulseBpm > 0 ? Math.max(0.75, Math.min(1.4, 72 / pulseBpm)) : 1.4;
  const pulseDuration = pulseBpm > 0 ? `${Math.max(0.85, 60 / pulseBpm).toFixed(2)}s` : "3.2s";

  const statusLabel =
    status === "operational"
      ? "LIVE ESTATE FLOW"
      : status === "degraded"
        ? "PARTIAL TEMPO FLOW"
        : status === "checking"
          ? "CONNECTING TO TEMPO"
          : "TELEMETRY PAUSED";

  const summaryReadout =
    status === "checking"
      ? "Syncing live estate tempo"
      : planesUp !== null
        ? `${planesUp}/${planesTotal} planes · ${tempo.surfaces_monitored ?? "—"} surfaces · ${avgLatency !== null ? `${avgLatency} ms` : "offline"}`
        : "Heartbeat unavailable";

  return (
    <figure
      className={`mi-study mi-study-live mi-study-${status}`}
      aria-labelledby="mi-study-caption"
      style={{ ["--mi-pulse-period" as string]: pulseDuration }}
    >
      <div className="mi-study-head">
        <span className="mi-study-status">
          <i className={`mi-heartbeat-dot mi-heartbeat-dot-${status}`} aria-hidden="true" />
          <span>{statusLabel}</span>
        </span>
        {heartbeatUrl ? (
          <a
            href={heartbeatUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mi-study-link"
          >
            Estate Heartbeat <span aria-hidden="true">↗</span>
          </a>
        ) : (
          <span>TEMPO HEARTBEAT</span>
        )}
      </div>

      <svg
        viewBox="0 0 600 470"
        role="img"
        aria-label={`Live Meridian estate data flow synchronized to tempo heartbeat: ${summaryReadout}`}
      >
        <defs>
          <linearGradient id="mi-study-metal" x1="0" y1="0" x2="1" y2="1">
            <stop stopColor="var(--mi-c-098)" />
            <stop offset=".48" stopColor="var(--mi-c-099)" />
            <stop offset="1" stopColor="var(--mi-c-100)" />
          </linearGradient>
          <radialGradient id="mi-study-halo">
            <stop stopColor="var(--mi-c-101)" stopOpacity=".85" />
            <stop offset="1" stopColor="var(--mi-c-102)" stopOpacity="0" />
          </radialGradient>
          <pattern id="mi-study-grid" width="30" height="30" patternUnits="userSpaceOnUse">
            <path d="M30 0H0V30" fill="none" stroke="var(--mi-c-103)" strokeOpacity=".08" />
          </pattern>
        </defs>

        <rect x="0" y="0" width="600" height="470" fill="url(#mi-study-grid)" />
        <ellipse cx="300" cy="222" rx="285" ry="205" fill="url(#mi-study-halo)" />

        <g fill="none" stroke="var(--mi-c-104)" strokeOpacity=".22">
          <circle cx="300" cy="222" r="198" strokeDasharray="2 7" className="mi-study-ring" />
          <path d="M42 222H558M300 22V412" />
          <ellipse cx="300" cy="222" rx="254" ry="142" transform="rotate(-18 300 222)" />
        </g>

        <g fill="none" stroke="url(#mi-study-metal)" strokeWidth=".95">
          {U_PATHS.map((p) => (
            <path key={p.key} d={p.d} opacity={p.opacity} />
          ))}
          {V_PATHS.map((p) => (
            <path key={p.key} d={p.d} opacity={p.opacity} />
          ))}
        </g>

        {/* Live data-flow streams along the toroidal meridians driven by real tempo heartbeat */}
        <g fill="none">
          {FLOW_STREAMS.map((stream) => (
            <path
              key={stream.id}
              id={stream.id}
              d={stream.d}
              className={
                isFlowing
                  ? `mi-flow-track mi-flow-track-${stream.tone}`
                  : "mi-flow-track mi-flow-track-idle"
              }
            />
          ))}
        </g>

        {isFlowing && (
          <g>
            {FLOW_STREAMS.map((stream, i) => (
              <g key={"pkt-" + stream.id}>
                <circle r="4" className={`mi-flow-packet mi-flow-packet-${stream.tone}`}>
                  <animateMotion
                    dur={`${(stream.durBase * speedFactor).toFixed(2)}s`}
                    begin={stream.delay}
                    repeatCount="indefinite"
                  >
                    <mpath href={`#${stream.id}`} />
                  </animateMotion>
                </circle>
                <circle r="2.4" className={`mi-flow-packet mi-flow-packet-${stream.tone}`} opacity="0.7">
                  <animateMotion
                    dur={`${(stream.durBase * speedFactor).toFixed(2)}s`}
                    begin={`${-(i * 1.4 + 2.1)}s`}
                    repeatCount="indefinite"
                  >
                    <mpath href={`#${stream.id}`} />
                  </animateMotion>
                </circle>
              </g>
            ))}
          </g>
        )}

        <g className="mi-study-pulse-group">
          <circle cx="300" cy="222" r="26" className="mi-study-pulse-wave" />
          <circle cx="300" cy="222" r="12" className="mi-study-pulse-core" />
        </g>

        <g>
          {planes.slice(0, 3).map((plane, idx) => {
            const [x, y] = project(NODE_COORDS[idx] ?? 0, 0);
            const live = plane.status === "operational";
            return (
              <g key={plane.id} className={live ? "mi-study-node-live" : "mi-study-node-idle"}>
                <circle cx={x} cy={y} r="14" fill="none" className="mi-study-node-halo" />
                <circle cx={x} cy={y} r="4.8" className="mi-study-node-dot" />
              </g>
            );
          })}
        </g>

        {/* Tempo heartbeat ECG oscilloscope line */}
        <g fill="none">
          <path d={ECG_PATH} className="mi-ecg-base" />
          <path d={ECG_PATH} className={isFlowing ? "mi-ecg-trace mi-ecg-active" : "mi-ecg-trace"} />
        </g>

        <g stroke="var(--mi-c-105)" strokeWidth="1" fill="none">
          <path d="M88 110H44V64M512 330H556V374" />
        </g>

        <g className="mi-study-annotation">
          <text x="44" y="52">
            {tempo.surfaces_monitored !== null
              ? `${tempo.surfaces_monitored} SURFACES · ${tempo.critical_surfaces ?? "—"} CRITICAL`
              : "LIVE TEMPO FLOW"}
          </text>
          <text x="556" y="392" textAnchor="end">
            {pulseBpm > 0
              ? `${pulseBpm} BPM · ${tempo.events_observed ?? "—"} EVENTS`
              : statusLabel}
          </text>
          <text x="300" y="458" textAnchor="middle">
            {observedAt
              ? `TEMPO SYNC ${formatUtcTime(observedAt)}${tempo.router_roles ? ` · ${tempo.router_roles} ROUTER ROLES` : ""}`
              : "SYNCHRONIZING WITH ESTATE HEARTBEAT"}
          </text>
        </g>
      </svg>

      <div className="mi-study-telemetry" aria-live="polite">
        {planes.map((plane) => (
          <div key={plane.id} className="mi-study-plane">
            <span className="mi-study-plane-name">
              <i
                className={`mi-heartbeat-dot mi-heartbeat-dot-${status === "checking" ? "checking" : plane.status}`}
                aria-hidden="true"
              />
              {plane.label}
            </span>
            <span className="mi-study-plane-metric">
              {status === "checking"
                ? "—"
                : plane.status === "operational" && plane.latency_ms !== null
                  ? `${plane.latency_ms} ms`
                  : "offline"}
            </span>
          </div>
        ))}
      </div>

      <figcaption id="mi-study-caption">
        <span>{summaryReadout}</span>
        {heartbeatUrl ? (
          <a
            href={heartbeatUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mi-study-link"
          >
            Open Estate Heartbeat <span aria-hidden="true">↗</span>
          </a>
        ) : (
          <span>Tempo heartbeat feed</span>
        )}
      </figcaption>
    </figure>
  );
}
