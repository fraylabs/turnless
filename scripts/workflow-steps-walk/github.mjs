// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// A stand-in for api.github.com, for the workflow steps walk only. It answers the calls the app
// makes (apps/server/src/pullRequest/WorkflowGitHub.ts) with GitHub's own status codes and rules,
// for made-up logins and tokens, and writes down every request and who made it.
import * as NodeHttps from "node:https";

const second = (at = Date.now()) =>
  new Date(Math.floor(at / 1000) * 1000).toISOString().replace(".000Z", "Z");
const copy = (value) => JSON.parse(JSON.stringify(value));

export class GitHub {
  constructor({ people, slug, id, reviewBot }) {
    this.people = people; // [{login, token, push}]
    this.slug = slug;
    this.id = id;
    this.reviewBot = reviewBot;
    this.branches = new Map([["main", "0".repeat(39) + "1"]]);
    this.issues = [];
    this.pulls = [];
    this.checks = new Map(); // head -> SUCCESS | FAILURE | PENDING
    this.threads = new Map(); // pull -> [{id, isResolved, author}]
    this.calls = []; // {at, login, method, path, status, body}
    this.unreadable = new Set(); // logins GitHub answers nothing to
    this.numbers = 0;
    this.events = 1000;
  }

  get repo() {
    return { id: Number(this.id), full_name: this.slug, default_branch: "main" };
  }

  /** Requests that change something, in order. */
  writes(from = 0) {
    return this.calls
      .slice(from)
      .filter(({ method, path }) => method !== "GET" && path !== "/graphql");
  }

  pull(number) {
    return this.pulls.find((entry) => entry.number === Number(number));
  }

  /** A push, as git would make it: GitHub moves every open pull request of the branch with it. */
  push(branch, head) {
    this.branches.set(branch, head);
    for (const pull of this.pulls)
      if (pull.head.ref === branch && !pull.merged_at && pull.state === "open")
        pull.head.sha = head;
  }

  botThread(number, isResolved = false) {
    const threads = this.threads.get(number) ?? [];
    threads.push({ id: `T${++this.events}`, isResolved, author: this.reviewBot });
    this.threads.set(number, threads);
    return threads.at(-1);
  }

  review(number, login, state, body = "", comments = []) {
    const pull = this.pull(number);
    const review = {
      id: ++this.events,
      user: { login },
      state,
      body,
      commit_id: pull.head.sha,
      submitted_at: second(),
      html_url: `https://github.com/${this.slug}/pull/${number}#pullrequestreview-${this.events}`,
      comments: comments.map((text) => ({
        body: text,
        html_url: `https://github.com/${this.slug}/pull/${number}#discussion_r${++this.events}`,
      })),
    };
    pull.reviews.push(review);
    // GitHub takes a reviewer off the pending list once that reviewer has reviewed.
    pull.requested_reviewers = pull.requested_reviewers.filter((entry) => entry.login !== login);
    return review;
  }

  view(pull) {
    const { reviews: _reviews, timeline: _timeline, ...shown } = pull;
    return copy({
      ...shown,
      base: { ref: pull.base.ref, repo: this.repo },
      head: { ...pull.head, repo: this.repo },
    });
  }

