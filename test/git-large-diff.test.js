import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { git } from '../src/lib/git.js';

test('git helper reads diffs larger than Node default 1MB maxBuffer', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-large-diff-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 't@x'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n', 'utf8');
    execFileSync('git', ['add', 'base.txt'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    // Produce a >1MB textual diff; execFileSync default maxBuffer is 1MB.
    const line = 'x'.repeat(1000);
    const big = Array.from({ length: 1500 }, (_, i) => `${line}-${i}`).join('\n');
    fs.writeFileSync(path.join(dir, 'big.txt'), `${big}\n`, 'utf8');
    execFileSync('git', ['add', 'big.txt'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'big'], { cwd: dir, stdio: 'ignore' });

    const diff = git(['diff', 'HEAD~1..HEAD'], dir);
    assert.ok(diff.length > 1_000_000, `expected >1MB diff, got ${diff.length}`);
    assert.match(diff, /big\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
