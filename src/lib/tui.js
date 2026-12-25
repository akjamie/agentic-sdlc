/**
 * Lightweight, zero-dependency TUI helpers for human-friendly CLI output.
 * Respects TTY, `NO_COLOR`, and keeps `--json` mode completely untouched.
 */

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export const RETRYABLE_BLOCK_REASON_RE = /^(?:aborted|timeout_|stalled_|No trusted test runner configured|upstream_dependency_blocked|invalid_red_report:|harness_produced_no_commits)/;

function makePainters(stream = process.stdout) {
  const isTTY = Boolean(stream?.isTTY);
  const useColor = isTTY && !process.env.NO_COLOR;
  const paint = (code, text) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : String(text));
  return {
    isTTY,
    useColor,
    bold: (t) => paint(1, t),
    dim: (t) => paint(90, t),
    red: (t) => paint(31, t),
    green: (t) => paint(32, t),
    yellow: (t) => paint(33, t),
    cyan: (t) => paint(36, t),
  };
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

export function isRetryableBlockReason(reason = '') {
  return RETRYABLE_BLOCK_REASON_RE.test(String(reason || ''));
}

export function humanizeReason(reason = '') {
  const r = String(reason || '').trim();
  if (!r) return 'unknown reason';

  const timeoutMatch = r.match(/^timeout_(\d+)ms$/);
  if (timeoutMatch) {
    const sec = Math.round(Number(timeoutMatch[1]) / 1000);
    return `timed out after ${sec}s (will auto-retry on resume)`;
  }
  const stalledMatch = r.match(/^stalled_(\d+)ms$/);
  if (stalledMatch) {
    const sec = Math.round(Number(stalledMatch[1]) / 1000);
    return `stalled: no progress for ${sec}s (will auto-retry on resume)`;
  }
  if (r === 'stalled') {
    return 'stalled: no progress (will auto-retry on resume)';
  }
  if (r === 'invalid_red_report:compile_or_env') {
    return 'compile/env error during TDD red phase (will auto-retry on resume)';
  }
  if (r === 'invalid_red_report:tests_passed') {
    return 'TDD red-phase tests passed (expected failure) (will auto-retry on resume)';
  }
  if (r === 'invalid_red_report:runner_scope_mismatch') {
    return 'trusted test runner does not cover changed test files (will auto-retry on resume)';
  }
  if (r === 'invalid_red_report:not_assertion_failure') {
    return 'TDD red phase failed without an assertion failure (check test runner output / missing export)';
  }
  if (r.startsWith('invalid_red_report:')) {
    return `invalid TDD red phase (${r.slice('invalid_red_report:'.length)})`;
  }
  if (r.startsWith('green_modified_test_files:')) {
    const files = r.slice('green_modified_test_files:'.length).trim();
    return `green phase modified test file(s) (${files}) — keep assertions unchanged in green or move test edits to red`;
  }
  if (r.startsWith('No trusted test runner configured')) {
    return 'no trusted test runner configured yet (will auto-retry on resume)';
  }
  if (r === 'upstream_dependency_blocked') {
    return 'waiting on blocked upstream dependency';
  }
  if (r === 'checkpoint_wave_completed') {
    return 'wave checkpoint reached (guided mode)';
  }
  if (r === 'checkpoint_pre_review') {
    return 'pre-review checkpoint reached (guided mode)';
  }
  if (r.startsWith('risk_escalated_to_guided:')) {
    return `risk escalated to guided mode (${r.slice('risk_escalated_to_guided:'.length)})`;
  }
  if (r.startsWith('harness_quota_exceeded:')) {
    const parts = r.slice('harness_quota_exceeded:'.length).split(':');
    const stage = parts[0] || 'impl';
    const harness = parts.slice(1).join(':');
    return `harness quota/rate limit at ${stage} stage${harness ? ` (${harness})` : ''} — paused`;
  }
  if (r.startsWith('goal_retry_failed:')) {
    const rest = r.slice('goal_retry_failed:'.length);
    const sep = rest.indexOf(':');
    const taskId = sep >= 0 ? rest.slice(0, sep) : rest;
    const why = sep >= 0 ? rest.slice(sep + 1) : 'blocked';
    return `${taskId} failed after retry (${humanizeReason(why)}) — paused`;
  }
  if (r === 'goal_rounds_exhausted' || r.startsWith('goal_rounds_exhausted:')) {
    return `goal retry rounds exhausted (${r.slice('goal_rounds_exhausted:'.length)}) — paused`;
  }
  if (r.startsWith('integration_test_failed:')) {
    return `integration test failed (exit ${r.slice('integration_test_failed:exit_'.length) || 'unknown'})`;
  }
  const maxIter = r.match(/^max_iterations_exhausted:(\d+)(?:\s*\((.*)\))?$/);
  if (maxIter) {
    const inner = maxIter[2] ? ` · ${humanizeReason(maxIter[2])}` : '';
    return `failed after ${maxIter[1]} attempt(s)${inner}`;
  }
  if (r === 'aborted') {
    return 'interrupted by user (will auto-retry on resume)';
  }
  if (r.startsWith('integration_baseline_failed')) {
    return `integration baseline failed without a new merge (${r}) — paused`;
  }
  if (r.startsWith('integration_revert_failed')) {
    return `integration failed and revert failed (${r}) — paused`;
  }
  if (r.startsWith('integration_revert_mismatch')) {
    return `integration failed and revert did not restore base (${r}) — paused`;
  }
  if (r === 'harness_produced_no_commits') {
    return 'no new commits produced (will retry/verify on resume)';
  }
  return r;
}

