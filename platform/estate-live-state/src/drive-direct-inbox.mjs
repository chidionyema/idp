// The Drive direct inbox (idp#9260, #8430): the founder drops a MERIDIAN-TASK-V1 packet into the
// Drive folder "Meridian-Direct-Inbox" and the estate drains it, with no courier. Google AI Studio
// `.prompt` files are read as raw media and taken into LightSpeed's verbatim-prompt custody.
// Nothing here is trusted by name: a Drive item counts only when the founder's own Google account
// owns it, a packet submits only when Solomon (at the live gateway) allows its grant for
// lightspeed.submit on its repository, and every outcome is written back as a receipt.
export const DIRECT_INBOX_FOLDER_NAME = "Meridian-Direct-Inbox";
export const AISTUDIO_FOLDER_NAME = "Google AI Studio";
export const MAKERSUITE_PROMPT_MIME = "application/vnd.google-makersuite.prompt";
export const PACKET_SCHEMA = "MERIDIAN-TASK-V1";
export const RECEIPT_SCHEMA = "MERIDIAN-TASK-RECEIPT-V1";
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const MAX_PER_RUN = 50;

export const sha256Hex = async (text) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, "0")).join("");

/** Plain prompt text from a raw alt=media AI Studio `.prompt` (JSON chunks, system instruction); never drops an Untitled build. */
export async function parseMakersuitePromptMedia(fileName, raw) {
  const prompt_sha256 = await sha256Hex(raw);
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { file_name: fileName, prompt_sha256, extracted_text: String(raw).trim(), inferred_title: null }; }
  const chunks = Array.isArray(parsed?.chunkedPrompt?.chunks) ? parsed.chunkedPrompt.chunks : [];
  const user = chunks.filter((c) => c && (!c.role || c.role === "user" || c.role === "system")).map((c) => (typeof c.text === "string" ? c.text.trim() : "")).filter(Boolean);
  const sys = typeof parsed?.systemInstruction?.parts?.[0]?.text === "string" ? parsed.systemInstruction.parts[0].text.trim() : "";
  const extracted_text = [sys, ...user].filter(Boolean).join("\n\n").trim();
  const first = extracted_text.split(/\r?\n/).find((l) => l.trim().length > 6) ?? "";
  return { file_name: fileName, prompt_sha256, extracted_text, inferred_title: /^untitled/i.test(fileName.trim()) && first ? first.slice(0, 72).trim() : null };
}

const ownedBy = (item, email) => (item.owners ?? []).some((o) => String(o?.emailAddress ?? "").toLowerCase() === email.toLowerCase());
const receipt = (task_id, packet_sha256, status, http_status, detail, now) => ({ schema: RECEIPT_SCHEMA, task_id, packet_sha256, status, http_status, detail, processed_at: new Date(now()).toISOString() });
const post = (fetchImpl, url, bearer, body) => fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });

/** Solomon's answer for this grant, tool and repository, from the live gateway. Anything but an explicit allow is a refusal. */
async function solomonAllows(fetchImpl, introspectUrl, grant, tool, repo) {
  let r;
  try { r = await post(fetchImpl, `${introspectUrl}?tool=${encodeURIComponent(tool)}&target=${encodeURIComponent(repo)}`, grant, {}); } catch { return { ok: false, status: 503, detail: "ERR_SOLOMON_UNREACHABLE_FAIL_CLOSED" }; }
  if (r.status !== 200) return { ok: false, status: r.status === 401 ? 401 : 403, detail: "ERR_SOLOMON_REFUSED_DRIVE_PACKET" };
  const j = await r.json().catch(() => null);
  if (j?.active === true && j?.solomon?.allow === true) return { ok: true };
  return { ok: false, status: 403, detail: "ERR_SOLOMON_REFUSED_DRIVE_PACKET" };
}

/**
 * One drain. `drive` is { findFolderByName(name)->id|null, listFolderItems(id)->items, downloadText(id), writeJsonFile(folderId, name, data) }.
 * `custodyGrant` (an mtg1_ grant for lightspeed.custody) is needed only for prompt custody.
 */
