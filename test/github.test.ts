import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { GitHubApiError, GitHubReviewClient } from "../src/github.js";
import type { GitHubReviewClientOptions } from "../src/github.js";

const PR = { owner: "octo", repo: "hello", pullNumber: 1 };

type GqlMock = Mock<(query: string, vars?: unknown) => Promise<unknown>>;

/**
 * The client is exercised as a black box except for its two API entry points
 * (`gql` and `octokit`), which are replaced with mocks so the tests can
 * observe exactly which mutations the safety boundary lets through.
 */
function makeClient(
  options: GitHubReviewClientOptions = {},
  internals: { gql?: GqlMock; octokit?: OctokitStub } = {},
): { client: GitHubReviewClient; gql: GqlMock; octokit: OctokitStub } {
  const client = new GitHubReviewClient("test-token", options);
  const gql = internals.gql ?? vi.fn();
  const octokit = internals.octokit ?? makeOctokitStub();
  Object.assign(client as unknown as Record<string, unknown>, { gql, octokit });
  return { client, gql, octokit };
}

interface OctokitStub {
  users: { getAuthenticated: Mock };
  pulls: { listReviews: Mock };
  issues: { listComments: Mock };
  request: Mock;
}

function makeOctokitStub(login = "bot", reviews: unknown[] = []): OctokitStub {
  return {
    users: { getAuthenticated: vi.fn().mockResolvedValue({ data: { login } }) },
    pulls: { listReviews: vi.fn().mockResolvedValue({ data: reviews }) },
    issues: { listComments: vi.fn().mockResolvedValue({ data: [] }) },
    request: vi.fn(),
  };
}

/** gql mock that dispatches on a substring of the query/mutation text. */
function gqlBySubstring(routes: Record<string, unknown>): GqlMock {
  return vi.fn((query: string, vars?: unknown) => {
    for (const [needle, result] of Object.entries(routes)) {
      if (query.includes(needle)) {
        return Promise.resolve(
          typeof result === "function" ? (result as (vars: unknown) => unknown)(vars) : result,
        );
      }
    }
    return Promise.reject(new Error(`Unexpected GraphQL query in test:\n${query}`));
  });
}

const PENDING_REVIEW_REST = { state: "PENDING", user: { login: "bot" }, node_id: "REV_1", id: 10 };

describe("submitReview safety gate", () => {
  it("refuses every action on a default (pending-mode) client", async () => {
    const { client, gql } = makeClient();
    await expect(client.submitReview({ ...PR, action: "comment" })).rejects.toThrow(/not allowed/);
    expect(gql).not.toHaveBeenCalled();
  });

  it("refuses actions outside the allowed set", async () => {
    const { client, gql } = makeClient({ allowSubmit: ["comment"], submitBody: "PREFIX" });
    await expect(client.submitReview({ ...PR, action: "approve" })).rejects.toThrow(
      /"approve" review is not allowed/,
    );
    expect(gql).not.toHaveBeenCalled();
  });

  it("refuses to submit without a configured submit body", async () => {
    const { client, gql } = makeClient({ allowSubmit: ["comment"] });
    await expect(client.submitReview({ ...PR, action: "comment" })).rejects.toThrow(
      /no submit body/,
    );
    expect(gql).not.toHaveBeenCalled();
  });

  function submitSetup(options: GitHubReviewClientOptions) {
    const gql = gqlBySubstring({
      "pullRequest(number: $number)": { repository: { pullRequest: { id: "PR_NODE" } } },
      submitPullRequestReview: {
        submitPullRequestReview: {
          pullRequestReview: { id: "REV_1", state: "COMMENTED", url: "https://example.test" },
        },
      },
    });
    const octokit = makeOctokitStub("bot", [PENDING_REVIEW_REST]);
    return makeClient(options, { gql, octokit });
  }

  function submitMutationVars(gql: GqlMock): Record<string, unknown> {
    const call = gql.mock.calls.find(([query]) => query.includes("submitPullRequestReview"));
    expect(call).toBeDefined();
    return (call![1] as { input: Record<string, unknown> }).input;
  }

  it("submits with the fixed body when no additional summary is given", async () => {
    const { client, gql } = submitSetup({ allowSubmit: ["comment"], submitBody: "PREFIX" });
    const result = await client.submitReview({ ...PR, action: "comment" });
    expect(result).toEqual({ id: "REV_1", state: "COMMENTED", url: "https://example.test" });
    const input = submitMutationVars(gql);
    expect(input.body).toBe("PREFIX");
    expect(input.event).toBe("COMMENT");
    expect(input.pullRequestReviewId).toBe("REV_1");
  });

  it("appends the caller summary below the fixed body, never replacing it", async () => {
    const { client, gql } = submitSetup({ allowSubmit: ["comment"], submitBody: "PREFIX" });
    await client.submitReview({ ...PR, action: "comment", additionalBody: "my summary" });
    expect(submitMutationVars(gql).body).toBe("PREFIX\n\nmy summary");
  });

  it("ignores a whitespace-only caller summary", async () => {
    const { client, gql } = submitSetup({ allowSubmit: ["comment"], submitBody: "PREFIX" });
    await client.submitReview({ ...PR, action: "comment", additionalBody: "  \n " });
    expect(submitMutationVars(gql).body).toBe("PREFIX");
  });

  it.each([
    ["approve", "APPROVE"],
    ["comment", "COMMENT"],
    ["reject", "REQUEST_CHANGES"],
  ] as const)("maps action %s to GitHub event %s", async (action, event) => {
    const { client, gql } = submitSetup({
      allowSubmit: ["approve", "comment", "reject"],
      submitBody: "PREFIX",
    });
    await client.submitReview({ ...PR, action });
    expect(submitMutationVars(gql).event).toBe(event);
  });

  it("creates an empty pending review first when none exists", async () => {
    const gql = gqlBySubstring({
      "pullRequest(number: $number)": { repository: { pullRequest: { id: "PR_NODE" } } },
      addPullRequestReview: {
        addPullRequestReview: { pullRequestReview: { id: "REV_NEW", state: "PENDING" } },
      },
      submitPullRequestReview: {
        submitPullRequestReview: {
          pullRequestReview: { id: "REV_NEW", state: "COMMENTED", url: null },
        },
      },
    });
    const { client } = makeClient(
      { allowSubmit: ["comment"], submitBody: "PREFIX" },
      { gql, octokit: makeOctokitStub("bot", []) },
    );
    const result = await client.submitReview({ ...PR, action: "comment" });
    expect(result.id).toBe("REV_NEW");
    expect(submitMutationVars(gql).pullRequestReviewId).toBe("REV_NEW");
  });
});

