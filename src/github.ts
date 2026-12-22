/**
 * Minimal GitHub REST client. Deliberately has no method that can approve,
 * request changes, or merge: the only write is a COMMENT review.
 */
import type { InlineComment } from "./review.js";

const API = process.env.GITHUB_API_URL ?? "https://api.github.com";

export interface PullRef {
  owner: string;
  repo: string;
  number: number;
}

export interface PullInfo {
  title: string;
  body: string;
  headSha: string;
  draft: boolean;
}

export class GitHub {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!token) throw new Error("GITHUB_TOKEN is not set");
  }

  private async req(path: string, init: RequestInit & { accept?: string } = {}): Promise<Response> {
    const res = await this.fetchImpl(`${API}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: init.accept ?? "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "guarded-reviewer",
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GitHub ${init.method ?? "GET"} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  }

  async pull(ref: PullRef): Promise<PullInfo> {
    const r = await this.req(`/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`);
    const j = (await r.json()) as { title: string; body: string | null; head: { sha: string }; draft?: boolean };
    return { title: j.title, body: j.body ?? "", headSha: j.head.sha, draft: Boolean(j.draft) };
  }

  async diff(ref: PullRef): Promise<string> {
    const r = await this.req(`/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`, {
      accept: "application/vnd.github.v3.diff",
    });
    return r.text();
  }

  /** Posts a non-blocking review. `event` is a literal type: there is no way to pass APPROVE. */
  async postReview(
    ref: PullRef,
    review: { event: "COMMENT"; body: string; comments: InlineComment[]; commitId: string },
  ): Promise<void> {
    assertNonBlocking(review.event);
    await this.req(`/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews`, {
      method: "POST",
      body: JSON.stringify({
        commit_id: review.commitId,
        event: "COMMENT",
        body: review.body,
        comments: review.comments.map((c) => ({ path: c.path, line: c.line, side: c.side, body: c.body })),
      }),
    });
  }
}

/** Runtime guard in case a caller bypasses the type (e.g. via JSON). */
export function assertNonBlocking(event: string): asserts event is "COMMENT" {
  if (event !== "COMMENT") {
    throw new Error(`guarded-reviewer only posts COMMENT reviews; refusing event "${event}"`);
  }
}

export function parsePullRef(repository: string, number: string | number): PullRef {
  const [owner, repo] = repository.split("/");
  const n = Number(number);
  if (!owner || !repo || !Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid pull request reference: ${repository}#${number}`);
  }
  return { owner, repo, number: n };
}