export async function drainDirectInbox({ drive, ownerEmail, introspectUrl, submissionsUrl, custodyUrl, custodyGrant, fetchImpl = fetch, now = Date.now }) {
  const inbox = await drive.findFolderByName(DIRECT_INBOX_FOLDER_NAME);
  if (!inbox) return { verdict: "INBOX_NOT_VISIBLE", tasks: [], prompts: [] };
  const items = await drive.listFolderItems(inbox);
  // A receipt filename is not proof of which revision was admitted. Inspect its
  // exact digest and provenance; keep changed or ambiguous packets in custody.
  const receipts = new Map();
  for (const item of items.filter((i) => i.name.endsWith(".receipt.json"))) {
    const rows = receipts.get(item.name) ?? [];
    let data = null;
    if (ownedBy(item, ownerEmail)) {
      try { data = JSON.parse(await drive.downloadText(item.id)); } catch { /* unreadable receipt is not settlement */ }
    }
    rows.push(data);
    receipts.set(item.name, rows);
  }
  const lookup = (name, task, digest) => {
    const rows = receipts.get(name);
    if (!rows) return "NEW";
    if (rows.length !== 1 || rows[0]?.schema !== RECEIPT_SCHEMA ||
        rows[0]?.task_id !== task || rows[0]?.packet_sha256 !== digest) return "CONFLICT";
    return rows[0].status === "SUBMITTED" ? "SUBMITTED" : "RECOVERY_REQUIRED";
  };
  const remember = async (name, data) => {
    await drive.writeJsonFile(inbox, name, data);
    receipts.set(name, [data]);
  };
  const out = { verdict: "OK", tasks: [], prompts: [] };
  let budget = MAX_PER_RUN;

  for (const item of items.filter((i) => i.name.endsWith(".meridian-task.json"))) {
    if (budget <= 0) { out.verdict = "BUDGET_REACHED"; break; }
    const fileTask = item.name.replace(/\.meridian-task\.json$/, "");
    if (!TASK_ID.test(fileTask)) continue;
    const name = `${fileTask}.receipt.json`;
    const finish = async (r) => { await remember(name, r); out.tasks.push(r); };
    if (!ownedBy(item, ownerEmail)) {
      if (!receipts.has(name)) { budget -= 1; await finish(receipt(fileTask, "", "DENIED", 403, "ERR_UNTRUSTED_DRIVE_OWNER", now)); }
      continue;
    }
    const raw = await drive.downloadText(item.id);
    const packet_sha256 = await sha256Hex(raw);
    const prior = lookup(name, fileTask, packet_sha256);
    if (prior === "SUBMITTED") continue;
    if (prior !== "NEW") {
      budget -= 1;
      out.verdict = "RECOVERY_REQUIRED";
      const conflictName = `${fileTask}-${packet_sha256}.recovery.receipt.json`;
      const rec = receipt(fileTask, packet_sha256, "PENDING", 409, prior === "CONFLICT" ? "ERR_RECEIPT_REVISION_CONFLICT" : "ERR_PRIOR_ATTEMPT_REQUIRES_RECONCILIATION", now);
      if (!receipts.has(conflictName)) await remember(conflictName, rec);
      out.tasks.push(rec);
      continue;
    }
    budget -= 1;
    let p = null;
    try { p = JSON.parse(raw); } catch { /* malformed */ }
    if (!p || typeof p !== "object" || Array.isArray(p)) { await finish(receipt(fileTask, packet_sha256, "DENIED", 400, "ERR_MALFORMED_TASK_JSON", now)); continue; }
    const valid = p.schema === PACKET_SCHEMA && p.task_id === fileTask && typeof p.repo === "string" && p.repo.startsWith("chidionyema/") && typeof p.grant === "string" && p.grant.startsWith("mtg1_") && p.tool === "lightspeed.submit" && (p.payload === undefined || (p.payload && typeof p.payload === "object" && !Array.isArray(p.payload)));
    if (!valid) { await finish(receipt(fileTask, packet_sha256, "DENIED", 403, "ERR_INVALID_ENVELOPE_OR_GRANT", now)); continue; }
    const s = await solomonAllows(fetchImpl, introspectUrl, p.grant, "lightspeed.submit", p.repo);
    if (!s.ok) { await finish(receipt(fileTask, packet_sha256, "DENIED", s.status, s.detail, now)); continue; }
    // The packet's own fields come first: nothing in `payload` may overwrite the repository, task or digest Solomon judged.
    const sub = await post(fetchImpl, submissionsUrl, p.grant, { ...(p.payload ?? {}), task_id: p.task_id, repo: p.repo, packet_sha256 });
    await finish(receipt(fileTask, packet_sha256, sub.ok ? "SUBMITTED" : "DENIED", sub.status, sub.ok ? "DISPATCHED_TO_LIGHTSPEED" : "ERR_LIGHTSPEED_SUBMISSION_REFUSED", now));
  }

  const studio = await drive.findFolderByName(AISTUDIO_FOLDER_NAME);
  if (studio && custodyGrant && out.verdict !== "BUDGET_REACHED") {
    for (const item of (await drive.listFolderItems(studio)).filter((i) => i.mimeType === MAKERSUITE_PROMPT_MIME || i.name.endsWith(".prompt"))) {
      if (budget <= 0) { out.verdict = "BUDGET_REACHED"; break; }
      if (!ownedBy(item, ownerEmail)) continue;
      const raw = await drive.downloadText(item.id);
      const sha = await sha256Hex(raw);
      const name = `prompt-${sha.slice(0, 16)}.receipt.json`;
      const prior = lookup(name, `prompt-${sha.slice(0, 16)}`, sha);
      if (prior === "SUBMITTED") continue;
      budget -= 1;
      if (prior !== "NEW") {
        out.verdict = "RECOVERY_REQUIRED";
        const rec = receipt(`prompt-${sha.slice(0, 16)}`, sha, "PENDING", 409, "ERR_PROMPT_RECEIPT_REQUIRES_RECONCILIATION", now);
        const recoveryName = `prompt-${sha}.recovery.receipt.json`;
        if (!receipts.has(recoveryName)) await remember(recoveryName, rec);
        out.prompts.push(rec);
        continue;
      }
      const x = await parseMakersuitePromptMedia(item.name, raw);
      let r;
      if (!x.extracted_text) r = receipt(`prompt-${sha.slice(0, 16)}`, sha, "DENIED", 422, "ERR_EMPTY_PROMPT", now);
      else {
        const c = await post(fetchImpl, custodyUrl, custodyGrant, { prompt_verbatim: x.extracted_text, surface: "aistudio-drive", session_id: String(item.id), instruction_id: `I-aistudio-${sha.slice(0, 16)}` });
        r = receipt(`prompt-${sha.slice(0, 16)}`, sha, c.ok ? "SUBMITTED" : "DENIED", c.status, c.ok ? "CUSTODY_SEALED" : "ERR_CUSTODY_REFUSED", now);
      }
      await remember(name, { ...r, file_name: x.file_name, inferred_title: x.inferred_title });
      out.prompts.push(r);
    }
  }
  return out;
}

