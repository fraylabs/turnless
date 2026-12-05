// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics globalFetch:off
import { ThreadId } from "@t3tools/contracts";
import * as Result from "effect/Result";
import { readSeatVault } from "../agentBrowser/seatVault.ts";
import {
  decodeReviewThreadCommentsJson,
  decodeReviewThreadsJson,
  REVIEW_THREAD_COMMENTS_GRAPHQL_QUERY,
  REVIEW_THREADS_GRAPHQL_QUERY,
} from "./gitHubPullRequestJson.ts";
import { workflowGate } from "../../../../turnless/modules/coordination/workflow-steps.mjs";
import {
  WORKFLOW_GITHUB_GRACE_MS,
  isWorkflowRequest,
  workflowOperationIncludes,
  type GitHubSeat,
  type WorkflowContext,
  type WorkflowPull,
  type WorkflowReadiness,
  type WorkflowRepository,
  type WorkflowRequestEvent,
  type WorkflowReview,
} from "../../../../turnless/modules/coordination/workflow-actions.mjs";

const checksFailed = "Step 5 waits for successful checks on this revision.";
const botThreadsOpen = "Step 5 waits for open review-bot comments to be resolved.";

type Repo = { id: number; full_name: string; default_branch: string };
type Pull = {
  number: number;
  html_url: string;
  body?: string | null;
  user?: { login: string } | null;
  created_at: string;
  merged_at: string | null;
  merged_by?: { login: string } | null;
  merge_commit_sha?: string | null;
  requested_reviewers?: Array<{ login: string }>;
  base: { repo: Repo };
  head: { sha: string; ref: string; repo: Repo | null };
};
type TimelineEvent = {
  id: number;
  event: string;
  created_at: string;
  requested_reviewer?: { login: string };
  actor?: { login: string };
};
type Review = {
  id: number;
  state: string;
  commit_id: string;
  submitted_at: string;
  user: { login: string };
  body: string | null;
  html_url: string;
};

// Replies that mean GitHub did not do the act. After any other failure its result is unknown.
const REFUSED_STATUSES = new Set([400, 401, 403, 404, 405, 409, 410, 415, 422, 429, 451]);

class GitHubWorkflowFailure extends Error {
  readonly status: number | undefined;
  readonly refused: boolean;
  // `command` is the Board command whose act was sent. A read has none.
  constructor(status?: number, command?: string) {
    const http = status === undefined ? "" : ` (HTTP ${status})`;
    const refused = command !== undefined && status !== undefined && REFUSED_STATUSES.has(status);
    super(
      !command
        ? `Could not verify the workflow request with GitHub${http}.`
        : refused
          ? `GitHub refused the workflow request${http}.`
          : `GitHub did not confirm the workflow request${http}, so its result is unknown. Run ${command} again in a minute.`,
    );
    this.status = status;
    this.refused = refused;
  }
}

export function isDefinitiveWorkflowRejection(error: unknown): error is GitHubWorkflowFailure {
  return error instanceof GitHubWorkflowFailure && error.refused;
}