  /** @returns [status, body] */
  answer(method, url, body, person) {
    const path = url.pathname;
    const page = Number(url.searchParams.get("page") ?? 1);
    const size = Number(url.searchParams.get("per_page") ?? 30);
    const paged = (rows) => [200, rows.slice((page - 1) * size, page * size)];
    if (!person) return [401, { message: "Bad credentials" }];
    if (this.unreadable.has(person.login)) return [403, { message: "Resource not accessible" }];
    if (path === "/user") return [200, { login: person.login }];
    if (path === "/graphql" && method === "POST") return this.graphql(body);
    const root = `/repos/${this.slug}`;
    if (path !== root && !path.startsWith(`${root}/`)) return [404, { message: "Not Found" }];
    const rest = path.slice(root.length);
    if (rest === "" && method === "GET") return [200, this.repo];
    if (method !== "GET" && !person.push) return [403, { message: "Resource not accessible" }];
    let found;
    if ((found = rest.match(/^\/branches\/(.+)$/)) && method === "GET") {
      const sha = this.branches.get(decodeURIComponent(found[1]));
      return sha
        ? [200, { name: decodeURIComponent(found[1]), commit: { sha } }]
        : [404, { message: "Branch not found" }];
    }
    if (rest === "/issues" && method === "GET") return paged(this.issues.map(copy));
    if (rest === "/issues" && method === "POST") {
      if (!body?.title) return [422, { message: "Validation Failed" }];
      const number = ++this.numbers;
      const issue = {
        number,
        title: body.title,
        body: body.body ?? null,
        user: { login: person.login },
        created_at: second(),
        html_url: `https://github.com/${this.slug}/issues/${number}`,
      };
      this.issues.push(issue);
      return [201, copy(issue)];
    }
    if (rest === "/pulls" && method === "GET") {
      const head = url.searchParams.get("head");
      return paged(
        this.pulls
          .filter((pull) => !head || `${this.slug.split("/")[0]}:${pull.head.ref}` === head)
          .map((pull) => this.view(pull)),
      );
    }
    if (rest === "/pulls" && method === "POST") {
      const ref = String(body?.head ?? "")
        .split(":")
        .at(-1);
      const sha = this.branches.get(ref);
      if (!sha || !body?.title || !this.branches.has(body?.base))
        return [422, { message: "Validation Failed" }];
      if (this.pulls.some((pull) => pull.head.ref === ref && pull.state === "open"))
        return [422, { message: "A pull request already exists" }];
      const number = ++this.numbers;
      const pull = {
        number,
        title: body.title,
        body: body.body ?? null,
        state: "open",
        user: { login: person.login },
        html_url: `https://github.com/${this.slug}/pull/${number}`,
        created_at: second(),
        merged_at: null,
        merged_by: null,
        merge_commit_sha: null,
        requested_reviewers: [],
        base: { ref: body.base },
        head: { ref, sha },
        reviews: [],
        timeline: [],
      };
      this.pulls.push(pull);
      return [201, this.view(pull)];
    }
    if ((found = rest.match(/^\/issues\/(\d+)\/timeline$/)) && method === "GET") {
      const pull = this.pull(found[1]);
      return pull ? paged(copy(pull.timeline)) : [404, { message: "Not Found" }];
    }
    if ((found = rest.match(/^\/pulls\/(\d+)(\/.*)?$/))) {
      const pull = this.pull(found[1]);
      const part = found[2] ?? "";
      if (!pull) return [404, { message: "Not Found" }];
      if (part === "" && method === "GET") return [200, this.view(pull)];
      if (part === "/reviews" && method === "GET")
        return paged(pull.reviews.map(({ comments: _comments, ...review }) => copy(review)));
      const review = part.match(/^\/reviews\/(\d+)\/comments$/);
      if (review && method === "GET")
        return paged(copy(pull.reviews.find(({ id }) => id === Number(review[1]))?.comments ?? []));
      if (part === "/requested_reviewers" && method === "POST") {
        for (const login of body?.reviewers ?? []) {
          if (login === pull.user.login || !this.people.some((entry) => entry.login === login))
            return [422, { message: "Review cannot be requested from this user" }];
          if (pull.requested_reviewers.some((entry) => entry.login === login)) continue;
          pull.requested_reviewers.push({ login });
          pull.timeline.push({
            id: ++this.events,
            event: "review_requested",
            created_at: second(),
            actor: { login: person.login },
            requested_reviewer: { login },
          });
        }
        return [201, this.view(pull)];
      }
      if (part === "/merge" && method === "PUT") {
        if (pull.merged_at || pull.state !== "open")
          return [405, { message: "Pull Request is not mergeable" }];
        if (body?.sha && body.sha !== pull.head.sha)
          return [409, { message: "Head branch was modified. Review and try the merge again." }];
        pull.state = "closed";
        pull.merged_at = second();
        pull.merged_by = { login: person.login };
        pull.merge_commit_sha = `${++this.events}`.padStart(40, "e");
        return [
          200,
          { merged: true, sha: pull.merge_commit_sha, message: "Pull Request successfully merged" },
        ];
      }
    }
    return [404, { message: "Not Found" }];
  }

  graphql(body) {
    const query = String(body?.query ?? "");
    const variables = body?.variables ?? {};
    if (`${variables.owner}/${variables.name}` !== this.slug)
      return [200, { data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }];
    if (query.includes("statusCheckRollup")) {
      const state = this.checks.get(variables.head);
      return [
        200,
        { data: { repository: { object: { statusCheckRollup: state ? { state } : null } } } },
      ];
    }
    if (query.includes("reviewThreads")) {
      const pull = this.pull(variables.number);
      if (!pull)
        return [
          200,
          { data: { repository: { pullRequest: null } }, errors: [{ type: "NOT_FOUND" }] },
        ];
      const threads = this.threads.get(pull.number) ?? [];
      const nodes = threads.map((thread) => ({
        id: thread.id,
        isResolved: thread.isResolved,
        isOutdated: false,
        path: "src/refund.ts",
        line: 3,
        diffSide: "RIGHT",
        comments: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              id: `C${thread.id}`,
              author: { login: thread.author, avatarUrl: "" },
              body: "This line can throw.",
              createdAt: second(),
              url: `https://github.com/${this.slug}/pull/${pull.number}#discussion`,
              reactionGroups: [],
            },
          ],
        },
      }));
      return [
        200,
        {
          data: {
            viewer: { login: "viewer" },
            repository: {
              pullRequest: {
                reviewThreads: {
                  totalCount: nodes.length,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes,
                },
                viewerCanUpdate: true,
                viewerDidAuthor: false,
                author: { login: pull.user.login, avatarUrl: "" },
                reactionGroups: [],
                comments: { nodes: [] },
                reviews: { nodes: [] },
                reviewRequests: { nodes: [] },
                latestReviews: { nodes: [] },
                reviewDismissals: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                commits: { nodes: [] },
              },
            },
          },
        },
      ];
    }
    return [200, { errors: [{ message: "The stand-in does not know this query" }] }];
  }

  listen({ key, cert, port, host }) {
    this.server = NodeHttps.createServer({ key, cert }, (request, reply) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const url = new URL(request.url, "https://api.github.com");
        const token = (request.headers.authorization ?? "").replace(/^(Bearer|token) /i, "");
        const person = this.people.find((entry) => entry.token === token);
        let body;
        try {
          body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
        } catch {
          body = undefined;
        }
        const [status, out] = this.answer(request.method, url, body, person);
        this.calls.push({
          at: new Date().toISOString(),
          login: person?.login ?? null,
          agent: request.headers["user-agent"] ?? null,
          method: request.method,
          path: url.pathname,
          status,
          ...(request.method === "GET" || url.pathname === "/graphql" ? {} : { body }),
        });
        reply.writeHead(status, { "content-type": "application/json" });
        reply.end(JSON.stringify(out));
      });
    });
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, resolve);
    });
  }

  close() {
    this.server?.closeAllConnections?.();
    return new Promise((resolve) => (this.server ? this.server.close(resolve) : resolve()));
  }
}
