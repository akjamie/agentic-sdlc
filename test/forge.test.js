import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createForgeAdapter } from '../src/lib/forge/index.js';

const FORGE_METHODS = ['fetchThreads', 'replyThread', 'resolveThread', 'addLabel', 'postComment', 'markReady'];
const failingExec = () => ({ status: 1, stdout: '', stderr: 'boom' });

export function runForgeContract(label, makeAdapter) {
  test(`ForgeAdapter contract [${label}]: exposes the six forge operations`, () => {
    const adapter = makeAdapter({ exec: () => ({ status: 0, stdout: '{}', stderr: '' }) });
    for (const m of FORGE_METHODS) assert.equal(typeof adapter[m], 'function', `missing ${m}`);
  });

  test(`ForgeAdapter contract [${label}]: any fetch failure (even partial) throws PR_FETCH_FAILED`, async () => {
    const adapter = makeAdapter({ exec: failingExec });
    await assert.rejects(async () => adapter.fetchThreads({ pr: 7 }), (e) => e.code === 'PR_FETCH_FAILED');

    let n = 0;
    const partial = makeAdapter({
      exec: () => (n++ === 0 ? { status: 0, stdout: '{"data":{}}', stderr: '' } : { status: 1, stdout: '', stderr: 'boom' }),
    });
    await assert.rejects(async () => partial.fetchThreads({ pr: 7 }), (e) => e.code === 'PR_FETCH_FAILED');
  });

  test(`ForgeAdapter contract [${label}]: reply/resolve/label/comment/ready failures throw FORGE_MUTATION_FAILED`, async () => {
    const adapter = makeAdapter({ exec: failingExec });
    await assert.rejects(async () => adapter.replyThread({ pr: 7, threadId: 'T1', body: 'x' }), (e) => e.code === 'FORGE_MUTATION_FAILED');
    await assert.rejects(async () => adapter.resolveThread({ pr: 7, threadId: 'T1' }), (e) => e.code === 'FORGE_MUTATION_FAILED');
    await assert.rejects(async () => adapter.addLabel({ pr: 7, label: 'x' }), (e) => e.code === 'FORGE_MUTATION_FAILED');
    await assert.rejects(async () => adapter.postComment({ pr: 7, body: 'x' }), (e) => e.code === 'FORGE_MUTATION_FAILED');
    await assert.rejects(async () => adapter.markReady({ pr: 7 }), (e) => e.code === 'FORGE_MUTATION_FAILED');
  });

  test(`ForgeAdapter contract [${label}]: reaching the 100-thread cap warns instead of silently truncating`, async () => {
    const payload = label === 'gitlab'
      ? JSON.stringify(Array.from({ length: 100 }, (_, i) => ({
          id: `disc_${i}`,
          notes: [{ author: { username: 'alice' }, body: 'hi', resolvable: true, resolved: false, position: { new_path: 'a.js', new_line: 1 } }],
        })))
      : JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewDecision: null,
                reviewThreads: {
                  nodes: Array.from({ length: 100 }, (_, i) => ({
                    id: `T${i}`,
                    isResolved: false,
                    comments: { nodes: [{ author: { login: 'alice' }, body: 'hi' }] },
                  })),
                },
              },
            },
          },
        });
    const adapter = makeAdapter({ exec: () => ({ status: 0, stdout: payload, stderr: '' }) });
    const res = await adapter.fetchThreads({ pr: 7 });
    assert.ok(res.warnings.some((w) => /\b100\b/.test(w)), 'expected a [WARN] mentioning the 100 cap');
  });
}

runForgeContract('github', (deps) => createForgeAdapter({ platform: 'github', ...deps }));
runForgeContract('gitlab', (deps) => createForgeAdapter({ platform: 'gitlab', ...deps }));