describe("permalinks", () => {
  function contextGql(commentNodes: unknown[]) {
    return gqlBySubstring({
      "reviewThreads(first: 100": {
        repository: {
          pullRequest: {
            id: "PR_NODE",
            number: 1,
            title: "t",
            body: "b",
            author: { login: "alice" },
            url: "https://github.com/octo/hello/pull/1",
            state: "OPEN",
            isDraft: false,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-02T00:00:00Z",
            baseRefName: "main",
            headRefName: "feature",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: "T_1",
                  path: "a.ts",
                  line: 3,
                  diffSide: "RIGHT",
                  subjectType: "LINE",
                  isResolved: false,
                  isOutdated: false,
                  isCollapsed: false,
                  comments: {
                    totalCount: commentNodes.length,
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: commentNodes,
                  },
                },
              ],
            },
          },
        },
      },
    });
  }

  const commentNode = (id: string, url: string, reviewState = "COMMENTED") => ({
    id,
    url,
    body: `body of ${id}`,
    path: "a.ts",
    line: 3,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    author: { login: "bot" },
    pullRequestReview: {
      id: "REV_1",
      databaseId: 10,
      state: reviewState,
      author: { login: "bot" },
    },
  });
  const submitted = (id: string, url: string) => commentNode(id, url);
  const draft = (id: string, url: string) => commentNode(id, url, "PENDING");

  const DISCUSSION_URL = "https://github.com/octo/hello/pull/1#discussion_r1";

  it("exposes each thread comment's permalink", async () => {
    const { client } = makeClient(
      {},
      {
        gql: contextGql([
          submitted("C_1", DISCUSSION_URL),
          submitted("C_2", "https://github.com/octo/hello/pull/1#discussion_r2"),
        ]),
      },
    );

    const context = await client.getPullRequestReviewContext(PR);
    expect(context.threads).toHaveLength(1);
    expect(context.threads[0].comments.map((comment) => comment.url)).toEqual([
      DISCUSSION_URL,
      "https://github.com/octo/hello/pull/1#discussion_r2",
    ]);
  });

  // The pending path is the one an agent uses to quote its own drafts, and the
  // `?? null` fallback in the mapper would let a dropped `url` selection
  // degrade silently, so it gets its own assertion.
  it("exposes each pending review comment's permalink", async () => {
    const gql = gqlBySubstring({
      "node(id: $reviewId)": {
        node: {
          id: "REV_1",
          databaseId: 10,
          state: "PENDING",
          body: "",
          createdAt: "2026-01-01T00:00:00Z",
          author: { login: "bot" },
          comments: {
            totalCount: 1,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [draft("C_1", DISCUSSION_URL)],
          },
        },
      },
    });
    const { client } = makeClient(
      {},
      { gql, octokit: makeOctokitStub("bot", [PENDING_REVIEW_REST]) },
    );

    const review = await client.listPendingReview(PR);
    expect(review?.comments.map((comment) => comment.url)).toEqual([DISCUSSION_URL]);
  });

  // The REST-sourced fields spell the permalink `html_url`, but the output shape
  // normalizes every one of them to `url`.
  it("exposes review summary and conversation comment permalinks as url", async () => {
    const REVIEW_URL = "https://github.com/octo/hello/pull/1#pullrequestreview-10";
    const PR_COMMENT_URL = "https://github.com/octo/hello/pull/1#issuecomment-20";
    const octokit = makeOctokitStub("bot", [
      {
        state: "COMMENTED",
        node_id: "REV_1",
        id: 10,
        user: { login: "alice" },
        body: "looks good",
        submitted_at: "2026-01-01T00:00:00Z",
        commit_id: "abc123",
        html_url: REVIEW_URL,
        author_association: "MEMBER",
      },
    ]);
    octokit.issues.listComments.mockResolvedValue({
      data: [
        {
          node_id: "IC_1",
          id: 20,
          user: { login: "alice" },
          body: "ping",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
          html_url: PR_COMMENT_URL,
          author_association: "MEMBER",
        },
      ],
    });
    const { client } = makeClient({}, { gql: contextGql([]), octokit });

    const context = await client.getPullRequestReviewContext(PR);
    expect(context.reviews.map((review) => review.url)).toEqual([REVIEW_URL]);
    expect(context.prComments.map((comment) => comment.url)).toEqual([PR_COMMENT_URL]);
  });
});

