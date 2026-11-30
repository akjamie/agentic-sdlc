/**
 * Parse a git remote URL (HTTPS or SSH) into host, repoPath, protocol, and forge flags.
 */
export function parseRemoteUrl(url, opts = {}) {
  if (!url) return null;
  const cleaned = url.trim().replace(/\.git$/, '');
  let host = '';
  let repoPath = '';
  let protocol = 'https:';

  const sshMatch = cleaned.match(/^git@([^:]+):(.+)$/);
  if (sshMatch) {
    host = sshMatch[1];
    repoPath = sshMatch[2];
  } else {
    try {
      const u = new URL(cleaned);
      host = u.host;
      protocol = u.protocol || 'https:';
      repoPath = u.pathname.replace(/^\//, '');
    } catch {
      return null;
    }
  }

  const explicitPlatform = (opts.platform || process.env.ASDLC_GIT_PLATFORM || process.env.GIT_PLATFORM || '').toLowerCase();
  const isGitLab = explicitPlatform === 'gitlab'
    || host.includes('gitlab')
    || (!host.includes('github') && Boolean(process.env.GITLAB_TOKEN || process.env.CI_JOB_TOKEN || process.env.GL_TOKEN));
  const isGitHub = explicitPlatform === 'github'
    || host.includes('github')
    || (!isGitLab);

  return {
    host,
    repoPath,
    protocol,
    isGitHub,
    isGitLab,
  };
}
