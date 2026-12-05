// Optimus measure for browser_plane.live_browser_unready (idp#9315): reads the deployed plane's
// /healthz and prints 1 unless it answers 200 with checks.browserOk true. No answer is 1: an
// unreachable plane is not a ready one.
const url = process.env.PLANE_URL ?? "https://browser-plane.meridianlabs.cloud";
let unready = 1;
try {
  const r = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(20_000) });
  const body = await r.json();
  unready = r.status === 200 && body?.checks?.browserOk === true ? 0 : 1;
} catch {
  unready = 1;
}
console.log(`optimus.browser_plane.live_browser_unready=${unready}`);