test('GitHubAdapter: pullRequest: null throws PR_FETCH_FAILED, 20-comment thread warns, and @-prefixed reply uses -f', async () => {
  const { PULL_REQUEST_THREADS_QUERY } = await import('../src/lib/forge/index.js');
  assert.match(PULL_REQUEST_THREADS_QUERY, /comments\(last: 20\)/);
  // 1. pullRequest: null -> PR_FETCH_FAILED
  const nullPrAdapter = createForgeAdapter({
    platform: 'github',
    exec: () => ({ status: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: null } } }), stderr: '' }),
  });
  await assert.rejects(async () => nullPrAdapter.fetchThreads({ pr: 999 }), (e) => e.code === 'PR_FETCH_FAILED');

  // 2. Thread with 20 comments emits [WARN] mentioning 20
  const twentyComments = Array.from({ length: 20 }, (_, i) => ({ author: { login: 'u' }, body: `msg ${i}` }));
  const capAdapter = createForgeAdapter({
    platform: 'github',
    exec: (cmd, args) => {
      if (args.includes('graphql')) {
        return {
          status: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewDecision: null,
                  reviewThreads: {
                    nodes: [{ id: 'PRRT_long', isResolved: false, comments: { nodes: twentyComments } }],
                  },
                },
              },
            },
          }),
          stderr: '',
        };
      }
      return { status: 0, stdout: JSON.stringify({ comments: [], reviews: [] }), stderr: '' };
    },
  });
  const capRes = await capAdapter.fetchThreads({ pr: 7 });
  assert.ok(capRes.warnings.some((w) => /\b20\b/.test(w) && /PRRT_long/.test(w)));

  // 3. replyThread with @alice uses -f (literal string) instead of -F (file-read)
  const capturedArgs = [];
  const replyAdapter = createForgeAdapter({
    platform: 'github',
    exec: (_cmd, args) => {
      capturedArgs.push(args);
      return { status: 0, stdout: '{}', stderr: '' };
    },
  });
  await replyAdapter.replyThread({ pr: 7, threadId: 'PRRT_1', body: '@alice fixed' });
  const args = capturedArgs[0];
  const bodyIdx = args.indexOf('body=@alice fixed');
  assert.ok(bodyIdx > 0, 'expected body=@alice fixed argument');
  assert.equal(args[bodyIdx - 1], '-f', 'must pass body via -f, not -F');
});

test('B1 GitLabAdapter: resolves nested group URLs, maps MR discussions, and passes shared triage classification parity', async () => {
  const { triagePullRequest } = await import('../src/lib/triage.js');
  const { buildThreadResolutionPlan } = await import('../src/lib/triage.js');

  const glAdapter = createForgeAdapter({
    remoteUrl: 'https://gitlab.corp.example.com/platform/payments/core/refund-service.git',
    exec: (cmd, args) => {
      assert.equal(cmd, 'glab');
      if (args[1]?.includes('/discussions')) {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              id: 'disc_101',
              notes: [
                {
                  author: { username: 'reviewer' },
                  body: 'Please fix null check here',
                  resolvable: true,
                  resolved: false,
                  position: { new_path: 'src/refund.js', new_line: 42 },
                },
              ],
            },
            {
              id: 'disc_102',
              notes: [
                {
                  author: { username: 'architect' },
                  body: 'Why did we pick TTL 60s?',
                  resolvable: true,
                  resolved: false,
                  position: { new_path: 'src/refund.js', new_line: 10 },
                },
              ],
            },
          ]),
          stderr: '',
        };
      }
      return { status: 0, stdout: JSON.stringify({ iid: 12, approved: true }), stderr: '' };
    },
  });

  assert.equal(glAdapter.platform, 'gitlab');
  const proj = glAdapter.resolveProject();
  assert.equal(proj.apiBase, 'https://gitlab.corp.example.com/api/v4');
  assert.equal(proj.projectPath, 'platform/payments/core/refund-service');
  assert.equal(proj.encodedProject, 'platform%2Fpayments%2Fcore%2Frefund-service');

  const glFetched = await glAdapter.fetchThreads({ pr: 12 });
  assert.equal(glFetched.reviewDecision, 'APPROVED');
  assert.equal(glFetched.threads.length, 2);

  // Parity check against identical GitHub-shaped threads
  const ghAdapter = createForgeAdapter({
    platform: 'github',
    exec: (cmd, args) => {
      if (args.includes('graphql')) {
        return {
          status: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewDecision: 'APPROVED',
                  reviewThreads: {
                    nodes: [
                      { id: 'disc_101', isResolved: false, path: 'src/refund.js', line: 42, comments: { nodes: [{ author: { login: 'reviewer' }, body: 'Please fix null check here' }] } },
                      { id: 'disc_102', isResolved: false, path: 'src/refund.js', line: 10, comments: { nodes: [{ author: { login: 'architect' }, body: 'Why did we pick TTL 60s?' }] } },
                    ],
                  },
                },
              },
            },
          }),
          stderr: '',
        };
      }
      return { status: 0, stdout: JSON.stringify({ comments: [], reviews: [], reviewDecision: 'APPROVED' }), stderr: '' };
    },
  });

  const ghFetched = await ghAdapter.fetchThreads({ pr: 12 });
  const glTriage = triagePullRequest(glFetched);
  const ghTriage = triagePullRequest(ghFetched);
  assert.equal(glTriage.actionableThreads.length, ghTriage.actionableThreads.length);
  assert.equal(glTriage.questionThreads.length, ghTriage.questionThreads.length);

  const glPlan = buildThreadResolutionPlan(glTriage.actionableThreads[0], { commitSha: 'abc1234', summary: 'fix null' });
  const ghPlan = buildThreadResolutionPlan(ghTriage.actionableThreads[0], { commitSha: 'abc1234', summary: 'fix null' });
  assert.deepEqual(glPlan, ghPlan);
});