export function summarizeDagTasks(tasksDoc, dagState) {
  const tasks = tasksDoc?.tasks || [];
  const stateMap = dagState?.tasks || {};
  const done = [];
  const retryable = [];
  const blocked = [];
  const running = [];
  const pending = [];

  for (const t of tasks) {
    const st = stateMap[t.id] || { status: 'pending' };
    const entry = { id: t.id, title: t.title || '', status: st.status || 'pending', reason: st.reason || '' };
    if (entry.status === 'done') done.push(entry);
    else if (entry.status === 'blocked') {
      if (isRetryableBlockReason(entry.reason)) retryable.push(entry);
      else blocked.push(entry);
    } else if (entry.status === 'running') running.push(entry);
    else pending.push(entry);
  }
  return { total: tasks.length, done, retryable, blocked, running, pending };
}

function formatIdList(items, limit = 8) {
  const ids = items.map((x) => x.id);
  if (ids.length <= limit) return ids.join(', ');
  return `${ids.slice(0, limit).join(', ')}, +${ids.length - limit} more`;
}

export function renderProgressBar(done, total, width = 12, { stream = process.stdout } = {}) {
  const c = makePainters(stream);
  const safeTotal = Math.max(0, Number(total) || 0);
  const safeDone = Math.min(safeTotal, Math.max(0, Number(done) || 0));
  const ratio = safeTotal > 0 ? safeDone / safeTotal : 0;
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const pct = Math.round(ratio * 100);
  const bar = `${c.green('█'.repeat(filled))}${c.dim('░'.repeat(empty))}`;
  return `${bar} ${safeDone}/${safeTotal} (${pct}%)`;
}

export function renderLogo({ subtitle = 'Agentic Engineering Engine', stream = process.stdout } = {}) {
  const c = makePainters(stream);
  const line1 = c.cyan(c.bold('▄▀█ █▀ █▀▄ █   █▀▀'));
  const line2 = `${c.cyan(c.bold('█▀█ ▄█ █▄▀ █▄▄ █▄▄'))}${subtitle ? `  ${c.dim(subtitle)}` : ''}`;
  return [line1, line2];
}

export function renderDagStatusLines(slug, tasksDoc, dagState, {
  stream = process.stdout,
  verbose = false,
  maxItems = 12,
} = {}) {
  const c = makePainters(stream);
  const summary = summarizeDagTasks(tasksDoc, dagState);
  const lines = [];

  lines.push(
    `${c.bold('DAG tasks')} ${c.dim(`(${summary.done.length}/${summary.total} done` +
      `${summary.retryable.length ? ` · ${summary.retryable.length} retryable` : ''}` +
      `${summary.blocked.length ? ` · ${summary.blocked.length} blocked` : ''}` +
      `${summary.pending.length ? ` · ${summary.pending.length} pending` : ''})`)}`
  );

  const allTasks = tasksDoc?.tasks || [];
  const visibleTasks = verbose
    ? allTasks
    : allTasks.filter((t) => {
        const status = dagState?.tasks?.[t.id]?.status || 'pending';
        return status !== 'done';
      });
  const capped = !verbose && visibleTasks.length > maxItems
    ? visibleTasks.slice(0, maxItems)
    : visibleTasks;

  if (capped.length === 0 && summariesDone(summary) && allTasks.length > 0) {
    lines.push(`  ${c.green('✓')} all ${summary.done.length} task(s) done`);
  }

  for (const t of capped) {
    const st = dagState?.tasks?.[t.id] || { status: 'pending' };
    const status = st.status || 'pending';
    let icon = c.dim('○');
    let suffix = '';
    if (status === 'done') {
      icon = c.green('✓');
    } else if (status === 'running') {
      icon = c.cyan('▸');
    } else if (status === 'blocked') {
      icon = isRetryableBlockReason(st.reason) ? c.yellow('↻') : c.red('✗');
      suffix = st.reason ? c.dim(` — ${humanizeReason(st.reason)}`) : '';
    }
    const title = t.title ? ` ${t.title}` : '';
    lines.push(`  ${icon} ${c.bold(t.id)}${title}${suffix}`);
  }

  if (!verbose && visibleTasks.length > capped.length) {
    lines.push(`  ${c.dim(`… +${visibleTasks.length - capped.length} more task(s) (use --verbose to list all)`)}`);
  }
  return lines;
}

function summariesDone(summary) {
  return summary.done.length === summary.total && summary.total > 0;
}

