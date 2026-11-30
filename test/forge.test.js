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
    const threads = Array.from({ length: 100 }, (_, i) => ({
      id: `T${i}`,
      isResolved: false,
      comments: { nodes: [{ author: { login: 'alice' }, body: 'hi' }] },
    }));
    const payload = JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: null, reviewThreads: { nodes: threads } } } } });
    const adapter = makeAdapter({ exec: () => ({ status: 0, stdout: payload, stderr: '' }) });
    const res = await adapter.fetchThreads({ pr: 7 });
    assert.ok(res.warnings.some((w) => /\b100\b/.test(w)), 'expected a [WARN] mentioning the 100 cap');
  });
}

runForgeContract('github', (deps) => createForgeAdapter({ platform: 'github', ...deps }));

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
