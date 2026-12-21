import { spawnSync } from 'node:child_process';
import { AsdlcError } from '../errors.js';
import { git } from '../git.js';
import { parseRemoteUrl } from '../remote.js';

export const PULL_REQUEST_THREADS_QUERY = `
query PullRequestReviewThreads($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewDecision
      state
      mergedAt
      isDraft
      baseRefName
      headRefOid
      headRefName
      title
      url
      labels(first: 50) { nodes { name } }
      commits(last: 1) { nodes { commit { committedDate, oid } } }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(last: 20) {
            pageInfo { hasPreviousPage }
            nodes {
              id
              databaseId
              author { login }
              body
              createdAt
            }
          }
        }
      }
    }
  }
}`.trim();

const REPLY_THREAD_MUTATION =
  'mutation ReplyThread($threadId: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) { comment { id } } }';

const RESOLVE_THREAD_MUTATION =
  'mutation ResolveThread($threadId: ID!) { resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } } }';

function defaultExec(repoRoot) {
  return (cmd, args) => spawnSync(cmd, args, {
    cwd: repoRoot || process.cwd(),
    encoding: 'utf8',
    timeout: 10000,
  });
}

function normalizeThread(t) {
  const comments = Array.isArray(t?.comments?.nodes)
    ? t.comments.nodes
    : (Array.isArray(t?.comments) ? t.comments : []);
  return {
    id: t?.id ?? null,
    isResolved: Boolean(t?.isResolved),
    isOutdated: Boolean(t?.isOutdated),
    path: t?.path ?? null,
    line: t?.line ?? null,
    originalLine: t?.originalLine ?? null,
    comments,
  };
}

function resolveOwnerRepo(repoRoot, remoteUrl) {
  const url = remoteUrl || (repoRoot ? git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true }) : '');
  const parsed = parseRemoteUrl(url);
  if (!parsed?.repoPath) return { owner: '', repo: '' };
  const parts = parsed.repoPath.split('/').filter(Boolean);
  if (parts.length < 2) return { owner: '', repo: '' };
  return {
    owner: parts.slice(0, -1).join('/'),
    repo: parts[parts.length - 1],
  };
}

