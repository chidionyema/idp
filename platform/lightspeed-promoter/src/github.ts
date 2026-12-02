// GitHub Git Data API client for the promoter. Injected fetch so tests never touch the network.
// The only write it can make is advancing one ref with force:false: GitHub answers 422 when the
// new commit is not a fast-forward of the ref, which is the compare-and-swap.

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface Gh {
  getRef(branch: string): Promise<string>;
  getCommit(sha: string): Promise<{ tree: string; parents: string[] }>;
  advance(branch: string, sha: string): Promise<{ ok: true } | { ok: false; status: number; body: string }>;
}

export function githubClient(opts: { repo: string; token: string; fetchImpl?: FetchLike }): Gh {
  const f: FetchLike = opts.fetchImpl ?? ((u, i) => fetch(u, i));
  const base = `https://api.github.com/repos/${opts.repo}`;
  const headers = {
    Authorization: `Bearer ${opts.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "lightspeed-promoter",
  };
  return {
    async getRef(branch) {
      const r = await f(`${base}/git/ref/heads/${branch}`, { headers });
      if (!r.ok) throw new Error(`getRef ${branch}: HTTP ${r.status}`);
      const j = (await r.json()) as { object?: { sha?: string } };
      const sha = j.object?.sha;
      if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`getRef ${branch}: no sha`);
      return sha;
    },
    async getCommit(sha) {
      const r = await f(`${base}/git/commits/${sha}`, { headers });
      if (!r.ok) throw new Error(`getCommit ${sha}: HTTP ${r.status}`);
      const j = (await r.json()) as { tree?: { sha?: string }; parents?: { sha: string }[] };
      if (!j.tree?.sha) throw new Error(`getCommit ${sha}: no tree`);
      return { tree: j.tree.sha, parents: (j.parents ?? []).map((p) => p.sha) };
    },
    async advance(branch, sha) {
      const r = await f(`${base}/git/refs/heads/${branch}`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ sha, force: false }),
      });
      if (r.ok) return { ok: true };
      return { ok: false, status: r.status, body: (await r.text()).slice(0, 300) };
    },
  };
}
