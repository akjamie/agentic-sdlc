import { spawnSync } from 'node:child_process';
import { AsdlcError } from '../errors.js';
import { git } from '../git.js';
import { parseRemoteUrl } from '../remote.js';

function defaultExec(repoRoot) {
  return (cmd, args) => spawnSync(cmd, args, {
    cwd: repoRoot || process.cwd(),
    encoding: 'utf8',
    timeout: 10000,
  });
}

function resolveGitLabContext(repoRoot, remoteUrl) {
  const url = remoteUrl || (repoRoot ? git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true }) : '');
  const parsed = parseRemoteUrl(url, { platform: 'gitlab' });
  if (!parsed?.repoPath) {
    return { apiBase: 'https://gitlab.com/api/v4', projectPath: '', encodedProject: '' };
  }
  return {
    apiBase: `${parsed.protocol}//${parsed.host}/api/v4`,
    projectPath: parsed.repoPath,
    encodedProject: encodeURIComponent(parsed.repoPath),
  };
}

function normalizeGitLabDiscussion(d) {
  const rawNotes = Array.isArray(d?.notes) ? d.notes : [];
  const userNotes = rawNotes.filter((n) => !n?.system);
  const first = userNotes[0] || rawNotes[0] || {};
  const resolvable = userNotes.filter((n) => n?.resolvable);
  const isResolved = resolvable.length > 0 && resolvable.every((n) => Boolean(n.resolved));

  return {
    id: d?.id != null ? String(d.id) : null,
    isResolved,
    path: first?.position?.new_path ?? first?.position?.old_path ?? null,
    line: first?.position?.new_line ?? first?.position?.old_line ?? null,
    comments: userNotes.map((n) => ({
      author: { login: n?.author?.username || n?.author?.login || 'unknown' },
      body: n?.body || '',
    })),
  };
}