export function createGitHubAdapter({ repoRoot = null, remoteUrl = null, exec = null } = {}) {
  const run = exec || defaultExec(repoRoot);

  function ensureOk(res, code, context) {
    if (!res || res.status !== 0) {
      const detail = (res?.stderr || res?.stdout || res?.error?.message || '').trim();
      throw new AsdlcError(`${context} failed${detail ? `: ${detail}` : ''}`, {
        code,
        exitCode: 1,
        detail,
      });
    }
  }

  return {
    platform: 'github',

    fetchThreads({ pr, owner: explicitOwner, repo: explicitRepo }) {
      const prRef = String(pr ?? '').replace(/^#/, '');
      const prNum = Number(prRef);
      if (!prRef || !Number.isFinite(prNum) || prNum <= 0) {
        throw new AsdlcError(`Invalid PR number: ${pr}`, { code: 'PR_FETCH_FAILED', exitCode: 1 });
      }

      const resolved = resolveOwnerRepo(repoRoot, remoteUrl);
      const owner = explicitOwner ?? resolved.owner;
      const repo = explicitRepo ?? resolved.repo;

      const gqlRes = run('gh', [
        'api', 'graphql',
        '-f', `owner=${owner}`,
        '-f', `repo=${repo}`,
        '-F', `number=${prNum}`,
        '-f', `query=${PULL_REQUEST_THREADS_QUERY}`,
      ]);
      ensureOk(gqlRes, 'PR_FETCH_FAILED', `gh api graphql for PR #${prNum}`);

      let gqlJson;
      try {
        gqlJson = JSON.parse(gqlRes.stdout || '{}');
      } catch (err) {
        throw new AsdlcError(`Failed to parse GitHub GraphQL response: ${err.message}`, {
          code: 'PR_FETCH_FAILED',
          exitCode: 1,
        });
      }
      if (Array.isArray(gqlJson.errors) && gqlJson.errors.length > 0) {
        throw new AsdlcError(`GitHub GraphQL error: ${gqlJson.errors[0]?.message || 'unknown error'}`, {
          code: 'PR_FETCH_FAILED',
          exitCode: 1,
        });
      }

      const prNode = gqlJson?.data?.repository?.pullRequest;
      if (!prNode) {
        throw new AsdlcError(`PR #${prNum} not found or inaccessible on GitHub`, {
          code: 'PR_FETCH_FAILED',
          exitCode: 1,
        });
      }

      const viewRes = run('gh', ['pr', 'view', prRef, '--json', 'comments,reviews,reviewDecision,state,isDraft,mergedAt,baseRefName,title,url,labels']);
      ensureOk(viewRes, 'PR_FETCH_FAILED', `gh pr view for PR #${prRef}`);

      let viewJson;
      try {
        viewJson = JSON.parse(viewRes.stdout || '{}');
      } catch (err) {
        throw new AsdlcError(`Failed to parse gh pr view response: ${err.message}`, {
          code: 'PR_FETCH_FAILED',
          exitCode: 1,
        });
      }

      const rawThreads = prNode.reviewThreads?.nodes || [];
      const hasNextPage = Boolean(prNode.reviewThreads?.pageInfo?.hasNextPage);
      const issueComments = Array.isArray(viewJson?.comments) ? viewJson.comments : [];
      const reviews = Array.isArray(viewJson?.reviews) ? viewJson.reviews : [];
      const reviewDecision = prNode.reviewDecision || viewJson?.reviewDecision || null;

      const warnings = [];
      if (hasNextPage || rawThreads.length >= 100) {
        warnings.push('[WARN] GitHub reviewThreads reached the 100-thread cap; results may be truncated.');
      }
      for (const t of rawThreads) {
        const count = Array.isArray(t?.comments?.nodes) ? t.comments.nodes.length : (Array.isArray(t?.comments) ? t.comments.length : 0);
        if (t?.comments?.pageInfo?.hasPreviousPage || count >= 20) {
          warnings.push(`[WARN] GitHub review thread ${t?.id || 'unknown'} reached the 20-comment cap; earlier comments may be truncated.`);
        }
      }

      const rawLabels = prNode.labels?.nodes ?? viewJson?.labels ?? [];
      const labels = (Array.isArray(rawLabels) ? rawLabels : [])
        .map((l) => (typeof l === 'string' ? l : l?.name))
        .filter(Boolean);

      return {
        reviewDecision,
        state: prNode.state || viewJson?.state || null,
        mergedAt: prNode.mergedAt || viewJson?.mergedAt || null,
        isDraft: typeof prNode.isDraft === 'boolean' ? prNode.isDraft : Boolean(viewJson?.isDraft),
        baseRefName: prNode.baseRefName || viewJson?.baseRefName || null,
        headRefName: prNode.headRefName || null,
        headRefOid: prNode.headRefOid || null,
        title: prNode.title || viewJson?.title || null,
        url: prNode.url || viewJson?.url || null,
        labels,
        reviewThreads: rawThreads,
        threads: rawThreads.map(normalizeThread),
        issueComments,
        reviews,
        warnings,
      };
    },

    replyThread({ threadId, body }) {
      const res = run('gh', [
        'api', 'graphql',
        '-f', `query=${REPLY_THREAD_MUTATION}`,
        '-f', `threadId=${threadId}`,
        '-f', `body=${body}`,
      ]);
      ensureOk(res, 'FORGE_MUTATION_FAILED', `replyThread (${threadId})`);
      if (res.stdout) {
        try {
          const parsed = JSON.parse(res.stdout);
          if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
            throw new AsdlcError(`replyThread (${threadId}) GraphQL error: ${parsed.errors[0]?.message || 'unknown error'}`, {
              code: 'FORGE_MUTATION_FAILED',
              exitCode: 1,
            });
          }
        } catch (err) {
          if (err instanceof AsdlcError) throw err;
        }
      }
      return { threadId, replied: true };
    },

    resolveThread({ threadId }) {
      const res = run('gh', [
        'api', 'graphql',
        '-f', `query=${RESOLVE_THREAD_MUTATION}`,
        '-f', `threadId=${threadId}`,
      ]);
      ensureOk(res, 'FORGE_MUTATION_FAILED', `resolveThread (${threadId})`);
      if (res.stdout) {
        try {
          const parsed = JSON.parse(res.stdout);
          if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
            throw new AsdlcError(`resolveThread (${threadId}) GraphQL error: ${parsed.errors[0]?.message || 'unknown error'}`, {
              code: 'FORGE_MUTATION_FAILED',
              exitCode: 1,
            });
          }
        } catch (err) {
          if (err instanceof AsdlcError) throw err;
        }
      }
      return { threadId, resolved: true };
    },

    addLabel({ pr, label }) {
      const prRef = String(pr ?? '').replace(/^#/, '');
      const res = run('gh', ['pr', 'edit', prRef, '--add-label', label]);
      ensureOk(res, 'FORGE_MUTATION_FAILED', `addLabel (${label})`);
      return { pr: prRef, label };
    },

    postComment({ pr, body }) {
      const prRef = String(pr ?? '').replace(/^#/, '');
      const res = run('gh', ['pr', 'comment', prRef, '--body', body]);
      ensureOk(res, 'FORGE_MUTATION_FAILED', `postComment (PR #${prRef})`);
      return { pr: prRef, commented: true };
    },

    markReady({ pr }) {
      const prRef = String(pr ?? '').replace(/^#/, '');
      const res = run('gh', ['pr', 'ready', prRef]);
      ensureOk(res, 'FORGE_MUTATION_FAILED', `markReady (PR #${prRef})`);
      return { pr: prRef, ready: true };
    },
  };
}