export function createApplyTui({
  slug,
  level = '',
  runnerMode = '',
  harness = '',
  model = '',
  reviewHarness = '',
  reviewModel = '',
  tasksDoc = null,
  initialState = null,
  verbosity = 'normal',
  stream = process.stdout,
} = {}) {
  const c = makePainters(stream);
  const isVerbose = verbosity === 'verbose';
  const isQuiet = verbosity === 'quiet';
  const isNormal = !isVerbose && !isQuiet;
  const clip = (text, max = 64) => {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
  };
  const taskMap = new Map((tasksDoc?.tasks || []).map((t) => [t.id, t]));
  const totalTasks = taskMap.size || Object.keys(initialState?.tasks || {}).length;
  const runStartedAt = Date.now();
  const statusByTask = new Map();
  for (const t of tasksDoc?.tasks || []) {
    const st = initialState?.tasks?.[t.id];
    if (st?.status === 'done') statusByTask.set(t.id, 'done');
    else if (st?.status === 'blocked') statusByTask.set(t.id, isRetryableBlockReason(st.reason) ? 'retryable' : 'blocked');
    else if (st?.status === 'running') statusByTask.set(t.id, 'running');
    else statusByTask.set(t.id, 'pending');
  }
  const getLiveCounts = () => {
    let done = 0; let running = 0; let retryable = 0; let blocked = 0; let pending = 0;
    for (const st of statusByTask.values()) {
      if (st === 'done') done += 1;
      else if (st === 'running') running += 1;
      else if (st === 'retryable') retryable += 1;
      else if (st === 'blocked') blocked += 1;
      else pending += 1;
    }
    return { total: statusByTask.size || totalTasks, done, running, retryable, blocked, pending };
  };

  let panelLines = 0;
  let panelEnabled = false;
  let spinnerTick = 0;
  let ticker = null;
  let activeTaskId = '';
  let activeTaskLabel = '';
  let activeStartedAt = 0;
  let currentPhase = 'running';

  const taskRuntime = new Map();
  const getTaskRt = (id) => {
    if (!taskRuntime.has(id)) {
      taskRuntime.set(id, {
        seenFiles: new Set(),
        printedFiles: 0,
        extraFiles: 0,
        headerPrinted: false,
        lastIdleLogged: 0,
        logPath: null,
        title: '',
        agentDurationSec: null,
        commitCount: null,
        step: 0,
        lastTool: null,
      });
    }
    return taskRuntime.get(id);
  };

  const clearSpinner = () => {
    if (!panelLines) return;
    if (c.isTTY) {
      const up = panelLines > 1 ? `\u001b[${panelLines - 1}A` : '';
      stream.write(`${up}\r\u001b[0J`);
    }
    panelLines = 0;
  };

  const clipVisible = (str, maxCols) => {
    if (!Number.isFinite(maxCols) || maxCols <= 0) return str;
    const limit = Math.max(20, maxCols);
    let visible = 0;
    let out = '';
    let i = 0;
    let hadAnsi = false;
    while (i < str.length) {
      if (str[i] === '\u001b' && str[i + 1] === '[') {
        let j = i + 2;
        while (j < str.length && !/[@-~]/.test(str[j])) j += 1;
        if (j < str.length) {
          out += str.slice(i, j + 1);
          i = j + 1;
          hadAnsi = true;
          continue;
        }
      }
      if (visible >= limit) {
        return hadAnsi ? `${out}\u001b[0m` : out;
      }
      out += str[i];
      visible += 1;
      i += 1;
    }
    return out;
  };

  const renderPanel = () => {
    if (!c.isTTY || !panelEnabled) return;
    clearSpinner();
    const maxCols = Number.isFinite(stream.columns) && stream.columns > 0 ? Math.max(40, stream.columns - 1) : null;
    const counts = getLiveCounts();
    const elapsedTotal = formatDuration(Date.now() - runStartedAt);
    const bar = renderProgressBar(counts.done, counts.total, 12, { stream });
    const parts = [
      currentPhase ? currentPhase : null,
      counts.running ? `${counts.running} running` : null,
      counts.retryable ? `${counts.retryable} retryable` : null,
      counts.blocked ? `${counts.blocked} blocked` : null,
      `${counts.pending} pending`,
      elapsedTotal,
    ].filter(Boolean).join(' · ');

    if (activeTaskLabel) {
      const frame = SPINNER_FRAMES[spinnerTick % SPINNER_FRAMES.length];
      spinnerTick += 1;
      const elapsedTask = Math.max(0, Math.round((Date.now() - activeStartedAt) / 1000));
      const top = clipVisible(`${c.cyan('╭─')} ${c.bold(`Overall (${slug})`)}  ${bar} ${c.dim(`· ${parts}`)}`, maxCols);
      const bottom = clipVisible(`${c.cyan('╰─')} ${c.dim(`${frame} [${activeTaskId}] ${activeTaskLabel} (${elapsedTask}s)`)}`, maxCols);
      stream.write(`${top}\n${bottom}`);
      panelLines = 2;
    } else {
      const top = clipVisible(`${c.cyan('──')} ${c.bold(`Overall (${slug})`)}  ${bar} ${c.dim(`· ${parts}`)}`, maxCols);
      stream.write(top);
      panelLines = 1;
    }
  };

  const startTicker = (taskId, label) => {
    activeTaskId = taskId;
    activeTaskLabel = label;
    activeStartedAt = Date.now();
    if (!c.isTTY) return;
    if (ticker) clearInterval(ticker);
    renderPanel();
    ticker = setInterval(renderPanel, 1000);
    ticker?.unref?.();
  };

  const stopTicker = () => {
    if (ticker) {
      clearInterval(ticker);
      ticker = null;
    }
    activeTaskId = '';
    activeTaskLabel = '';
  };

  const writeLine = (line = '') => {
    clearSpinner();
    stream.write(`${line}\n`);
    if (c.isTTY && panelEnabled) {
      renderPanel();
    }
  };

  const printBanner = () => {
    if (isQuiet) return;
    const init = summarizeDagTasks(tasksDoc, initialState);
    const hasDistinctReview = Boolean(
      (reviewHarness && reviewHarness !== harness) ||
      (reviewModel && reviewModel !== model)
    );
    const meta = [
      level || null,
      runnerMode ? `mode: ${runnerMode}` : null,
      harness
        ? (hasDistinctReview
          ? `impl: ${harness}${model ? ` (${model})` : ''}`
          : `harness: ${harness}${model ? ` (${model})` : ''}`)
        : null,
      hasDistinctReview
        ? `review: ${reviewHarness || harness}${reviewModel ? ` (${reviewModel})` : ''}`
        : null,
    ].filter(Boolean).join(' · ');

    const counts = init.total > 0 ? `${init.total} task(s)` : '';

    writeLine('');
    if (!process.env.CI) {
      for (const logoLine of renderLogo({ stream })) {
        writeLine(`  ${logoLine}`);
      }
      writeLine('');
    }
    const header = [c.bold(slug), meta || null].filter(Boolean).join(` ${c.dim('·')} `);
    writeLine(`  ${header}`);
    if (init.total > 0) writeLine(`  ${c.dim(counts)}`);
    writeLine(`  ${c.dim('─'.repeat(64))}`);
    panelEnabled = !isQuiet;
    renderPanel();
  };

  const handleProgress = (ev) => {
    const rt = getTaskRt(ev.taskId);
    if (ev.type === 'log_path') {
      const t = taskMap.get(ev.taskId);
      const title = ev.title || t?.title || '';
      rt.title = title;
      rt.logPath = ev.logPath;
      const acs = ev.ac?.length ? ev.ac : (t?.ac || []);
      const acPart = acs.length ? ` ${c.dim(`(${acs.join(', ')})`)}` : '';
      if (isVerbose) {
        rt.headerPrinted = true;
        writeLine('');
        writeLine(`${c.cyan('▸')} ${c.bold(`[${ev.taskId}]`)} ${title}${acPart}`);
        writeLine(`  ${c.dim(`log: ${ev.logPath}`)}`);
      }
      if (!isQuiet) {
        startTicker(ev.taskId, `running '${ev.harness || harness}'...`);
      }
    } else if (ev.type === 'file') {
      if (!isVerbose) return;
      const key = ev.file;
      if (rt.seenFiles.has(key)) return;
      rt.seenFiles.add(key);
      if (rt.printedFiles < 6) {
        const sym = ev.action === 'created' ? c.green('+') : c.yellow('~');
        writeLine(`  ${sym} ${ev.file} ${c.dim(`(${ev.sizeKb} KB)`)}`);
        rt.printedFiles += 1;
      } else {
        rt.extraFiles += 1;
      }
    } else if (ev.type === 'harness_progress') {
      if (isQuiet) return;
      if (ev.kind === 'step_start') {
        rt.step = ev.step || rt.step;
        activeTaskLabel = `running '${ev.harness || harness}' (step ${rt.step})`;
      } else if (ev.kind === 'tool') {
        rt.step = ev.step || rt.step;
        rt.lastTool = ev.tool || null;
        activeTaskLabel = `running '${ev.harness || harness}' (step ${rt.step}${rt.lastTool ? ` · ${rt.lastTool}` : ''})`;
      } else if (ev.kind === 'step_finish') {
        rt.step = ev.step || rt.step;
        activeTaskLabel = `running '${ev.harness || harness}' (step ${rt.step} done)`;
      } else {
        return;
      }
      if (c.isTTY && panelEnabled) renderPanel();
    } else if (ev.type === 'idle') {
      if (isQuiet) return;
      if (c.isTTY) {
        activeTaskLabel = `waiting on '${ev.harness}' (idle ${ev.idleSec}s${rt.step ? ` · step ${rt.step}` : ''}${rt.lastTool ? ` · ${rt.lastTool}` : ''})`;
        renderPanel();
      } else if (isVerbose && ev.idleSec >= 60 && ev.idleSec - rt.lastIdleLogged >= 60) {
        rt.lastIdleLogged = ev.idleSec;
        writeLine(`  ${c.dim(`… waiting on '${ev.harness}' (idle ${ev.idleSec}s · total ${ev.totalSec}s)`)}`);
      } else if (isNormal && ev.idleSec >= 120 && ev.idleSec - rt.lastIdleLogged >= 120) {
        rt.lastIdleLogged = ev.idleSec;
        writeLine(`  ${c.dim(`… still running '${ev.harness}' (idle ${ev.idleSec}s · total ${ev.totalSec}s)`)}`);
      }
    } else if (ev.type === 'harness_done') {
      rt.agentDurationSec = ev.durationSec;
      rt.commitCount = ev.commitCount;
      activeTaskLabel = 'verifying tests...';
      if (isVerbose) {
        if (rt.extraFiles > 0) {
          writeLine(`  ${c.dim(`… +${rt.extraFiles} more file(s) (see log)`)}`);
        }
        writeLine(`  ${c.green('✓')} agent finished in ${ev.durationSec}s (${ev.commitCount} commit(s)) ${c.dim('· verifying tests...')}`);
      } else if (c.isTTY && panelEnabled && !isQuiet) {
        renderPanel();
      }
    }
  };

  const handleEvent = (ev) => {
    const taskId = ev.taskId;
    if (ev.type === 'run.started' || ev.type === 'plan.snapshot') {
      return;
    }
    if (ev.type === 'task.requeued') {
      if (taskId) statusByTask.set(taskId, 'pending');
      if (c.isTTY && panelEnabled) renderPanel();
      return;
    }
    if (ev.type === 'task.interrupted') {
      stopTicker();
      const rawReason = ev.payload?.reason || 'aborted';
      if (taskId) statusByTask.set(taskId, isRetryableBlockReason(rawReason) ? 'retryable' : 'pending');
      if (!isQuiet && String(rawReason).startsWith('integration_test_failed')) {
        const exitCode = ev.payload?.exitCode ?? String(rawReason).split('exit_')[1] ?? '?';
        const retry = ev.payload?.retryAttempt && ev.payload?.maxAttempts
          ? ` · retry ${ev.payload.retryAttempt}/${ev.payload.maxAttempts}`
          : '';
        const log = ev.payload?.integrationLog ? ` ${c.dim(`· ${ev.payload.integrationLog}`)}` : '';
        writeLine(`  ${c.yellow('↻')} ${c.bold(`[${taskId}]`)} integration test failed (exit ${exitCode})${retry}${log}`);
      }
      if (c.isTTY && panelEnabled) renderPanel();
      return;
    }
    if (ev.type === 'task.started') {
      if (taskId) statusByTask.set(taskId, 'running');
      if (c.isTTY && panelEnabled) renderPanel();
      return;
    }
    if (ev.type === 'red.recorded' || ev.type === 'green.recorded') {
      return;
    }
    if (ev.type === 'merged') {
      stopTicker();
      if (taskId) statusByTask.set(taskId, 'done');
      if (isQuiet) return;
      const rt = getTaskRt(taskId);
      const counts = getLiveCounts();
      const progress = counts.total > 0 ? c.dim(` [${counts.done}/${counts.total}]`) : '';
      const title = taskMap.get(taskId)?.title || rt.title || '';
      const metaParts = [];
      if (rt.agentDurationSec !== null) metaParts.push(`${rt.agentDurationSec}s`);
      if (rt.commitCount !== null) metaParts.push(`${rt.commitCount} commit(s)`);
      const stats = ev.payload?.harnessStats;
      if (stats && Number.isFinite(Number(stats.steps)) && Number(stats.steps) > 0) metaParts.push(`${stats.steps} step(s)`);
      if (stats && Number.isFinite(Number(stats.tools)) && Number(stats.tools) > 0) metaParts.push(`${stats.tools} tool(s)`);
      const meta = metaParts.length ? ` ${c.dim(`· ${metaParts.join(', ')}`)}` : '';
      const label = title ? ` ${clip(title, 60)}` : ` ${c.dim('TDD red → green → merged')}`;
      writeLine(`  ${c.green('✓')} ${c.bold(`[${taskId}]`)}${label}${meta}${progress}`);
      if (c.isTTY && panelEnabled) renderPanel();
      return;
    }
    if (ev.type === 'blocked') {
      stopTicker();
      const rawReason = ev.payload?.reason;
      const reason = humanizeReason(rawReason);
      const retryable = isRetryableBlockReason(rawReason);
      if (taskId) statusByTask.set(taskId, retryable ? 'retryable' : 'blocked');
      if (rawReason === 'upstream_dependency_blocked') {
        return;
      }
      const rt = taskId ? getTaskRt(taskId) : null;
      const icon = retryable ? c.yellow('↻') : c.red('✗');
      const prefix = taskId && !rt?.headerPrinted ? `${c.bold(`[${taskId}]`)} ` : '  ';
      const dirtyHint = Array.isArray(ev.payload?.dirtyPaths) && ev.payload.dirtyPaths.length > 0
        ? c.dim(` (${ev.payload.dirtyPaths.slice(0, 3).join(', ')})`)
        : '';
      writeLine(`${prefix}${icon} ${reason}${dirtyHint}`);
      if (rt?.logPath && !isVerbose) {
        writeLine(`    ${c.dim(`log: ${rt.logPath}`)}`);
      }
      const integrationLog = ev.payload?.integrationLog;
      if (integrationLog && !isVerbose) {
        writeLine(`    ${c.dim(`integration log: ${integrationLog}`)}`);
      }
      if (c.isTTY && panelEnabled) renderPanel();
      return;
    }
    if (ev.type === 'run.paused' || ev.type === 'run.finished') {
      stopTicker();
      panelEnabled = false;
      clearSpinner();
    }
  };

  const printReviewStart = (rHarness = reviewHarness || harness, rModel = reviewModel || model) => {
    stopTicker();
    currentPhase = 'review';
    panelEnabled = false;
    clearSpinner();
    if (isQuiet) return;
    writeLine('');
    writeLine(`${c.cyan('▸')} ${c.bold('[Review]')} ${rHarness}${rModel ? ` ${c.dim(`(${rModel})`)}` : ''}`);
  };

  const handleReviewProgress = (ev) => {
    if (!ev) return;
    if (ev.type === 'review_start') {
      if (isQuiet) return;
      const label = `[Review after fix ${ev.afterFixRound}]`;
      writeLine(`${c.cyan('▸')} ${c.bold(label)} ${ev.harness || reviewHarness || 'review'}${ev.model ? ` ${c.dim(`(${ev.model})`)}` : ''}`);
    } else if (ev.type === 'review_done') {
      if (isQuiet) return;
      const label = ev.afterFixRound ? `[Review after fix ${ev.afterFixRound}]` : '[Review]';
      const verdict = String(ev.verdict || 'UNKNOWN').toUpperCase();
      const icon = verdict === 'APPROVE' ? c.green('✓') : c.yellow('↻');
      writeLine(`  ${icon} ${c.bold(label)} ${ev.harness || reviewHarness || 'review'}: ${verdict}${ev.skipped ? ' (cached)' : ''}`);
    } else if (ev.type === 'review_fix_start') {
      if (isQuiet) return;
      const label = `[review-fix ${ev.round}/${ev.maxRounds}]`;
      writeLine(`  ${c.cyan('▸')} ${c.bold(label)} ${ev.harness || harness}${ev.model ? ` (${ev.model})` : ''}`);
      if (isVerbose && ev.logPath) writeLine(`    ${c.dim(`log: ${ev.logPath}`)}`);
    } else if (ev.type === 'review_fix_done') {
      if (isQuiet) return;
      const label = `[review-fix ${ev.round}/${ev.maxRounds}]`;
      if (ev.ok) {
        writeLine(`  ${c.green('✓')} ${c.bold(label)} merged`);
      } else {
        const preserved = ev.preservedBranch ? ` · preserved: ${ev.preservedBranch}` : '';
        writeLine(`  ${c.red('✗')} ${c.bold(label)} failed: ${ev.reason || 'unknown'}${preserved}`);
      }
    }
  };

  const printInterrupting = () => {
    stopTicker();
    panelEnabled = false;
    writeLine(`\n${c.yellow('⚠')} Interrupting gracefully (finishing cleanup, press Ctrl+C again to force exit)...`);
  };

  const printSummary = ({ status, pausedReason = null, durationMs = 0, state = null } = {}) => {
    stopTicker();
    panelEnabled = false;
    clearSpinner();
    const summary = summarizeDagTasks(tasksDoc, state);
    const dur = formatDuration(durationMs);

    if (!isQuiet) writeLine('');
    if (status === 'paused') {
      writeLine(`${c.yellow('⏸')} ${c.bold(`Paused: ${humanizeReason(pausedReason || 'checkpoint')}`)} ${c.dim(`(${dur} · ${summary.done.length}/${summary.total} done)`)}`);
    } else if (status === 'completed') {
      writeLine(`${c.green('✓')} ${c.bold(`All ${summary.total} task(s) completed`)} ${c.dim(`(${dur})`)}`);
    } else {
      writeLine(`${c.red('✗')} ${c.bold(`Run finished with status '${status}'`)} ${c.dim(`(${dur} · ${summary.done.length}/${summary.total} done)`)}`);
    }

    if (isVerbose && summary.done.length > 0) {
      writeLine(`  ${c.green('Done')} (${summary.done.length}):      ${formatIdList(summary.done)}`);
    }
    if (summary.retryable.length > 0) {
      writeLine(`  ${c.yellow('Retryable')} (${summary.retryable.length}): ${formatIdList(summary.retryable)}`);
    }
    if (summary.blocked.length > 0) {
      const rootBlocked = summary.blocked.filter((t) => t.reason !== 'upstream_dependency_blocked');
      const upstreamCount = summary.blocked.length - rootBlocked.length;
      if (rootBlocked.length > 0) {
        const suffix = upstreamCount > 0 ? c.dim(` (+${upstreamCount} waiting on upstream)`) : '';
        writeLine(`  ${c.red('Blocked')} (${rootBlocked.length}):   ${formatIdList(rootBlocked)}${suffix}`);
      } else {
        writeLine(`  ${c.red('Blocked')} (${summary.blocked.length}):   ${formatIdList(summary.blocked)}`);
      }
    }
    if (summary.pending.length > 0) {
      writeLine(`  ${c.dim('Pending')} (${summary.pending.length}):   ${formatIdList(summary.pending)}`);
    }

    if (status === 'paused') {
      if (state?.phase) writeLine(`  ${c.dim(`Phase: ${state.phase}`)}`);
      if (pausedReason) writeLine(`  ${c.dim(`Reason: ${pausedReason}`)}`);
      writeLine(`  ${c.dim(`Next: run \`asdlc apply ${slug}\` to continue, or \`asdlc status ${slug}\` for details.`)}`);
    } else if (status !== 'completed') {
      writeLine(`  ${c.dim(`Next: run \`asdlc status ${slug}\` to inspect blocked tasks.`)}`);
    }
  };

  return {
    printBanner,
    handleProgress,
    handleEvent,
    handleReviewProgress,
    printReviewStart,
    printInterrupting,
    printSummary,
    clearSpinner,
    setPhase: (phase) => { currentPhase = phase || currentPhase; },
  };
}

export function createPlanTui({
  slug,
  level = '',
  track = '',
  harness = '',
  model = '',
  intakeAttached = '',
  verbosity = 'normal',
  stream = process.stdout,
} = {}) {
  const c = makePainters(stream);
  const isVerbose = verbosity === 'verbose';
  const isQuiet = verbosity === 'quiet';
  const isNormal = !isVerbose && !isQuiet;
  let spinnerActive = false;
  let spinnerTick = 0;
  let ticker = null;
  let activeLabel = '';
  let activeStartedAt = 0;
  let activeLogPath = '';
  let lastIdleLogged = 0;

  const clearSpinner = () => {
    if (!spinnerActive) return;
    if (c.isTTY) stream.write('\r\u001b[2K');
    spinnerActive = false;
  };

  const renderSpinner = () => {
    if (!c.isTTY || !activeLabel) return;
    const frame = SPINNER_FRAMES[spinnerTick % SPINNER_FRAMES.length];
    spinnerTick += 1;
    spinnerActive = true;
    const elapsedSec = Math.max(0, Math.round((Date.now() - activeStartedAt) / 1000));
    stream.write(`\r\u001b[2K  ${c.dim(`${frame} ${activeLabel} (${elapsedSec}s)`)}`);
  };

  const writeLine = (line = '') => {
    clearSpinner();
    stream.write(`${line}\n`);
    if (c.isTTY && activeLabel) renderSpinner();
  };

  const stop = () => {
    if (ticker) {
      clearInterval(ticker);
      ticker = null;
    }
    activeLabel = '';
    clearSpinner();
  };

  const printBanner = () => {
    if (isQuiet) return;
    const levelLabel = level ? `${level}${track ? ` (${track})` : ''}` : null;
    const meta = [
      levelLabel,
      harness ? `harness: ${harness}${model ? ` (${model})` : ''}` : null,
    ].filter(Boolean).join(' · ');

    writeLine('');
    if (!process.env.CI) {
      for (const logoLine of renderLogo({ stream })) {
        writeLine(`  ${logoLine}`);
      }
      writeLine('');
    }
    const header = [c.bold(slug), meta || null].filter(Boolean).join(` ${c.dim('·')} `);
    writeLine(`  ${header}`);
    if (intakeAttached) {
      writeLine(`  ${c.dim(`intake: ${intakeAttached}`)}`);
    }
    writeLine(`  ${c.dim('─'.repeat(64))}`);
  };

  const startRound = (round, maxRounds, logPath) => {
    if (isQuiet) return;
    lastIdleLogged = 0;
    activeLogPath = logPath || '';
    writeLine('');
    writeLine(`${c.cyan('▸')} ${c.bold(`[Spec Round ${round}/${maxRounds}]`)} authoring spec...`);
    if (isVerbose) writeLine(`  ${c.dim(`log: ${logPath}`)}`);
    activeLabel = `running '${harness}'...`;
    activeStartedAt = Date.now();
    if (c.isTTY) {
      if (ticker) clearInterval(ticker);
      renderSpinner();
      ticker = setInterval(renderSpinner, 1000);
      ticker?.unref?.();
    }
  };

  const handleFile = (action, file, sizeKb) => {
    if (!isVerbose) return;
    const sym = action === 'created' ? c.green('+') : c.yellow('~');
    writeLine(`  ${sym} ${file} ${c.dim(`(${sizeKb} KB)`)}`);
  };

  const handleIdle = (idleSec, totalSec, stallTimeoutSec = 0) => {
    if (isQuiet) return;
    const stallLabel = stallTimeoutSec > 0 ? ` / stall ${stallTimeoutSec}s` : '';
    if (c.isTTY) {
      activeLabel = `waiting on '${harness}' (no output ${idleSec}s${stallLabel})`;
      if (idleSec >= 60 && idleSec - lastIdleLogged >= 60) {
        lastIdleLogged = idleSec;
        const logHint = isVerbose && activeLogPath ? ` · log: ${activeLogPath}` : '';
        writeLine(`  ${c.dim(`… waiting on '${harness}' (${idleSec}s idle · ${totalSec}s total)${logHint}`)}`);
      } else {
        renderSpinner();
      }
    } else if (isVerbose && idleSec >= 60 && idleSec - lastIdleLogged >= 60) {
      lastIdleLogged = idleSec;
      writeLine(`  ${c.dim(`… waiting on '${harness}' (no output ${idleSec}s${stallLabel} · total ${totalSec}s)`)}`);
    } else if (isNormal && idleSec >= 120 && idleSec - lastIdleLogged >= 120) {
      lastIdleLogged = idleSec;
      writeLine(`  ${c.dim(`… '${harness}' is still working (no output ${idleSec}s · total ${totalSec}s)`)}`);
    }
  };

  const finishRound = (round, maxRounds, elapsedSec) => {
    stop();
    if (isQuiet) return;
    writeLine(`  ${c.green('✓')} round ${round}/${maxRounds} completed in ${elapsedSec}s`);
  };

  return {
    printBanner,
    startRound,
    handleFile,
    handleIdle,
    finishRound,
    stop,
  };
}

/**
 * Compact preflight report for `asdlc new`: one TUI line by default, a
 * structured checklist in --verbose, and silence in --quiet/--json.
 */
export function renderPreflightLines({
  sourceBranch = '',
  sourceRef = '',
  sourceSha = '',
  switchedFrom = null,
  fastForwarded = 0,
  verbose = false,
  stream = process.stdout,
} = {}) {
  const c = makePainters(stream);
  const sha = String(sourceSha || '').slice(0, 8) || 'unknown';
  const source = `${sourceRef || sourceBranch || 'source'}@${sha}`;
  if (!verbose) {
    const notes = [];
    if (switchedFrom) notes.push(`switched from ${switchedFrom}`);
    if (fastForwarded > 0) notes.push(`fast-forwarded ${fastForwarded} commit(s)`);
    const suffix = notes.length > 0 ? ` · ${notes.join(' · ')}` : '';
    return [`${c.green('✓')} ${c.bold('preflight passed')} ${c.dim(`· source ${source}${suffix}`)}`];
  }
  const lines = [`${c.bold('Preflight')} ${c.dim(`(source ${source})`)}`];
  lines.push(`  ${c.green('✓')} worktree clean`);
  lines.push(`  ${c.green('✓')} source branch ${sourceBranch || 'unknown'}${switchedFrom ? c.dim(` (switched from ${switchedFrom})`) : ''}`);
  lines.push(`  ${c.green('✓')} sync ${sourceRef || sourceBranch || 'source'}${fastForwarded > 0 ? c.dim(` (fast-forwarded ${fastForwarded} commit(s))`) : c.dim(' (up to date)')}`);
  return lines;
}

export function printPreflightReport({
  quiet = false,
  json = false,
  stream = process.stdout,
  ...rest
} = {}) {
  if (quiet || json) return;
  for (const line of renderPreflightLines({ ...rest, stream })) {
    stream.write(`${line}\n`);
  }
}

/**
 * Renders gate results (lint / verify) with progressive disclosure:
 * - Default: compact 1-line pass summary; expands only FAIL / WARN items.
 * - Verbose: aligned table of every gate.
 */
export function printGateReport({ title, results = [], verbose = false, stream = process.stdout } = {}) {
  const c = makePainters(stream);
  const write = (line = '') => stream.write(`${line}\n`);

  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail');
  const warned = results.filter((r) => r.status === 'warn');
  const skipped = results.filter((r) => r.status === 'skip').length;
  const total = results.length;

  if (verbose) {
    const nameWidth = Math.min(28, Math.max(12, ...results.map((r) => String(r.name || '').length)));
    write('');
    for (const r of results) {
      const icon = {
        pass: c.green('✓ PASS'),
        fail: c.red('× FAIL'),
        warn: c.yellow('! WARN'),
        skip: c.dim('- SKIP'),
      }[r.status] || String(r.status).toUpperCase();
      const label = String(r.name || '').padEnd(nameWidth);
      const detail = r.detail ? `  ${c.dim(r.detail)}` : '';
      write(`  ${icon}  ${label}${detail}`);
    }
    write('');
  } else if (failed.length > 0 || warned.length > 0) {
    write('');
    if (passed > 0) {
      write(`  ${c.green('✓')} ${passed}/${total} ${title} check(s) passed${skipped ? c.dim(` (${skipped} skipped)`) : ''}`);
    }
    for (const r of [...failed, ...warned]) {
      const mark = r.status === 'fail' ? c.red('×') : c.yellow('!');
      const detail = r.detail ? ` ${c.dim('—')} ${r.detail}` : '';
      write(`  ${mark} ${c.bold(r.name)}${detail}`);
    }
    write('');
  }

  if (failed.length > 0) {
    const hint = verbose ? '' : c.dim(' (run with --verbose to see all checks)');
    write(`${c.red('×')} ${title} failed: ${failed.length} check(s)${hint}`);
    return 1;
  }

  const parts = [`${passed}/${total} checks`];
  if (warned.length > 0) parts.push(`${warned.length} warning(s)`);
  if (skipped > 0) parts.push(`${skipped} skipped`);
  const humanGate = !verbose && results.find((r) => r.name === 'human-gate' && /auto-merge DENIED/i.test(String(r.detail || '')));
  const suffix = humanGate ? c.dim(' · human-gate: auto-merge DENIED') : '';
  write(`${c.green('✓')} ${title} passed (${parts.join(', ')})${suffix}`);
  return 0;
}
