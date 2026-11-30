import { AsdlcError } from '../errors.js';
import { git } from '../git.js';
import { parseRemoteUrl } from '../remote.js';
import { createGitHubAdapter, PULL_REQUEST_THREADS_QUERY } from './github.js';
import { createGitLabAdapter } from './gitlab.js';

export { PULL_REQUEST_THREADS_QUERY };

/**
 * Create a platform-specific ForgeAdapter (`github` | `gitlab`).
 */
export function createForgeAdapter({ platform = null, repoRoot = null, remoteUrl = null, exec = null } = {}) {
  let resolvedPlatform = platform ? String(platform).toLowerCase() : null;

  if (!resolvedPlatform) {
    const url = remoteUrl || (repoRoot ? git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true }) : '');
    const parsed = parseRemoteUrl(url);
    resolvedPlatform = parsed?.isGitLab ? 'gitlab' : 'github';
  }

  if (resolvedPlatform === 'github') {
    return createGitHubAdapter({ repoRoot, remoteUrl, exec });
  }
  if (resolvedPlatform === 'gitlab') {
    return createGitLabAdapter({ repoRoot, remoteUrl, exec });
  }

  throw new AsdlcError(`Forge platform '${resolvedPlatform}' is not yet supported.`, {
    code: 'UNSUPPORTED_FORGE',
    exitCode: 1,
    hint: 'Currently supported forge platforms: github, gitlab.',
  });
}