describe("deletePendingReview", () => {
  it("reports an explicit deletion flag, since GitHub returns the deleted node still as PENDING", async () => {
    const gql = gqlBySubstring({
      "node(id: $reviewId)": {
        node: {
          id: "REV_1",
          databaseId: 10,
          state: "PENDING",
          body: "",
          createdAt: "2026-01-01T00:00:00Z",
          author: { login: "bot" },
          comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
      },
      // Real GitHub response: no DELETED state exists, the deleted node keeps
      // reporting PENDING. The client must not echo that as the result.
      deletePullRequestReview: {
        deletePullRequestReview: { pullRequestReview: { id: "REV_1", state: "PENDING" } },
      },
    });
    const { client } = makeClient(
      {},
      { gql, octokit: makeOctokitStub("bot", [PENDING_REVIEW_REST]) },
    );
    await expect(client.deletePendingReview(PR)).resolves.toEqual({ id: "REV_1", deleted: true });
  });
});

/** A review thread node as returned by the reply thread lookup. */
function threadOn(pr: { owner: string; repo: string; number: number }) {
  return {
    pullRequest: { number: pr.number, repository: { name: pr.repo, owner: { login: pr.owner } } },
    // Never selected by the lookup. Present so that an added own-thread check
    // would see a foreign author and fail the tests below.
    comments: { nodes: [{ author: { login: "alice" } }] },
  };
}
const THREAD_ON_PR = threadOn({ owner: "octo", repo: "hello", number: 1 });

function replySetup(
  options: {
    threads?: unknown[];
    replyState?: string;
    /** Review the created reply reports, defaults to the one it was added to. */
    replyReviewId?: string;
    reviews?: unknown[];
    pendingComments?: unknown[];
    clientOptions?: GitHubReviewClientOptions;
  } = {},
) {
  const gql = gqlBySubstring({
    "nodes(ids: $ids)": { nodes: options.threads ?? [THREAD_ON_PR] },
    "pullRequest(number: $number)": { repository: { pullRequest: { id: "PR_NODE" } } },
    // Listed before addPullRequestReview, which is a prefix of this mutation's name.
    addPullRequestReviewThreadReply: (vars: unknown) => {
      const input = (vars as { input: Record<string, string> }).input;
      return {
        addPullRequestReviewThreadReply: {
          comment: {
            id: `C_${input.pullRequestReviewThreadId}`,
            url: `https://github.com/octo/hello/pull/1#discussion_r${input.pullRequestReviewThreadId}`,
            body: input.body,
            path: "a.ts",
            line: 3,
            author: { login: "bot" },
            replyTo: { id: `ROOT_${input.pullRequestReviewThreadId}` },
            pullRequestReview: {
              id: options.replyReviewId ?? input.pullRequestReviewId,
              databaseId: 10,
              state: options.replyState ?? "PENDING",
              author: { login: "bot" },
            },
          },
        },
      };
    },
    addPullRequestReview: {
      addPullRequestReview: { pullRequestReview: { id: "REV_NEW", state: "PENDING" } },
    },
    "node(id: $reviewId)": (vars: unknown) => ({
      node: {
        id: (vars as { reviewId: string }).reviewId,
        databaseId: 10,
        state: "PENDING",
        body: "",
        createdAt: "2026-01-01T00:00:00Z",
        author: { login: "bot" },
        comments: {
          totalCount: options.pendingComments?.length ?? 0,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: options.pendingComments ?? [],
        },
      },
    }),
  });
  const octokit = makeOctokitStub("bot", options.reviews ?? [PENDING_REVIEW_REST]);
  return makeClient(options.clientOptions ?? {}, { gql, octokit });
}

function replyMutationInputs(gql: GqlMock): Record<string, unknown>[] {
  return gql.mock.calls
    .filter(([query]) => query.includes("addPullRequestReviewThreadReply"))
    .map(([, vars]) => (vars as { input: Record<string, unknown> }).input);
}

function writeCalls(gql: GqlMock): string[] {
  return gql.mock.calls.map(([query]) => query).filter((query) => query.includes("mutation"));
}

describe("replyToReviewThreads", () => {
  it("adds replies to any thread of the PR within the existing pending review", async () => {
    const { client, gql } = replySetup({ threads: [THREAD_ON_PR, THREAD_ON_PR] });
    const result = await client.replyToReviewThreads({
      ...PR,
      replies: [
        { threadId: "T_1", body: "first" },
        { threadId: "T_2", body: "second" },
      ],
    });

    // Exact inputs: the pending review id is always set and there is no `event`.
    expect(replyMutationInputs(gql)).toEqual([
      { pullRequestReviewId: "REV_1", pullRequestReviewThreadId: "T_1", body: "first" },
      { pullRequestReviewId: "REV_1", pullRequestReviewThreadId: "T_2", body: "second" },
    ]);
    expect(result.addedReplies.map((reply) => reply.id)).toEqual(["C_T_1", "C_T_2"]);
    expect(result.addedReplies.map((reply) => reply.replyTo)).toEqual(["ROOT_T_1", "ROOT_T_2"]);
    expect(result.review.state).toBe("PENDING");
    // The PR node id is only needed to create a review, which is not the case here.
    expect(gql.mock.calls.some(([query]) => query.includes("pullRequest(number: $number)"))).toBe(
      false,
    );
  });

  it("looks each distinct thread up once", async () => {
    const { client, gql } = replySetup();
    await client.replyToReviewThreads({
      ...PR,
      replies: [
        { threadId: "T_1", body: "first" },
        { threadId: "T_1", body: "second" },
      ],
    });
    const lookup = gql.mock.calls.find(([query]) => query.includes("nodes(ids: $ids)"));
    expect(lookup![1]).toEqual({ ids: ["T_1"] });
    expect(replyMutationInputs(gql)).toHaveLength(2);
  });

  it("creates the pending review first when none exists", async () => {
    const { client, gql, octokit } = replySetup({ reviews: [] });
    octokit.pulls.listReviews
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValue({ data: [{ ...PENDING_REVIEW_REST, node_id: "REV_NEW" }] });

    const result = await client.replyToReviewThreads({
      ...PR,
      replies: [{ threadId: "T_1", body: "reply" }],
    });
    const create = gql.mock.calls.find(([query]) => query.includes("AddPullRequestReviewInput"));
    expect(create![1]).toEqual({ input: { pullRequestId: "PR_NODE" } });
    expect(replyMutationInputs(gql)[0].pullRequestReviewId).toBe("REV_NEW");
    expect(result.review.id).toBe("REV_NEW");
  });

  it.each([
    ["unscoped", {}],
    ["scoped", { scope: PR }],
  ] as const)(
    "refuses a thread on a different PR before writing anything (%s)",
    async (_, clientOptions) => {
      const { client, gql, octokit } = replySetup({
        threads: [THREAD_ON_PR, threadOn({ owner: "octo", repo: "hello", number: 2 })],
        clientOptions,
      });
      await expect(
        client.replyToReviewThreads({
          ...PR,
          replies: [
            { threadId: "T_1", body: "fine" },
            { threadId: "T_OTHER", body: "elsewhere" },
          ],
        }),
      ).rejects.toThrow(/T_OTHER belongs to octo\/hello#2\. Refusing to reply/);
      expect(writeCalls(gql)).toEqual([]);
      expect(octokit.pulls.listReviews).not.toHaveBeenCalled();
    },
  );

  it("refuses a thread in a different repository", async () => {
    const { client, gql } = replySetup({
      threads: [threadOn({ owner: "evil", repo: "hello", number: 1 })],
    });
    await expect(
      client.replyToReviewThreads({ ...PR, replies: [{ threadId: "T_1", body: "b" }] }),
    ).rejects.toThrow(/belongs to evil\/hello#1/);
    expect(writeCalls(gql)).toEqual([]);
  });

  it("matches the thread's owner and repo case-insensitively", async () => {
    const { client } = replySetup({
      threads: [threadOn({ owner: "Octo", repo: "HELLO", number: 1 })],
    });
    await expect(
      client.replyToReviewThreads({ ...PR, replies: [{ threadId: "T_1", body: "b" }] }),
    ).resolves.toBeDefined();
  });

  it.each([
    ["a missing node", null],
    ["a node that is not a review thread", {}],
  ])("refuses %s before writing anything", async (_, node) => {
    const { client, gql } = replySetup({ threads: [node] });
    await expect(
      client.replyToReviewThreads({ ...PR, replies: [{ threadId: "T_X", body: "b" }] }),
    ).rejects.toThrow(/Review thread T_X not found/);
    expect(writeCalls(gql)).toEqual([]);
  });

  it("lets listPendingReview tell replies from new threads", async () => {
    const { client, gql } = replySetup({
      pendingComments: [
        { id: "C_NEW", replyTo: null },
        { id: "C_REPLY", replyTo: { id: "C_ROOT" } },
      ],
    });
    const review = await client.listPendingReview(PR);
    expect(review?.comments.map((comment) => comment.replyTo)).toEqual([null, "C_ROOT"]);
    // The mapper falls back to null, which reads as "starts a thread", so a
    // dropped selection would mislabel every reply.
    expect(gql.mock.calls[0][0]).toContain("replyTo { id }");
  });

  it("requires at least one reply", async () => {
    const { client, gql } = replySetup();
    await expect(client.replyToReviewThreads({ ...PR, replies: [] })).rejects.toThrow(
      /At least one reply/,
    );
    expect(gql).not.toHaveBeenCalled();
  });
});

describe("PENDING post-mutation tripwire", () => {
  it("fails loudly and tells the agent to escalate when a created review is not PENDING", async () => {
    const gql = gqlBySubstring({
      "pullRequest(number: $number)": { repository: { pullRequest: { id: "PR_NODE" } } },
      addPullRequestReview: {
        addPullRequestReview: { pullRequestReview: { id: "REV_X", state: "COMMENTED" } },
      },
    });
    const { client } = makeClient({}, { gql });
    const call = client.addReviewComments({
      ...PR,
      comments: [{ path: "a.ts", body: "b", line: 1 }],
    });
    // The message is what the agent reads in the tool result, so it must both
    // flag the state and instruct the agent to report it to the human.
    await expect(call).rejects.toThrow(/SAFETY ALERT/);
    await expect(call).rejects.toThrow(/Report this error to the user/);
  });

  it("fails loudly and stops when a created reply is not PENDING", async () => {
    const { client, gql } = replySetup({
      threads: [THREAD_ON_PR, THREAD_ON_PR],
      replyState: "COMMENTED",
    });
    const call = client.replyToReviewThreads({
      ...PR,
      replies: [
        { threadId: "T_1", body: "first" },
        { threadId: "T_2", body: "second" },
      ],
    });
    await expect(call).rejects.toThrow(/SAFETY ALERT: GitHub created reply C_T_1 on thread T_1/);
    await expect(call).rejects.toThrow(/Report this error to the user/);
    expect(replyMutationInputs(gql)).toHaveLength(1);
  });

  it("fails loudly when a created reply lands in a different review", async () => {
    const { client } = replySetup({ replyReviewId: "REV_OTHER" });
    const call = client.replyToReviewThreads({
      ...PR,
      replies: [{ threadId: "T_1", body: "reply" }],
    });
    await expect(call).rejects.toThrow(
      /SAFETY ALERT: .* in review REV_OTHER with state "PENDING" instead of the pending review REV_1/,
    );
  });
});

describe("PR scoping", () => {
  const scoped: GitHubReviewClientOptions = { scope: PR };
  const otherPr = { owner: "octo", repo: "hello", pullNumber: 2 };
  const otherRepo = { owner: "evil", repo: "hello", pullNumber: 1 };

  it("refuses out-of-scope input on every PR-targeting method", async () => {
    const { client, gql, octokit } = makeClient({
      ...scoped,
      allowSubmit: ["comment"],
      submitBody: "P",
      imageUploadDir: tmpdir(),
    });
    for (const input of [otherPr, otherRepo]) {
      await expect(client.getPullRequestReviewContext(input)).rejects.toThrow(/scoped to/);
      await expect(client.listPendingReview(input)).rejects.toThrow(/scoped to/);
      await expect(
        client.addReviewComments({ ...input, comments: [{ path: "a", body: "b", line: 1 }] }),
      ).rejects.toThrow(/scoped to/);
      await expect(
        client.replyToReviewThreads({ ...input, replies: [{ threadId: "T_1", body: "b" }] }),
      ).rejects.toThrow(/scoped to/);
      await expect(
        client.modifyReviewComment({ ...input, commentId: "C_1", action: "delete" }),
      ).rejects.toThrow(/scoped to/);
      await expect(client.deletePendingReview(input)).rejects.toThrow(/scoped to/);
      await expect(client.submitReview({ ...input, action: "comment" })).rejects.toThrow(
        /scoped to/,
      );
      await expect(client.uploadImage({ ...input, file: "shot.png" })).rejects.toThrow(/scoped to/);
    }
    expect(gql).not.toHaveBeenCalled();
    expect(octokit.request).not.toHaveBeenCalled();
  });

  it("matches owner and repo case-insensitively", async () => {
    const { client } = makeClient(scoped);
    await expect(
      client.listPendingReview({ owner: "Octo", repo: "HELLO", pullNumber: 1 }),
    ).resolves.toBeNull();
  });
});

describe("resolveReviewThread safety gate", () => {
  function threadNode(overrides: Record<string, unknown> = {}) {
    return {
      isResolved: false,
      pullRequest: { number: 1, repository: { name: "hello", owner: { login: "octo" } } },
      comments: { nodes: [{ author: { login: "bot" } }] },
      ...overrides,
    };
  }

  it("refuses when resolving is not enabled", async () => {
    const { client, gql } = makeClient();
    await expect(client.resolveReviewThread("T_1")).rejects.toThrow(/not allowed/);
    expect(gql).not.toHaveBeenCalled();
  });

  it("refuses threads started by someone else", async () => {
    const gql = gqlBySubstring({
      "node(id: $threadId)": {
        node: threadNode({ comments: { nodes: [{ author: { login: "alice" } }] } }),
      },
    });
    const { client } = makeClient({ allowResolve: true }, { gql });
    await expect(client.resolveReviewThread("T_1")).rejects.toThrow(
      /not authored by the authenticated user/,
    );
    expect(gql).toHaveBeenCalledTimes(1); // lookup only, no mutation
  });

  it("resolves the authenticated user's own thread", async () => {
    const gql = gqlBySubstring({
      "node(id: $threadId)": { node: threadNode() },
      "resolveReviewThread(input": {
        resolveReviewThread: { thread: { id: "T_1", isResolved: true } },
      },
    });
    const { client } = makeClient({ allowResolve: true }, { gql });
    await expect(client.resolveReviewThread("T_1")).resolves.toEqual({
      id: "T_1",
      isResolved: true,
    });
  });

  it("is a no-op for an already resolved own thread", async () => {
    const gql = gqlBySubstring({
      "node(id: $threadId)": { node: threadNode({ isResolved: true }) },
    });
    const { client } = makeClient({ allowResolve: true }, { gql });
    await expect(client.resolveReviewThread("T_1")).resolves.toEqual({
      id: "T_1",
      isResolved: true,
    });
    expect(gql).toHaveBeenCalledTimes(1);
  });

  it("refuses threads on a different PR when scoped", async () => {
    const gql = gqlBySubstring({
      "node(id: $threadId)": {
        node: threadNode({
          pullRequest: { number: 99, repository: { name: "hello", owner: { login: "octo" } } },
        }),
      },
    });
    const { client } = makeClient({ allowResolve: true, scope: PR }, { gql });
    await expect(client.resolveReviewThread("T_1")).rejects.toThrow(/scoped to/);
  });

  it("fails for unknown thread ids", async () => {
    const gql = gqlBySubstring({ "node(id: $threadId)": { node: null } });
    const { client } = makeClient({ allowResolve: true }, { gql });
    await expect(client.resolveReviewThread("T_1")).rejects.toThrow(/not found/);
  });
});

describe("uploadImage", () => {
  const PNG_BYTES = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("data")]);
  const ASSET_URL = "https://github.com/user-attachments/assets/0f1e2d3c";
  const REPOSITORY = { databaseId: 4242, viewerPermission: "WRITE", pullRequest: { id: "PR" } };
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "review-guard-upload-"));
    await writeFile(path.join(dir, "login error.png"), PNG_BYTES);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  function uploadSetup(repository: Record<string, unknown> = REPOSITORY) {
    const gql = gqlBySubstring({ viewerPermission: { repository } });
    const octokit = makeOctokitStub();
    octokit.request.mockResolvedValue({ status: 201, data: { url: ASSET_URL } });
    return makeClient({ imageUploadDir: dir }, { gql, octokit });
  }

  const upload = (client: GitHubReviewClient, extra: { alt?: string } = {}) =>
    client.uploadImage({ ...PR, file: "login error.png", ...extra });

  /** An HTTP error response as Octokit reports it. */
  function responseError(status: number, data: unknown, headers: Record<string, string> = {}) {
    return Object.assign(new Error("request failed"), { status, response: { data, headers } });
  }

  /** Lets the test fire the upload deadline instead of waiting for it. */
  function controlDeadline() {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    return { controller, timeout };
  }

  /** A request that only settles once its abort signal fires, like a silent endpoint. */
  function hangUntilAborted(_route: unknown, params?: unknown): Promise<never> {
    const { signal } = (params as { request: { signal: AbortSignal } }).request;
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  }

  it("refuses when uploads are not enabled", async () => {
    const { client, gql, octokit } = makeClient();
    await expect(upload(client)).rejects.toThrow(/not allowed/);
    expect(gql).not.toHaveBeenCalled();
    expect(octokit.request).not.toHaveBeenCalled();
  });

  it("refuses a path instead of a file name before any request", async () => {
    const { client, gql, octokit } = uploadSetup();
    for (const file of ["../elsewhere.png", "/etc/hostname", "sub/login error.png"]) {
      await expect(client.uploadImage({ ...PR, file })).rejects.toThrow(/is not a file name/);
    }
    expect(gql).not.toHaveBeenCalled();
    expect(octokit.request).not.toHaveBeenCalled();
  });

  it("opens the directory once, so a symlink retargeted later has no effect", async () => {
    const elsewhere = await mkdtemp(path.join(tmpdir(), "review-guard-elsewhere-"));
    await writeFile(path.join(elsewhere, "private.png"), PNG_BYTES);
    const link = `${dir}-link`;
    await symlink(dir, link);
    try {
      const { client, octokit } = makeClient({ imageUploadDir: link });
      expect(client.imageUploadDirectory).toBe(await realpath(dir));

      await rm(link);
      await symlink(elsewhere, link);
      await expect(client.uploadImage({ ...PR, file: "private.png" })).rejects.toThrow(
        "private.png does not exist in the image directory.",
      );
      expect(octokit.request).not.toHaveBeenCalled();
    } finally {
      await rm(link, { force: true });
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("posts the raw image to the attachment endpoint of the PR's repository", async () => {
    const { client, gql, octokit } = uploadSetup();
    await upload(client);

    expect(gql.mock.calls[0][1]).toMatchObject({ owner: "octo", repo: "hello", number: 1 });
    expect(octokit.request).toHaveBeenCalledTimes(1);
    const [route, params] = octokit.request.mock.calls[0] as [string, Record<string, unknown>];
    expect(route).toBe(
      "POST https://uploads.github.com/user-attachments/assets{?name,content_type,repository_id}",
    );
    expect(params).toMatchObject({
      name: "login error.png",
      content_type: "image/png",
      repository_id: 4242,
      headers: { "content-type": "application/octet-stream" },
    });
    expect(params.data).toEqual(PNG_BYTES);
  });

  it("returns the asset URL and Markdown with the file name as default alt text", async () => {
    const { client } = uploadSetup();
    await expect(upload(client)).resolves.toEqual({
      url: ASSET_URL,
      markdown: `![login error](${ASSET_URL})`,
    });
  });

  it("uses the given alt text", async () => {
    const { client } = uploadSetup();
    const result = await upload(client, { alt: "Broken [x]" });
    expect(result.markdown).toBe(`![Broken \\[x\\]](${ASSET_URL})`);
  });

  it.each(["READ", "TRIAGE"])("refuses %s permission before uploading", async (permission) => {
    const { client, octokit } = uploadSetup({ ...REPOSITORY, viewerPermission: permission });
    await expect(upload(client)).rejects.toThrow(
      `Uploading images needs write access to octo/hello (current permission: ${permission}). ` +
        "Do not retry. Describe the issue in text instead.",
    );
    expect(octokit.request).not.toHaveBeenCalled();
  });

  it("leaves a missing permission to the endpoint", async () => {
    const { client, octokit } = uploadSetup({ ...REPOSITORY, viewerPermission: null });
    await upload(client);
    expect(octokit.request).toHaveBeenCalledTimes(1);
  });

  it("fails for an unknown pull request", async () => {
    const { client, octokit } = uploadSetup({ ...REPOSITORY, pullRequest: null });
    await expect(upload(client)).rejects.toThrow(/not found/);
    expect(octokit.request).not.toHaveBeenCalled();
  });

  describe("rate limit", () => {
    /** Freezes the limiter's clock, so all calls fall into the same minute. */
    const freezeClock = (now = 1_000_000) => vi.spyOn(performance, "now").mockReturnValue(now);

    it("refuses the 6th upload within a minute without any request", async () => {
      freezeClock();
      const { client, gql, octokit } = uploadSetup();
      for (let i = 0; i < 5; i++) await upload(client);

      await expect(upload(client)).rejects.toThrow(
        "Image upload limit reached (5 per minute). The next upload is possible in 60 seconds. " +
          "Describe issues in text until then.",
      );
      expect(gql).toHaveBeenCalledTimes(5);
      expect(octokit.request).toHaveBeenCalledTimes(5);
    });

    it("refuses the 21st upload within an hour", async () => {
      const clock = freezeClock(0);
      const { client } = uploadSetup();
      for (const minute of [0, 1, 2, 3]) {
        clock.mockReturnValue(minute * 60_000);
        for (let i = 0; i < 5; i++) await upload(client);
      }
      clock.mockReturnValue(4 * 60_000);
      await expect(upload(client)).rejects.toThrow(
        "Image upload limit reached (20 per hour). The next upload is possible in 56 minutes.",
      );
    });

    it("does not count calls refused before contacting GitHub", async () => {
      freezeClock();
      const { client, octokit } = uploadSetup();
      for (let i = 0; i < 20; i++) {
        await expect(client.uploadImage({ ...PR, file: "missing.png" })).rejects.toThrow(
          /does not exist/,
        );
      }
      await expect(upload(client)).resolves.toMatchObject({ url: ASSET_URL });
      expect(octokit.request).toHaveBeenCalledTimes(1);
    });

    it("counts failed uploads, so retry loops are held back too", async () => {
      freezeClock();
      const { client, octokit } = uploadSetup();
      octokit.request.mockRejectedValue(responseError(502, "Bad gateway"));
      for (let i = 0; i < 5; i++) {
        await expect(upload(client)).rejects.toThrow(/failed to process/);
      }
      await expect(upload(client)).rejects.toThrow(/limit reached/);
      expect(octokit.request).toHaveBeenCalledTimes(5);
    });
  });

  describe("when the endpoint misbehaves", () => {
    it("gives both requests one 30 second deadline", async () => {
      const { timeout } = controlDeadline();
      const { client, gql, octokit } = uploadSetup();
      await upload(client);
      expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
      const signal = (gql.mock.calls[0][1] as { request: { signal: AbortSignal } }).request.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(octokit.request.mock.calls[0][1]).toMatchObject({ request: { signal } });
    });

    it("gives up on an upload that never answers", async () => {
      const { controller } = controlDeadline();
      const { client, octokit } = uploadSetup();
      octokit.request.mockImplementation(hangUntilAborted);
      const pending = upload(client);
      await vi.waitFor(() => expect(octokit.request).toHaveBeenCalled());
      controller.abort();
      await expect(pending).rejects.toThrow(
        /did not answer the image upload within 30 seconds\. .* Do not retry/,
      );
    });

    const writeLargeImage = () =>
      writeFile(
        path.join(dir, "large.png"),
        Buffer.concat([PNG_BYTES, Buffer.alloc(2.5 * 1024 * 1024 - PNG_BYTES.length)]),
      );

    it("suggests one retry with a small image when a large upload never answers", async () => {
      const { controller } = controlDeadline();
      const { client, octokit } = uploadSetup();
      await writeLargeImage();
      octokit.request.mockImplementation(hangUntilAborted);
      const pending = client.uploadImage({ ...PR, file: "large.png" });
      await vi.waitFor(() => expect(octokit.request).toHaveBeenCalled());
      controller.abort();
      await expect(pending).rejects.toThrow(
        "GitHub did not answer the upload of the 2.5 MB image within 30 seconds. " +
          "The connection may be too slow for its size, or the undocumented upload endpoint " +
          "may be unavailable. Retry once with an image under 1 MB, or describe the issue in text instead.",
      );
    });

    // No image data was sent, so its size cannot be the reason.
    it("gives up on a repository lookup that never answers, whatever the image size", async () => {
      const { controller } = controlDeadline();
      const gql: GqlMock = vi.fn(hangUntilAborted);
      const octokit = makeOctokitStub();
      const { client } = makeClient({ imageUploadDir: dir }, { gql, octokit });
      await writeLargeImage();
      const pending = client.uploadImage({ ...PR, file: "large.png" });
      await vi.waitFor(() => expect(gql).toHaveBeenCalled());
      controller.abort();
      await expect(pending).rejects.toThrow(
        /did not answer the image upload within 30 seconds\. .* Do not retry/,
      );
      expect(octokit.request).not.toHaveBeenCalled();
    });

    it("gives up on a response body that never ends", async () => {
      const { controller } = controlDeadline();
      const { client, octokit } = uploadSetup();
      // Octokit swallows the abort while reading the body and returns what it has.
      octokit.request.mockImplementation(() => {
        controller.abort();
        return Promise.resolve({ status: 201, data: "" });
      });
      await expect(upload(client)).rejects.toThrow(/did not answer the image upload/);
    });

    it("explains an unreachable endpoint", async () => {
      const { client, octokit } = uploadSetup();
      // Octokit reports network failures as status 500 without a response.
      octokit.request.mockRejectedValue(
        Object.assign(new Error("getaddrinfo ENOTFOUND uploads.github.com"), { status: 500 }),
      );
      await expect(upload(client)).rejects.toThrow(
        "Could not reach GitHub's image upload endpoint (getaddrinfo ENOTFOUND uploads.github.com). Do not retry.",
      );
    });

    it.each([
      [
        404,
        { message: "Not Found" },
        {},
        /Either the token may not upload .* no longer exists\. .*Pull requests: write\. .*Do not retry/,
      ],
      [
        403,
        { message: "Resource not accessible by personal access token" },
        {},
        /^GitHub refused the image upload \(403: Resource not accessible by personal access token\)\. The token may not upload\. Uploads need write access to the repository, and a fine-grained token also needs Pull requests: write\. .*Do not retry/,
      ],
      [410, "<html>gone</html>", {}, /refused the image upload \(410\)\. .*may have changed/],
      [
        422,
        { message: "Bad content type" },
        {},
        /^GitHub rejected the image \(422: Bad content type\)\. Do not retry\. Describe the issue in text instead\.$/,
      ],
      [422, "", {}, /^GitHub rejected the image \(422\)\. Do not retry\./],
      [
        429,
        { message: "slow down" },
        { "retry-after": "30" },
        /rate limited\. Retry after 30 seconds, or describe/,
      ],
      [
        502,
        "<html><body>Bad gateway</body></html>",
        {},
        /^GitHub failed to process the image upload \(502\)\. Retry later/,
      ],
    ])("explains a %i response", async (status, data, headers, expected) => {
      const { client, octokit } = uploadSetup();
      octokit.request.mockRejectedValue(responseError(status, data, headers));
      const error = (await upload(client).catch((e: unknown) => e)) as GitHubApiError;
      expect(error).toBeInstanceOf(GitHubApiError);
      expect(error.message).toMatch(expected);
      expect(error.message).not.toContain("<html>");
      expect(error.status).toBe(status);
    });

    it("shortens a long error message from GitHub", async () => {
      const { client, octokit } = uploadSetup();
      octokit.request.mockRejectedValue(responseError(400, { message: "x".repeat(5000) }));
      const error = (await upload(client).catch((e: unknown) => e)) as GitHubApiError;
      expect(error.message.length).toBeLessThan(400);
    });

    it.each([
      ["no body", ""],
      ["an HTML page", "<html>Sign in</html>"],
      ["JSON without url", { href: ASSET_URL }],
      ["a relative URL", { url: "/user-attachments/assets/1" }],
      ["a plain http URL", { url: "http://github.com/user-attachments/assets/1" }],
      ["a foreign host", { url: "https://github.com.evil.test/assets/1" }],
      ["a script URL", { url: "javascript:alert(1)" }],
      ["a bare host", { url: "https://github.com/" }],
    ])("refuses a success response with %s", async (_name, data) => {
      const { client, octokit } = uploadSetup();
      octokit.request.mockResolvedValue({ status: 201, data });
      await expect(upload(client)).rejects.toThrow(
        /answered without an asset URL \(status 201\)\. .*may have changed\. Do not retry/,
      );
    });

    it("accepts an asset URL on a githubusercontent.com host", async () => {
      const { client, octokit } = uploadSetup();
      const url = "https://private-user-images.githubusercontent.com/1/2.png";
      octokit.request.mockResolvedValue({ status: 201, data: { url } });
      await expect(upload(client)).resolves.toMatchObject({ url });
    });
  });
});

describe("capability getters", () => {
  it("returns defensive copies", () => {
    const { client } = makeClient({ allowSubmit: ["comment"], scope: PR });
    client.allowedSubmitActions.push("approve");
    expect(client.allowedSubmitActions).toEqual(["comment"]);
    client.scopedPullRequest!.pullNumber = 999;
    expect(client.scopedPullRequest).toEqual(PR);
  });

  it("errors are GitHubApiError instances", async () => {
    const { client } = makeClient();
    await expect(client.submitReview({ ...PR, action: "comment" })).rejects.toBeInstanceOf(
      GitHubApiError,
    );
  });
});
