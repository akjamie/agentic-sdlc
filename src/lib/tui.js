/**
 * Lightweight, zero-dependency TUI helpers for human-friendly CLI output.
 * Respects TTY, `NO_COLOR`, and keeps `--json` mode completely untouched.
 */

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export const RETRYABLE_BLOCK_REASON_RE = /^(?:aborted|timeout_|No trusted test runner configured|upstream_dependency_blocked|invalid_red_report:compile_or_env)/;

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
  if (r === 'invalid_red_report:compile_or_env') {
    return 'compile/env error during TDD red phase (will auto-retry on resume)';
  }
  if (r.startsWith('invalid_red_report:')) {
    return `invalid TDD red phase (${r.slice('invalid_red_report:'.length)})`;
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
  if (r === 'aborted') {
    return 'interrupted by user (will auto-retry on resume)';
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

export function renderDagStatusLines(slug, tasksDoc, dagState, { stream = process.stdout } = {}) {
  const c = makePainters(stream);
  const summary = summarizeDagTasks(tasksDoc, dagState);
  const lines = [];

  lines.push(
    `${c.bold('DAG tasks')} ${c.dim(`(${summary.done.length}/${summary.total} done` +
      `${summary.retryable.length ? ` · ${summary.retryable.length} retryable` : ''}` +
      `${summary.blocked.length ? ` · ${summary.blocked.length} blocked` : ''}` +
      `${summary.pending.length ? ` · ${summary.pending.length} pending` : ''})`)}`
  );

  for (const t of tasksDoc?.tasks || []) {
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
  return lines;
}

export function createApplyTui({
  slug,
  level = '',
  runnerMode = '',
  harness = '',
  model = '',
  tasksDoc = null,
  initialState = null,
  stream = process.stdout,
} = {}) {
  const c = makePainters(stream);
  const taskMap = new Map((tasksDoc?.tasks || []).map((t) => [t.id, t]));
  const totalTasks = taskMap.size || Object.keys(initialState?.tasks || {}).length;
  let doneCount = Object.values(initialState?.tasks || {}).filter((t) => t.status === 'done').length;
  let spinnerActive = false;
  let spinnerTick = 0;
  let ticker = null;
  let activeTaskLabel = '';
  let activeStartedAt = 0;

  const taskRuntime = new Map();
  const getTaskRt = (id) => {
    if (!taskRuntime.has(id)) {
      taskRuntime.set(id, { seenFiles: new Set(), printedFiles: 0, extraFiles: 0, headerPrinted: false, lastIdleLogged: 0 });
    }
    return taskRuntime.get(id);
  };

  const renderSpinner = () => {
    if (!c.isTTY || !activeTaskLabel) return;
    const frame = SPINNER_FRAMES[spinnerTick % SPINNER_FRAMES.length];
    spinnerTick += 1;
    spinnerActive = true;
    const elapsedSec = Math.max(0, Math.round((Date.now() - activeStartedAt) / 1000));
    stream.write(`\r\u001b[2K  ${c.dim(`${frame} ${activeTaskLabel} (${elapsedSec}s)`)}`);
  };

  const startTicker = (label) => {
    activeTaskLabel = label;
    activeStartedAt = Date.now();
    if (!c.isTTY) return;
    if (ticker) clearInterval(ticker);
    renderSpinner();
    ticker = setInterval(renderSpinner, 1000);
    ticker?.unref?.();
  };

  const stopTicker = () => {
    if (ticker) {
      clearInterval(ticker);
      ticker = null;
    }
    activeTaskLabel = '';
  };

  const clearSpinner = () => {
    if (!spinnerActive) return;
    if (c.isTTY) {
      stream.write('\r\u001b[2K');
    }
    spinnerActive = false;
  };

  const writeLine = (line = '') => {
    clearSpinner();
    stream.write(`${line}\n`);
    if (c.isTTY && activeTaskLabel) {
      renderSpinner();
    }
  };

  const printBanner = () => {
    const init = summarizeDagTasks(tasksDoc, initialState);
    const meta = [
      level || null,
      runnerMode ? `mode: ${runnerMode}` : null,
      harness ? `harness: ${harness}${model ? ` (${model})` : ''}` : null,
    ].filter(Boolean).join(' · ');

    const counts = [
      `${init.total} tasks`,
      init.done.length ? `${init.done.length} done` : null,
      init.retryable.length ? `${init.retryable.length} retryable` : null,
      init.blocked.length ? `${init.blocked.length} blocked` : null,
      init.pending.length ? `${init.pending.length} pending` : null,
    ].filter(Boolean).join(' · ');

    writeLine('');
    writeLine(`${c.cyan('┌')} ${c.bold(`asdlc apply · ${slug}`)}`);
    if (meta) writeLine(`${c.cyan('│')} ${c.dim(meta)}`);
    if (init.total > 0) writeLine(`${c.cyan('└')} ${c.dim(counts)}`);
  };

  const handleProgress = (ev) => {
    const rt = getTaskRt(ev.taskId);
    if (ev.type === 'log_path') {
      rt.headerPrinted = true;
      const t = taskMap.get(ev.taskId);
      const title = ev.title || t?.title || '';
      const acs = ev.ac?.length ? ev.ac : (t?.ac || []);
      const acPart = acs.length ? ` ${c.dim(`(${acs.join(', ')})`)}` : '';
      writeLine('');
      writeLine(`${c.cyan('▸')} ${c.bold(`[${ev.taskId}]`)} ${title}${acPart}`);
      writeLine(`  ${c.dim(`log: ${ev.logPath}`)}`);
      startTicker(`running '${ev.harness || harness}'...`);
    } else if (ev.type === 'file') {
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
    } else if (ev.type === 'idle') {
      if (c.isTTY) {
        activeTaskLabel = `waiting on '${ev.harness}' (idle ${ev.idleSec}s)`;
        renderSpinner();
      } else if (ev.idleSec >= 60 && ev.idleSec - rt.lastIdleLogged >= 60) {
        rt.lastIdleLogged = ev.idleSec;
        writeLine(`  ${c.dim(`… waiting on '${ev.harness}' (idle ${ev.idleSec}s · total ${ev.totalSec}s)`)}`);
      }
    } else if (ev.type === 'harness_done') {
      stopTicker();
      clearSpinner();
      if (rt.extraFiles > 0) {
        writeLine(`  ${c.dim(`… +${rt.extraFiles} more file(s) (see log)`)}`);
      }
      writeLine(`  ${c.green('✓')} agent finished in ${ev.durationSec}s (${ev.commitCount} commit(s)) ${c.dim('· verifying tests...')}`);
    }
  };

  const handleEvent = (ev) => {
    const taskId = ev.taskId;
    if (ev.type === 'run.started' || ev.type === 'plan.snapshot' || ev.type === 'task.requeued') {
      return;
    }
    if (ev.type === 'task.started') {
      // Header is printed by `log_path` progress event; only fallback if no progress adapter is attached
      return;
    }
    if (ev.type === 'red.recorded' || ev.type === 'green.recorded') {
      return;
    }
    if (ev.type === 'merged') {
      doneCount += 1;
      const progress = totalTasks > 0 ? c.dim(` [${doneCount}/${totalTasks} done]`) : '';
      writeLine(`  ${c.green('✓')} ${c.bold('TDD red → green → merged')}${progress}`);
      return;
    }
    if (ev.type === 'blocked') {
      stopTicker();
      const reason = humanizeReason(ev.payload?.reason);
      const retryable = isRetryableBlockReason(ev.payload?.reason);
      const icon = retryable ? c.yellow('↻') : c.red('✗');
      const prefix = taskId && !getTaskRt(taskId).headerPrinted ? `${c.bold(`[${taskId}]`)} ` : '  ';
      writeLine(`${prefix}${icon} ${reason}`);
      return;
    }
    if (ev.type === 'run.paused' || ev.type === 'run.finished') {
      stopTicker();
      clearSpinner();
    }
  };

  const printInterrupting = () => {
    stopTicker();
    writeLine(`\n${c.yellow('⚠')} Interrupting gracefully (finishing cleanup, press Ctrl+C again to force exit)...`);
  };

  const printSummary = ({ status, pausedReason = null, durationMs = 0, state = null } = {}) => {
    stopTicker();
    clearSpinner();
    const summary = summarizeDagTasks(tasksDoc, state);
    const dur = formatDuration(durationMs);

    writeLine('');
    if (status === 'paused') {
      writeLine(`${c.yellow('⏸')} ${c.bold(`Paused: ${humanizeReason(pausedReason || 'checkpoint')}`)} ${c.dim(`(${dur})`)}`);
    } else if (status === 'completed') {
      writeLine(`${c.green('✓')} ${c.bold(`All ${summary.total} task(s) completed`)} ${c.dim(`(${dur})`)}`);
    } else {
      writeLine(`${c.red('✗')} ${c.bold(`Run finished with status '${status}'`)} ${c.dim(`(${dur})`)}`);
    }

    if (summary.done.length > 0) {
      writeLine(`  ${c.green('Done')} (${summary.done.length}):      ${formatIdList(summary.done)}`);
    }
    if (summary.retryable.length > 0) {
      writeLine(`  ${c.yellow('Retryable')} (${summary.retryable.length}): ${formatIdList(summary.retryable)}`);
    }
    if (summary.blocked.length > 0) {
      writeLine(`  ${c.red('Blocked')} (${summary.blocked.length}):   ${formatIdList(summary.blocked)}`);
    }
    if (summary.pending.length > 0) {
      writeLine(`  ${c.dim('Pending')} (${summary.pending.length}):   ${formatIdList(summary.pending)}`);
    }

    if (status === 'paused') {
      writeLine(`  ${c.dim(`Next: run \`asdlc apply ${slug}\` to continue, or \`asdlc status ${slug}\` for details.`)}`);
    } else if (status !== 'completed') {
      writeLine(`  ${c.dim(`Next: run \`asdlc status ${slug}\` to inspect blocked tasks.`)}`);
    }
  };

  return {
    printBanner,
    handleProgress,
    handleEvent,
    printInterrupting,
    printSummary,
    clearSpinner,
  };
}
