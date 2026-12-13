import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { probeHarnessRoundTrip, parseJsonOutput } from '../src/run/harness.js';
import { doctorHarnessProbe } from '../src/commands/doctor.js';

function mockAdapter({ buildArgs, probeArgs }) {
  return {
    id: 'mock-probe',
    command: process.execPath,
    useStdin: true,
    probeArgs: probeArgs || ['-e', 'console.log("mock-probe 9.9.9")'],
    buildArgs,
    parseOutput: parseJsonOutput,
  };
}

test('probeHarnessRoundTrip: passes version, JSON round-trip, and session-ID parsing', async () => {
  const adapter = mockAdapter({
    buildArgs: () => ['-e', 'console.log(JSON.stringify({ ok: true, echo: "pong", session_id: "sess-42" }))'],
  });
  const probe = await probeHarnessRoundTrip('mock-probe', { adapterOverride: adapter });
  assert.equal(probe.ok, true);
  assert.equal(probe.stage, 'roundtrip');
  assert.match(probe.version, /9\.9\.9/);
  assert.equal(probe.jsonRoundTrip, true);
  assert.equal(probe.sessionIdParsed, true);
  assert.equal(probe.sessionId, 'sess-42');
  assert.equal(probe.timeoutHandled, true);
});

test('probeHarnessRoundTrip: fails closed when round-trip output is not the expected JSON', async () => {
  const adapter = mockAdapter({
    buildArgs: () => ['-e', 'console.log("I am not JSON at all")'],
  });
  const probe = await probeHarnessRoundTrip('mock-probe', { adapterOverride: adapter });
  assert.equal(probe.ok, false);
  assert.equal(probe.jsonRoundTrip, false);
  assert.equal(probe.stage, 'roundtrip');
  assert.match(probe.error, /did not parse/);
});

test('probeHarnessRoundTrip: short-timeout sub-probe terminates the harness cleanly', async () => {
  let calls = 0;
  const adapter = mockAdapter({
    buildArgs: () => {
      calls += 1;
      if (calls === 1) {
        // Round-trip probe answers instantly with valid JSON.
        return ['-e', 'console.log(JSON.stringify({ ok: true, echo: "pong", session_id: "s" }))'];
      }
      // Timeout sub-probe hangs past the window and must be killed cleanly.
      return ['-e', 'setTimeout(() => { console.log(JSON.stringify({ ok: true, echo: "pong" })); }, 10000)'];
    },
  });
  const probe = await probeHarnessRoundTrip('mock-probe', {
    adapterOverride: adapter,
    probeTimeoutMs: 250,
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.timeoutHandled, true);
  assert.equal(probe.timeoutCleanly, true);
});

test('probeHarnessRoundTrip: a harness that exits non-zero fails at the version stage', async () => {
  const adapter = mockAdapter({
    probeArgs: ['-e', 'console.error("boom"); process.exit(3)'],
    buildArgs: () => ['-e', 'console.log("{}")'],
  });
  const probe = await probeHarnessRoundTrip('mock-probe', { adapterOverride: adapter });
  assert.equal(probe.ok, false);
  assert.equal(probe.stage, 'version');
  assert.equal(probe.jsonRoundTrip, false);
  assert.match(probe.error, /exited with code 3|boom/);
});

test('doctorHarnessProbe: returns 0 on a healthy harness and 1 on a broken one (JSON config path)', async () => {
  const good = mockAdapter({
    buildArgs: () => ['-e', 'console.log(JSON.stringify({ ok: true, echo: "pong", session_id: "s" }))'],
  });
  const codeOk = await doctorHarnessProbe('mock-probe', {
    global: true,
    json: true,
    probeAdapterOverride: good,
    probeTimeoutMs: 5000,
  });
  assert.equal(codeOk, 0);

  const bad = mockAdapter({
    probeArgs: ['-e', 'process.exit(9)'],
    buildArgs: () => ['-e', 'console.log("nope")'],
  });
  const codeBad = await doctorHarnessProbe('mock-probe', {
    global: true,
    json: true,
    probeAdapterOverride: bad,
    probeTimeoutMs: 500,
  });
  assert.equal(codeBad, 1);
});

test('doctorHarnessProbe: --probe-harness is wired as a doctor flag (no new top-level command)', () => {
  const out = execFileSync(process.execPath, ['bin/asdlc.js', 'doctor', '--help'], {
    encoding: 'utf8',
    cwd: process.cwd(),
  });
  assert.match(out, /--probe-harness/);
});