// Drive v3 over fetch with the sync's keyless access token (scope drive: the service account reaches only what the founder shared with it).
const API = "https://www.googleapis.com/drive/v3";
export function driveClient(token, fetchImpl = fetch) {
  const auth = { authorization: `Bearer ${token}` };
  const get = async (url) => { const r = await fetchImpl(url, { headers: auth }); if (!r.ok) throw new Error(`drive ${r.status}`); return r; };
  const q = (s) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return {
    async findFolderByName(name) {
      const u = `${API}/files?q=${encodeURIComponent(`name='${q(name)}' and mimeType='application/vnd.google-apps.folder' and trashed=false`)}&pageSize=2&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id)`;
      return (await (await get(u)).json()).files?.[0]?.id ?? null;
    },
    async listFolderItems(id) {
      const items = [];
      let page = "";
      do {
        const u = `${API}/files?q=${encodeURIComponent(`'${q(id)}' in parents and trashed=false`)}&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=${encodeURIComponent("nextPageToken,files(id,name,mimeType,modifiedTime,owners(emailAddress))")}${page}`;
        const j = await (await get(u)).json();
        items.push(...(j.files ?? []));
        page = j.nextPageToken ? `&pageToken=${encodeURIComponent(j.nextPageToken)}` : "";
      } while (page);
      return items;
    },
    async downloadText(id) { return (await get(`${API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`)).text(); },
    async writeJsonFile(folderId, name, data) {
      const b = "meridian-inbox-boundary";
      const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [folderId] })}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(data)}\r\n--${b}--`;
      const r = await fetchImpl("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true", { method: "POST", headers: { ...auth, "content-type": `multipart/related; boundary=${b}` }, body });
      if (!r.ok) throw new Error(`drive write ${r.status}`);
    },
  };
}