export function createGitLabAdapter({ repoRoot = null, remoteUrl = null, exec = null } = {}) {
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
    platform: 'gitlab',
    resolveProject: () => resolveGitLabContext(repoRoot, remoteUrl),

    fetchThreads({ pr, projectPath: explicitProject } = {}) {
      const mrRef = String(pr ?? '').replace(/^!/, '').replace(/^#/, '');
      const mrNum = Number(mrRef);
      if (!mrRef || !Number.isFinite(mrNum) || mrNum <= 0) {
        throw new AsdlcError(`Invalid MR IID: ${pr}`, { code: 'PR_FETCH_FAILED', exitCode: 1 });
      }

      const ctx = resolveGitLabContext(repoRoot, remoteUrl);
      const encoded = explicitProject ? encodeURIComponent(explicitProject) : (ctx.encodedProject || 'unknown');

      const discRes = run('glab', [
        'api',
        `projects/${encoded}/merge_requests/${mrNum}/discussions?per_page=100`,
      ]);
      ensureOk(discRes, 'PR_FETCH_FAILED', `glab api discussions for MR !${mrNum}`);

      let discussions;
      try {
        discussions = JSON.parse(discRes.stdout || '[]');
      } catch (err) {
        throw new AsdlcError(`Failed to parse GitLab discussions response: ${err.message}`, {
          code: 'PR_FETCH_FAILED',
          exitCode: 1,
        });
      }
      if (!Array.isArray(discussions)) {
        discussions = Array.isArray(discussions?.discussions) ? discussions.discussions : [];
      }

      const mrRes = run('glab', ['api', `projects/${encoded}/merge_requests/${mrNum}`]);
      ensureOk(mrRes, 'PR_FETCH_FAILED', `glab api MR !${mrNum}`);

      let mrJson;
      try {
        mrJson = JSON.parse(mrRes.stdout || '{}');
      } catch (err) {
        throw new AsdlcError(`Failed to parse GitLab MR response: ${err.message}`, {
          code: 'PR_FETCH_FAILED',
          exitCode: 1,
        });
      }

      const threads = [];
      const issueComments = [];
      for (const d of discussions) {
        const normalized = normalizeGitLabDiscussion(d);
        const notes = Array.isArray(d?.notes) ? d.notes.filter((n) => !n?.system) : [];
        if (notes.length === 0) continue;
        const hasPositionOrResolvable = notes.some((n) => Boolean(n?.position) || Boolean(n?.resolvable));
        if (hasPositionOrResolvable) {
          threads.push(normalized);
        } else {
          for (const c of normalized.comments) {
            issueComments.push(c);
          }
        }
      }

      const warnings = [];
      if (discussions.length >= 100) {
        warnings.push('[WARN] GitLab MR discussions reached the 100-thread cap; results may be truncated.');
      }

      const reviewDecision = mrJson?.approved === true ? 'APPROVED' : null;
      return {
        reviewDecision,
        state: mrJson?.state || null,
        mergedAt: mrJson?.merged_at || null,
        isDraft: Boolean(mrJson?.draft || mrJson?.work_in_progress),
        baseRefName: mrJson?.target_branch || null,
        headRefName: mrJson?.source_branch || null,
        headRefOid: mrJson?.sha || mrJson?.diff_refs?.head_sha || null,
        title: mrJson?.title || null,
        url: mrJson?.web_url || null,
        labels: Array.isArray(mrJson?.labels) ? mrJson.labels : [],
        reviewThreads: threads,
        threads,
        issueComments,
        reviews: [],
        warnings,
      };
    },

    replyThread({ pr, threadId, body, projectPath: explicitProject } = {}) {
      const mrRef = String(pr ?? '').replace(/^!/, '').replace(/^#/, '');
      const ctx = resolveGitLabContext(repoRoot, remoteUrl);
      const encoded = explicitProject ? encodeURIComponent(explicitProject) : (ctx.encodedProject || 'unknown');
      const res = run('glab', [
        'api', '-X', 'POST',
        `projects/${encoded}/merge_requests/${mrRef}/discussions/${threadId}/notes`,
        '-f', `body=${body}`,
      ]);
      ensureOk(res, 'FORGE_MUTATION_FAILED', `replyThread (${threadId})`);
      return { threadId, replied: true };
    },

    resolveThread({ pr, threadId, projectPath: explicitProject } = {}) {
      const mrRef = String(pr ?? '').replace(/^!/, '').replace(/^#/, '');
      const ctx = resolveGitLabContext(repoRoot, remoteUrl);
      const encoded = explicitProject ? encodeURIComponent(explicitProject) : (ctx.encodedProject || 'unknown');
      const res = run('glab', [
        'api', '-X', 'PUT',
        `projects/${encoded}/merge_requests/${mrRef}/discussions/${threadId}`,
        '-f', 'resolved=true',
      ]);
      ensureOk(res, 'FORGE_MUTATION_FAILED', `resolveThread (${threadId})`);
      return { threadId, resolved: true };
    },

    addLabel({ pr, label } = {}) {
      const mrRef = String(pr ?? '').replace(/^!/, '').replace(/^#/, '');
      const res = run('glab', ['mr', 'update', mrRef, '--label', label]);
      ensureOk(res, 'FORGE_MUTATION_FAILED', `addLabel (${label})`);
      return { pr: mrRef, label };
    },

    postComment({ pr, body } = {}) {
      const mrRef = String(pr ?? '').replace(/^!/, '').replace(/^#/, '');
      const res = run('glab', ['mr', 'note', mrRef, '--message', body]);
      ensureOk(res, 'FORGE_MUTATION_FAILED', `postComment (MR !${mrRef})`);
      return { pr: mrRef, commented: true };
    },

    markReady({ pr } = {}) {
      const mrRef = String(pr ?? '').replace(/^!/, '').replace(/^#/, '');
      const res = run('glab', ['mr', 'update', mrRef, '--ready']);
      ensureOk(res, 'FORGE_MUTATION_FAILED', `markReady (MR !${mrRef})`);
      return { pr: mrRef, ready: true };
    },
  };
}