test('ForgeAdapter: exposes PR title, labels, and url for unified fix auto-detection', async () => {
  const gh = createForgeAdapter({
    platform: 'github',
    exec: (_cmd, args) => {
      if (args.includes('graphql')) {
        return {
          status: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewDecision: null,
                  state: 'OPEN',
                  isDraft: false,
                  baseRefName: 'main',
                  headRefName: 'spec/feat-refund',
                  headRefOid: 'abc',
                  title: 'spec(feat-refund): Refund',
                  url: 'https://github.com/o/r/pull/57',
                  labels: { nodes: [{ name: 'asdlc:spec-review' }, { name: 'spec' }] },
                  reviewThreads: { nodes: [] },
                },
              },
            },
          }),
          stderr: '',
        };
      }
      return { status: 0, stdout: JSON.stringify({ comments: [], reviews: [] }), stderr: '' };
    },
  });
  const ghRes = await gh.fetchThreads({ pr: 57 });
  assert.equal(ghRes.title, 'spec(feat-refund): Refund');
  assert.equal(ghRes.url, 'https://github.com/o/r/pull/57');
  assert.deepEqual(ghRes.labels, ['asdlc:spec-review', 'spec']);

  const gl = createForgeAdapter({
    platform: 'gitlab',
    remoteUrl: 'https://gitlab.example.com/g/p.git',
    exec: (_cmd, args) => {
      if (args[1]?.includes('/discussions')) return { status: 0, stdout: '[]', stderr: '' };
      return {
        status: 0,
        stdout: JSON.stringify({
          iid: 12,
          state: 'opened',
          title: 'impl(feat-refund): Refund',
          labels: ['asdlc:impl-review', 'impl'],
          source_branch: 'impl/feat-refund',
          target_branch: 'main',
          sha: 'abc',
          web_url: 'https://gitlab.example.com/g/p/-/merge_requests/12',
        }),
        stderr: '',
      };
    },
  });
  const glRes = await gl.fetchThreads({ pr: 12 });
  assert.equal(glRes.title, 'impl(feat-refund): Refund');
  assert.deepEqual(glRes.labels, ['asdlc:impl-review', 'impl']);
  assert.equal(glRes.url, 'https://gitlab.example.com/g/p/-/merge_requests/12');
});