export async function workflowGitHub(seat: GitHubSeat) {
  const token = await readSeatVault(ThreadId.make(seat.seat), {
    path: seat.vaultPath,
    action: "read",
  }).catch(() => {
    throw Error("The named GitHub seat’s access is unavailable.");
  });
  const send = async <T>(
    path: string,
    method = "GET",
    body?: object,
    command?: string,
  ): Promise<T> => {
    let reply: Response;
    try {
      reply = await fetch(new URL(path, "https://api.github.com"), {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new GitHubWorkflowFailure(undefined, command);
    }
    if (!reply.ok) throw new GitHubWorkflowFailure(reply.status, command);
    const data: unknown = await reply.json().catch(() => null);
    if (data === null) throw new GitHubWorkflowFailure(undefined, command);
    return data as T;
  };
  const user = await send<{ login: string }>("/user");
  if (user.login.toLowerCase() !== seat.login)
    throw Error("GitHub returned a different signed-in seat.");

  const pages = async <T>(path: string): Promise<T[]> => {
    const entries: T[] = [];
    for (let page = 1; page <= 100; page++) {
      const batch = await send<T[]>(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      );
      entries.push(...batch);
      if (batch.length < 100) return entries;
    }
    throw Error("GitHub history exceeds the workflow’s verification limit.");
  };
  const repo = async (binding: WorkflowRepository) => {
    const result = await send<Repo>(`/repos/${binding.slug}`);
    if (String(result.id) !== binding.id)
      throw Error("The GitHub repository no longer matches the approved destination.");
    return result;
  };
  const asPull = (pull: Pull, requests: WorkflowPull["requests"] = []): WorkflowPull => ({
    number: pull.number,
    url: pull.html_url,
    head: pull.head.sha,
    headRef: pull.head.ref,
    repositoryId: String(pull.base.repo.id),
    headRepositoryId: String(pull.head.repo?.id),
    createdAt: pull.created_at,
    mergedAt: pull.merged_at,
    requests,
  });
  const matchesWorkflowOpen = (pull: Pull, state: WorkflowContext["state"]) =>
    state.candidate !== undefined &&
    pull.body?.split("\n").includes(state.candidate.marker) === true &&
    pull.user?.login.toLowerCase() === seat.login &&
    String(pull.base.repo.id) === state.repository.id &&
    String(pull.head.repo?.id) === state.headRepository.id &&
    pull.head.ref === state.headRef;
  const requestHistory = async (
    repository: Repo,
    number: number,
  ): Promise<WorkflowRequestEvent[]> =>
    (await pages<TimelineEvent>(`/repos/${repository.full_name}/issues/${number}/timeline`))
      .filter(
        (event) =>
          event.event === "review_requested" &&
          event.requested_reviewer?.login.toLowerCase() === seat.reviewer,
      )
      .sort((left, right) => left.created_at.localeCompare(right.created_at) || left.id - right.id)
      .map((event) => ({
        id: String(event.id),
        at: event.created_at,
        actorLogin: event.actor?.login.toLowerCase(),
      }));
  const reviewerPending = (pull: Pull) =>
    pull.requested_reviewers?.some((reviewer) => reviewer.login.toLowerCase() === seat.reviewer) ??
    false;
  const namedReview = async (
    repository: Repo,
    number: number,
  ): Promise<WorkflowReview | undefined> => {
    const reviews = await pages<Review>(`/repos/${repository.full_name}/pulls/${number}/reviews`);
    const latest = reviews
      .filter(
        (review) =>
          review.user.login.toLowerCase() === seat.reviewer &&
          ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state),
      )
      .toSorted(
        (left, right) => right.submitted_at.localeCompare(left.submitted_at) || right.id - left.id,
      )[0];
    if (!latest || latest.state === "DISMISSED") return undefined;
    const comments =
      latest.state === "CHANGES_REQUESTED"
        ? await pages<{ body: string; html_url: string }>(
            `/repos/${repository.full_name}/pulls/${number}/reviews/${latest.id}/comments`,
          )
        : [];
    const brief = [
      ...new Set([
        ...(latest.body?.trim() ? [`${latest.body.trim()} (${latest.html_url})`] : []),
        ...comments.map((comment) => `${comment.body.trim()} (${comment.html_url})`),
      ]),
    ].join("\n\n");
    return {
      id: String(latest.id),
      at: latest.submitted_at,
      head: latest.commit_id,
      state: latest.state,
      brief,
      url: latest.html_url,
    };
  };

  async function discover(state: WorkflowContext["state"], now: number) {
    const gate = workflowGate(state);
    if (!gate) return { pulls: [], readable: true };
    const base = await repo(state.repository);
    const head = await repo(state.headRepository);
    const namespace = head.full_name.split("/")[0];
    const discovered = await pages<Pull>(
      `/repos/${base.full_name}/pulls?state=all&head=${encodeURIComponent(`${namespace}:${state.headRef}`)}`,
    );
    const pulls: WorkflowPull[] = [];
    for (const item of discovered) {
      if (String(item.head.repo?.id) !== state.headRepository.id || item.head.ref !== state.headRef)
        continue;
      const current = await send<Pull>(`/repos/${base.full_name}/pulls/${item.number}`);
      const history = await requestHistory(base, item.number);
      pulls.push({
        ...asPull(current, history),
        ...(gate === "open" && matchesWorkflowOpen(current, state)
          ? { matchesWorkflowOpen: true }
          : {}),
      });
    }
    let review: WorkflowReview | undefined;
    let readable = true;
    let blocked: WorkflowReadiness | null | undefined;
    try {
      if (gate === "review" && state.pull) review = await namedReview(base, state.pull.number);
      const current = pulls.find(({ number }) => number === state.pull?.number);
      if (gate === "requestReviewer" && current && current.head === state.head)
        blocked = await readiness(base, current.number, current.head, checksSettled(state, now));
    } catch {
      readable = false;
    }
    return {
      pulls,
      observedAt: now,
      readable,
      ...(review ? { review } : {}),
      ...(blocked !== undefined ? { readiness: blocked } : {}),
    };
  }

  function checksSettled(state: WorkflowContext["state"], now: number) {
    const observed =
      state.headObservedAt ??
      (state.head === state.pull?.head ? state.pull?.createdAt : undefined) ??
      state.recordedAt;
    return now - Date.parse(observed) >= WORKFLOW_GITHUB_GRACE_MS;
  }

  async function readiness(
    repository: Repo,
    number: number,
    head: string,
    allowNoChecks: boolean,
  ): Promise<WorkflowReadiness | null> {
    const [owner, name] = repository.full_name.split("/");
    const query = `query($owner: String!, $name: String!, $head: GitObjectID!) {
      repository(owner: $owner, name: $name) { object(oid: $head) {
        ... on Commit { statusCheckRollup { state } }
      } }
    }`;
    const checks = await send<{
      data?: { repository?: { object?: { statusCheckRollup?: { state?: string } | null } } };
      errors?: ReadonlyArray<unknown>;
    }>("/graphql", "POST", { query, variables: { owner, name, head } });
    const commit = checks.data?.repository?.object;
    if (!commit || checks.errors?.length)
      throw Error("Could not verify the pull request’s checks.");
    const status = commit.statusCheckRollup?.state;
    if (status === "FAILURE" || status === "ERROR") return { kind: "failed", reason: checksFailed };
    if (status !== "SUCCESS" && !(commit.statusCheckRollup === null && allowNoChecks))
      return { kind: "pending" };
    let cursor: string | null = null;
    const cursors = new Set<string>();
    do {
      const payload: unknown = await send("/graphql", "POST", {
        query: REVIEW_THREADS_GRAPHQL_QUERY,
        variables: { owner, name, number, cursor },
      });
      const decoded = decodeReviewThreadsJson(JSON.stringify(payload));
      if (Result.isFailure(decoded))
        throw Error("Could not verify the pull request’s review threads.");
      const isBot = (comment: { author: { login: string } | null }) =>
        comment.author?.login.toLowerCase() === seat.reviewBot;
      for (const entry of decoded.success.threads) {
        if (entry.thread.isResolved) continue;
        if (entry.thread.comments.some(isBot)) return { kind: "failed", reason: botThreadsOpen };
        let commentCursor = entry.nextCommentCursor;
        const commentCursors = new Set<string>();
        while (commentCursor) {
          if (commentCursors.has(commentCursor))
            throw Error("Could not finish reading a review thread.");
          commentCursors.add(commentCursor);
          const more: unknown = await send("/graphql", "POST", {
            query: REVIEW_THREAD_COMMENTS_GRAPHQL_QUERY,
            variables: { owner, name, number, cursor: commentCursor, threadId: entry.thread.id },
          });
          const page = decodeReviewThreadCommentsJson(JSON.stringify(more));
          if (Result.isFailure(page) || !page.success.belongsToPullRequest)
            throw Error("Could not verify a pull request review thread.");
          if (page.success.comments.some(isBot)) return { kind: "failed", reason: botThreadsOpen };
          commentCursor = page.success.nextCursor;
        }
      }
      cursor = decoded.success.nextCursor;
      if (cursor && cursors.has(cursor))
        throw Error("Could not finish reading the pull request’s review threads.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return null;
  }

  return {
    discover,
    verifyRepository: repo,
    async matchesPull(
      binding: WorkflowRepository,
      head: WorkflowRepository,
      ref: string,
      number: number,
    ) {
      const repository = await repo(binding);
      const pull = await send<Pull>(`/repos/${repository.full_name}/pulls/${number}`);
      if (String(pull.base.repo.id) !== binding.id)
        throw Error("GitHub returned a different destination.");
      return (
        pull.head.ref === ref && (pull.head.repo === null || String(pull.head.repo.id) === head.id)
      );
    },
    async publish(
      binding: WorkflowRepository,
      destination: Repo,
      draft: { id: string; title: string; publicBody: string },
      reconcile: boolean,
      at: string,
      now: number,
    ) {
      const path = `/repos/${destination.full_name}/issues`;
      type Issue = { number: number; html_url: string; body?: string; pull_request?: unknown };
      const marker = `<!-- turnless-publication:${draft.id} -->`;
      const matches = reconcile
        ? (await pages<Issue>(`${path}?state=all`)).filter(
            (entry) => !entry.pull_request && entry.body?.split("\n").includes(marker),
          )
        : [
            await send<Issue>(
              path,
              "POST",
              { title: draft.title, body: draft.publicBody },
              "issue.publishDraft",
            ),
          ];
      if (!matches.length && now - Date.parse(at) >= WORKFLOW_GITHUB_GRACE_MS)
        return { refused: "GitHub did not post the issue. Retry publication." } as const;
      if (matches.length !== 1)
        throw Error(
          "Publication is unresolved. Step 1 stays pending until GitHub returns the receipt.",
        );
      const issue = matches[0]!;
      return { repositoryId: binding.id, number: issue.number, url: issue.html_url };
    },
    async verifyOpen(state: WorkflowContext["state"], reconcile: boolean) {
      const base = await repo(state.repository);
      const head = await repo(state.headRepository);
      if (reconcile) return { base, head };
      const branch = encodeURIComponent(state.headRef);
      const ref = await send<{ commit: { sha: string } }>(
        `/repos/${head.full_name}/branches/${branch}`,
      );
      if (ref.commit.sha !== state.candidate?.head)
        throw Error("Step 4: the source revision changed; get a fresh Ok.");
      return { base, head };
    },
    async create(
      state: WorkflowContext["state"],
      binding: { base: Repo; head: Repo },
      reconcile: boolean,
      at: string,
      now: number,
    ) {
      if (!state.candidate) throw Error("Step 4 needs an approved pull request draft.");
      const { base, head } = binding;
      const source = `${head.full_name.split("/")[0]}:${state.headRef}`;
      if (reconcile) {
        const pulls = await pages<Pull>(
          `/repos/${base.full_name}/pulls?state=all&head=${encodeURIComponent(source)}`,
        );
        // A shell-opened or ambiguous PR is never adopted as an app receipt.
        const matched: Pull[] = [];
        for (const candidate of pulls) {
          const detail = await send<Pull>(`/repos/${base.full_name}/pulls/${candidate.number}`);
          if (
            matchesWorkflowOpen(detail, state) &&
            workflowOperationIncludes(at, detail.created_at)
          )
            matched.push(detail);
        }
        if (!matched.length && now - Date.parse(at) >= WORKFLOW_GITHUB_GRACE_MS)
          return { refused: "GitHub did not open the pull request. Retry pr.open." } as const;
        if (!matched.length)
          throw Error("Pull request creation is unresolved. Run pr.open again in a minute.");
        if (matched.length > 1)
          throw Error(
            "Pull request creation is unresolved: more than one pull request carries its marker. Remove the marker line from the extra one on GitHub, then run pr.open again.",
          );
        return asPull(matched[0]!);
      }
      try {
        return asPull(
          await send<Pull>(
            `/repos/${base.full_name}/pulls`,
            "POST",
            {
              title: state.candidate.title,
              body: state.candidate.body,
              base: base.default_branch,
              head: source,
              head_repo: head.full_name.split("/")[1],
            },
            "pr.open",
          ),
        );
      } catch (error) {
        if (isDefinitiveWorkflowRejection(error) && error.status === 422)
          return {
            refused:
              "GitHub refused to open the pull request (HTTP 422). If one is already open from this branch, close it on GitHub, then run pr.open again.",
          } as const;
        throw error;
      }
    },
    async verifyRequest(
      state: WorkflowContext["state"],
      reconcile: boolean,
      now: number,
      appRequests: ReadonlySet<string>,
    ) {
      const repository = await repo(state.repository);
      if (!state.pull || !state.head || state.rejectedHead === state.head)
        throw Error("Step 5 needs a fresh pull request revision.");
      const pull = await send<Pull>(`/repos/${repository.full_name}/pulls/${state.pull.number}`);
      if (pull.head.sha !== state.head || pull.merged_at)
        throw Error("The pull request revision changed. Read the workflow again.");
      const alreadyRequested = reviewerPending(pull);
      const latest =
        alreadyRequested && appRequests.size
          ? (await requestHistory(repository, pull.number)).at(-1)
          : undefined;
      const carriedRequest = latest && appRequests.has(latest.id) ? latest.id : null;
      const binding = {
        repository,
        number: pull.number,
        head: state.head,
        alreadyRequested,
        carriedRequest,
      };
      const confirmed =
        state.confirmedReadiness?.head === state.head &&
        state.confirmedReadiness?.round === state.round;
      if (reconcile || (alreadyRequested && !carriedRequest)) return { ...binding, confirmed };
      const verified = await readiness(
        repository,
        pull.number,
        state.head,
        checksSettled(state, now),
      ).then(
        (blocked) => ({ blocked, confirmed: false }),
        (error: unknown) => {
          if (
            state.confirmedReadiness?.head === state.head &&
            state.confirmedReadiness?.round === state.round
          )
            return { blocked: null, confirmed: true };
          throw error;
        },
      );
      if (verified.blocked?.kind === "pending") throw Error(checksFailed);
      if (verified.blocked?.kind === "failed") throw Error(verified.blocked.reason);
      return { ...binding, confirmed: verified.confirmed };
    },
    async request(
      binding: {
        repository: Repo;
        number: number;
        head: string;
        confirmed: boolean;
        alreadyRequested: boolean;
        carriedRequest: string | null;
      },
      at: string,
      reconcile: boolean,
      now: number,
      appRequests: ReadonlySet<string>,
    ) {
      const { repository, number, head, carriedRequest } = binding;
      const alreadyRequested =
        "The named reviewer was already requested without a verified workflow receipt.";
      if (!reconcile && binding.alreadyRequested && !carriedRequest)
        return { refused: alreadyRequested } as const;
      if (!reconcile && !carriedRequest)
        await send(
          `/repos/${repository.full_name}/pulls/${number}/requested_reviewers`,
          "POST",
          { reviewers: [seat.reviewer] },
          "pr.requestReviewer",
        );
      const events = await requestHistory(repository, number);
      const receipt = events.findLast((event) =>
        isWorkflowRequest(event, seat.login, at, appRequests),
      );
      const current = await send<Pull>(`/repos/${repository.full_name}/pulls/${number}`);
      if (current.head.sha !== head || current.merged_at)
        throw Error("The pull request revision changed. Read the workflow again.");
      const retry = "GitHub did not record the reviewer request. Retry pr.requestReviewer.";
      if (carriedRequest) {
        // GitHub keeps an outstanding request across pushes. Start the new round
        // now so a review left before the workflow reached it cannot pass.
        if (!reviewerPending(current)) return { refused: retry } as const;
        if (events.at(-1)?.id !== carriedRequest) return { refused: alreadyRequested } as const;
        return {
          id: carriedRequest,
          at,
          head,
          number,
          confirmed: binding.confirmed,
          carried: true,
        };
      }
      if (!receipt && now - Date.parse(at) >= WORKFLOW_GITHUB_GRACE_MS)
        return { refused: reviewerPending(current) ? alreadyRequested : retry } as const;
      if (!receipt) throw Error("The reviewer request for this revision is unresolved.");
      return {
        id: receipt.id,
        at: receipt.at,
        head,
        number,
        confirmed: binding.confirmed,
      };
    },
    async merge(
      state: WorkflowContext["state"],
      reconcile: boolean,
      startedAt: string,
      now: number,
    ) {
      if (!state.mergeGrant) throw Error("Step 7 needs approval for this revision.");
      const repository = await repo(state.repository);
      const { pr, head } = state.mergeGrant;
      const path = `/repos/${repository.full_name}/pulls/${pr}`;
      const current = await send<Pull>(path);
      if (current.number !== pr || String(current.base.repo.id) !== state.repository.id)
        throw Error("GitHub returned a different pull request.");
      if (current.merged_at) {
        const afterStart = workflowOperationIncludes(startedAt, current.merged_at);
        const actor = current.merged_by?.login.toLowerCase();
        if (
          reconcile &&
          afterStart &&
          actor === seat.login &&
          current.head.sha === head &&
          current.merge_commit_sha
        )
          return { merged: true, sha: current.merge_commit_sha };
        if (!reconcile || !afterStart || (actor && actor !== seat.login))
          return {
            merged: false,
            outside: true,
            mergedAt: current.merged_at,
            reason: "The pull request was already merged outside the approved step.",
          };
        return {
          merged: false,
          unverified: true,
          reason: "The pull request merged without a verified receipt for the approved revision.",
        };
      }
      if (reconcile) {
        // Let an in-flight sender finish before treating an unmerged read as a refusal.
        // The provider request has a 20-second timeout for each of the repo, PR and PUT reads.
        if (now - Date.parse(startedAt) < WORKFLOW_GITHUB_GRACE_MS)
          throw Error("The merge is still being verified. Read the workflow again shortly.");
        return { merged: false, reason: "GitHub did not merge the approved revision." };
      }
      if (current.head.sha !== head)
        return { merged: false, reason: "The pull request revision changed." };
      try {
        const receipt = await send<{ merged: boolean; sha?: string }>(
          `${path}/merge`,
          "PUT",
          { sha: head },
          "pr.merge",
        );
        return receipt.merged
          ? { merged: true, sha: receipt.sha }
          : { merged: false, reason: "GitHub declined the merge." };
      } catch (error) {
        if (isDefinitiveWorkflowRejection(error)) {
          const reason = [405, 409, 422].includes(error.status ?? 0)
            ? "GitHub refused the approved revision."
            : error.message;
          return { merged: false, reason };
        }
        throw error;
      }
    },
  };
}
