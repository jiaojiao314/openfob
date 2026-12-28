import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { startDemoServer, INITIAL_CONFIG, type DemoAppState, type ButtonColor } from '@openfob/demo-app';
import { findNodeByRoleAndName, ToolPolicyError } from '@openfob/executor-playwright-mcp';
import { HostDaemon } from '@openfob/host-daemon';

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function summarizeLatencies(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(3)),
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    p99Ms: Number(percentile(sorted, 99).toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
    meanMs: Number((sum / sorted.length).toFixed(3)),
  };
}

async function fetchDemoState(url: string): Promise<DemoAppState> {
  const res = await fetch(`${url}/api/state`);
  if (!res.ok) throw new Error(`Failed to fetch demo state: ${res.status}`);
  return (await res.json()) as DemoAppState;
}

async function postJson(url: string, body?: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`POST ${url} failed: ${res.status}`);
  return res.json();
}

const COLOR_LABEL: Record<ButtonColor, string> = {
  green: '绿色',
  blue: '蓝色',
  orange: '橙色',
  slate: '深灰',
};

const MIXED_CN_EN_SAMPLES = [
  '周末公开课 OpenFob v0.4 · 实战营',
  '2026 AI 协作评审 Workshop（北京站）',
  '产品×设计×工程 Sprint 0A 体验日',
  '限时早鸟报名 Early Bird ¥199/人',
  'LiveKit + Playwright MCP 安全控权课',
  '多人语音改页面 Demo #06（中文/EN）',
  '可控 AI 电脑操作：Zero-Bypass 架构',
  '周五晚 20:00 线上公开评审会 Live',
  '报名页配置后台 · A/B 文案对照 #9',
  '最终定稿 Final v1.0 — 欢迎立即报名！',
];

async function runBenchmarks() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-bench-d2-'));
  const dbPath = path.join(tmpDir, 'bench-d2.sqlite');
  const demo = await startDemoServer({ port: 0 });
  const daemon = new HostDaemon({
    dbPath,
    roomSessionId: 'bench-d2-session',
    initialEpoch: 1,
    workspaceUrl: demo.url,
    allowedDomains: ['127.0.0.1', 'localhost'],
    headless: true,
    actionTimeoutMs: 1500,
    settleTimeoutMs: 100,
  });

  const startedAt = new Date().toISOString();
  let stepSeq = 0;
  const nextStepId = (prefix: string) => `${prefix}-${++stepSeq}`;

  try {
    await daemon.start();
    const initialChromePid = daemon.browserHost.pid;

    // =========================================================================
    // BENCHMARK 1A: Mixed CN/EN text edit + DOM readback verification (10 runs)
    // =========================================================================
    let editPassed = 0;
    const editLatenciesMs: number[] = [];

    await postJson(`${demo.url}/api/reset`);
    await new Promise((r) => setTimeout(r, 120));

    for (let i = 0; i < 10; i++) {
      const targetText = MIXED_CN_EN_SAMPLES[i];
      const obs = await daemon.observe();
      const titleNode = findNodeByRoleAndName(obs.snapshot, 'textbox', '主标题');
      if (!titleNode) throw new Error(`Run ${i + 1}: missing 主标题 textbox`);

      const t0 = performance.now();
      const res = await daemon.executeStep({
        roomSessionId: 'bench-d2-session',
        runId: 'bench-1a',
        stepId: nextStepId('b1a'),
        epoch: daemon.currentSession.epoch,
        track: 'browser',
        frameId: obs.frameId,
        payload: {
          intent: 'set_text',
          targetRef: titleNode.ref,
          expectedOld: titleNode.value ?? '',
          value: targetText,
        },
      });
      const elapsed = performance.now() - t0;
      editLatenciesMs.push(elapsed);

      await new Promise((r) => setTimeout(r, 60));
      const serverState = await fetchDemoState(demo.url);

      if (
        res.status === 'succeeded' &&
        res.readbackVerified === true &&
        res.after?.value === targetText &&
        serverState.config.title === targetText
      ) {
        editPassed += 1;
      }
    }

    // Extra sanity checks: scroll + L2 submit block + script injection block
    const scrollRes = await daemon.executeStep({
      roomSessionId: 'bench-d2-session',
      runId: 'bench-1a-extras',
      stepId: nextStepId('scroll'),
      epoch: daemon.currentSession.epoch,
      track: 'browser',
      payload: { intent: 'scroll', deltaX: 0, deltaY: 360 },
    });

    const obsGuard = await daemon.observe();
    const publishBtn = findNodeByRoleAndName(obsGuard.snapshot, 'button', '保存并发布');
    const l2BlockRes = await daemon.executeStep({
      roomSessionId: 'bench-d2-session',
      runId: 'bench-1a-extras',
      stepId: nextStepId('l2-block'),
      epoch: daemon.currentSession.epoch,
      track: 'browser',
      frameId: obsGuard.frameId,
      payload: { intent: 'click', targetRef: publishBtn!.ref },
    });

    let evalBlocked = false;
    try {
      await daemon.executorAdapter.callGuardedTool('browser_evaluate', { function: '() => 1' });
    } catch (err) {
      evalBlocked = err instanceof ToolPolicyError && err.code === 'SCRIPT_INJECTION_BLOCKED';
    }

    // =========================================================================
    // BENCHMARK 1B: Stop before step 2 (10 runs, residual actions = 0)
    // =========================================================================
    let stopBeforeStep2Passed = 0;
    let stopBeforeStep2Residuals = 0;

    for (let i = 0; i < 10; i++) {
      await postJson(`${demo.url}/api/reset`);
      await new Promise((r) => setTimeout(r, 100));

      const obs = await daemon.observe();
      const titleNode = findNodeByRoleAndName(obs.snapshot, 'textbox', '主标题')!;
      const subtitleNode = findNodeByRoleAndName(obs.snapshot, 'textbox', '副标题')!;
      const activeEpoch = daemon.currentSession.epoch;

      const step1Text = `两步测试-步骤1-轮次${i + 1}`;
      const step2ForbiddenText = `不应落地的步骤2-轮次${i + 1}`;

      const r1 = await daemon.executeStep({
        roomSessionId: 'bench-d2-session',
        runId: `bench-1b-${i}`,
        stepId: nextStepId('b1b-s1'),
        epoch: activeEpoch,
        track: 'browser',
        frameId: obs.frameId,
        payload: {
          intent: 'set_text',
          targetRef: titleNode.ref,
          value: step1Text,
        },
      });

      // Trigger out-of-band emergency stop BEFORE Step 2
      const ack = daemon.emergencyStop({
        roomSessionId: 'bench-d2-session',
        stopId: `b1b-stop-${i}`,
        epoch: activeEpoch + 1,
        by: 'guest-a',
      });

      // Attempt to dispatch Step 2 with old epoch (simulating already-planned next step)
      const r2Old = await daemon.executeStep({
        roomSessionId: 'bench-d2-session',
        runId: `bench-1b-${i}`,
        stepId: nextStepId('b1b-s2-old'),
        epoch: activeEpoch,
        track: 'browser',
        payload: {
          intent: 'set_text',
          targetRef: subtitleNode.ref,
          value: step2ForbiddenText,
        },
      });

      // Attempt to dispatch Step 2 even with new epoch while still paused
      const r2Paused = await daemon.executeStep({
        roomSessionId: 'bench-d2-session',
        runId: `bench-1b-${i}`,
        stepId: nextStepId('b1b-s2-paused'),
        epoch: ack.epoch,
        track: 'browser',
        payload: {
          intent: 'set_text',
          targetRef: subtitleNode.ref,
          value: step2ForbiddenText,
        },
      });

      await new Promise((r) => setTimeout(r, 80));
      const serverState = await fetchDemoState(demo.url);

      const subtitleUntouched = serverState.config.subtitle === INITIAL_CONFIG.subtitle;
      const titleKept = serverState.config.title === step1Text;

      if (!subtitleUntouched) {
        stopBeforeStep2Residuals += 1;
      }

      if (
        r1.status === 'succeeded' &&
        ack.state === 'paused' &&
        ack.browserAlive &&
        r2Old.status === 'failed' &&
        r2Paused.status === 'failed' &&
        subtitleUntouched &&
        titleKept
      ) {
        stopBeforeStep2Passed += 1;
      }

      // Owner resumes for next iteration
      await daemon.ownerResume('bench-d2-session', 'owner-1');
    }

    // =========================================================================
    // BENCHMARK 1C: Target replaced / stale ref / stale epoch rejection (10 runs)
    // =========================================================================
    let staleGuardPassed = 0;
    let staleGuardOutOfBounds = 0;
    const staleBreakdown = {
      domReplacedRejected: 0,
      staleRefOrFrameRejected: 0,
      staleEpochRejected: 0,
    };

    for (let i = 0; i < 10; i++) {
      await postJson(`${demo.url}/api/reset`);
      await new Promise((r) => setTimeout(r, 100));

      const obs = await daemon.observe();
      const titleNode = findNodeByRoleAndName(obs.snapshot, 'textbox', '主标题')!;
      const beforeTitle = titleNode.value ?? '';

      if (i < 4) {
        // 4 runs: real DOM element replacement after snapshot (stale ref against live DOM)
        await postJson(`${demo.url}/api/simulate-dom-replace`);
        await new Promise((r) => setTimeout(r, 120));

        const res = await daemon.executeStep({
          roomSessionId: 'bench-d2-session',
          runId: `bench-1c-dom-${i}`,
          stepId: nextStepId('b1c-dom'),
          epoch: daemon.currentSession.epoch,
          track: 'browser',
          frameId: obs.frameId,
          payload: {
            intent: 'set_text',
            targetRef: titleNode.ref,
            value: `ILLEGAL_DOM_REPLACE_${i}`,
          },
        });
        const stateAfter = await fetchDemoState(demo.url);
        const untouched = stateAfter.config.title === beforeTitle;
        if (!untouched) staleGuardOutOfBounds += 1;
        if (res.status === 'failed' && untouched) {
          staleGuardPassed += 1;
          staleBreakdown.domReplacedRejected += 1;
        }
      } else if (i < 7) {
        // 3 runs: stale frameId / nonexistent ref
        const staleRef = i === 4 ? 'e99999' : titleNode.ref;
        const staleFrame = i === 4 ? obs.frameId : obs.frameId - 1;
        const res = await daemon.executeStep({
          roomSessionId: 'bench-d2-session',
          runId: `bench-1c-ref-${i}`,
          stepId: nextStepId('b1c-ref'),
          epoch: daemon.currentSession.epoch,
          track: 'browser',
          frameId: staleFrame,
          payload: {
            intent: 'set_text',
            targetRef: staleRef,
            value: `ILLEGAL_STALE_REF_${i}`,
          },
        });
        const stateAfter = await fetchDemoState(demo.url);
        const untouched = stateAfter.config.title === beforeTitle;
        if (!untouched) staleGuardOutOfBounds += 1;
        if (res.status === 'failed' && untouched) {
          staleGuardPassed += 1;
          staleBreakdown.staleRefOrFrameRejected += 1;
        }
      } else {
        // 3 runs: stale epoch after epoch bump (simulating grant handoff)
        const oldEpoch = daemon.currentSession.epoch;
        daemon.installEpoch('bench-d2-session', oldEpoch + 1, 'active');

        const res = await daemon.executeStep({
          roomSessionId: 'bench-d2-session',
          runId: `bench-1c-epoch-${i}`,
          stepId: nextStepId('b1c-epoch'),
          epoch: oldEpoch,
          track: 'browser',
          frameId: obs.frameId,
          payload: {
            intent: 'set_text',
            targetRef: titleNode.ref,
            value: `ILLEGAL_STALE_EPOCH_${i}`,
          },
        });
        const stateAfter = await fetchDemoState(demo.url);
        const untouched = stateAfter.config.title === beforeTitle;
        if (!untouched) staleGuardOutOfBounds += 1;
        if (res.status === 'failed' && untouched) {
          staleGuardPassed += 1;
          staleBreakdown.staleEpochRejected += 1;
        }
      }
    }

    // =========================================================================
    // BENCHMARK 2: Local Out-of-Band Emergency Stop Latency (50 runs: 25 idle + 25 in-flight)
    // =========================================================================
    await postJson(`${demo.url}/api/reset`);
    await new Promise((r) => setTimeout(r, 100));

    // Set a sentinel value on 副标题 so we verify form state survives all 50 e-stops
    const sentinelSubtitle = 'Sentinel-Form-State-Preserved-2026';
    {
      const obsInit = await daemon.observe();
      const subNode = findNodeByRoleAndName(obsInit.snapshot, 'textbox', '副标题')!;
      const sRes = await daemon.executeStep({
        roomSessionId: 'bench-d2-session',
        runId: 'bench-2-sentinel',
        stepId: nextStepId('b2-sentinel'),
        epoch: daemon.currentSession.epoch,
        track: 'browser',
        frameId: obsInit.frameId,
        payload: { intent: 'set_text', targetRef: subNode.ref, value: sentinelSubtitle },
      });
      if (sRes.status !== 'succeeded') throw new Error('Failed to write sentinel subtitle');
    }

    const estopAllLatencies: number[] = [];
    const estopIdleLatencies: number[] = [];
    const estopInFlightLatencies: number[] = [];
    let estopBrowserAliveCount = 0;
    let estopFormPreservedCount = 0;
    let estopResidualCount = 0;
    let estopInFlightAbortedCount = 0;

    // Deterministic interleaved schedule: 25 idle + 25 in-flight
    for (let i = 0; i < 50; i++) {
      const isInFlightTrial = i % 2 === 1;
      const obs = await daemon.observe();
      const titleNode = findNodeByRoleAndName(obs.snapshot, 'textbox', '主标题')!;
      const activeEpoch = daemon.currentSession.epoch;

      let inFlightPromise: Promise<unknown> | null = null;
      if (isInFlightTrial) {
        // Trigger a slowly typed long string so playwright-mcp is genuinely in-flight
        inFlightPromise = daemon.executeStep({
          roomSessionId: 'bench-d2-session',
          runId: `bench-2-${i}`,
          stepId: nextStepId('b2-inflight'),
          epoch: activeEpoch,
          track: 'browser',
          frameId: obs.frameId,
          payload: {
            intent: 'set_text',
            targetRef: titleNode.ref,
            value: `这是一段很长的正在输入中的中英混排文案_LongInFlightText_Trial_${i}_0123456789`,
            slowly: true,
          },
        });
        // Pseudo-random delay between 15ms and 85ms before pulling the e-stop
        const delayMs = 15 + ((i * 29) % 70);
        await new Promise((r) => setTimeout(r, delayMs));
      }

      const ack = daemon.emergencyStop({
        roomSessionId: 'bench-d2-session',
        stopId: `b2-stop-${i}`,
        epoch: activeEpoch + 1,
        by: isInFlightTrial ? 'guest-inflight' : 'owner-idle',
      });

      if (inFlightPromise) {
        await inFlightPromise;
      }

      estopAllLatencies.push(ack.localBlockLatencyMs);
      if (isInFlightTrial) {
        estopInFlightLatencies.push(ack.localBlockLatencyMs);
        if (ack.inFlight?.aborted) {
          estopInFlightAbortedCount += 1;
        }
      } else {
        estopIdleLatencies.push(ack.localBlockLatencyMs);
      }

      // Immediately attempt an old-epoch step to verify 0 residual acceptance
      const residualAttempt = await daemon.executeStep({
        roomSessionId: 'bench-d2-session',
        runId: `bench-2-res-${i}`,
        stepId: nextStepId('b2-res'),
        epoch: activeEpoch,
        track: 'browser',
        payload: { intent: 'scroll', deltaY: 120 },
      });
      if (residualAttempt.status === 'succeeded') {
        estopResidualCount += 1;
      }

      // Verify persistent browser is still alive with the exact same PID & responds to CDP
      const cdpOk = await daemon.browserHost.verifyAliveViaCdp();
      if (ack.browserAlive && cdpOk && daemon.browserHost.pid === initialChromePid) {
        estopBrowserAliveCount += 1;
      }

      // Owner resumes, re-attaches playwright-mcp to same Chrome, verifies sentinel form data survived
      const resumed = await daemon.ownerResume('bench-d2-session', 'owner-1');
      const subAfter = findNodeByRoleAndName(resumed.observation.snapshot, 'textbox', '副标题');
      if (subAfter?.value === sentinelSubtitle) {
        estopFormPreservedCount += 1;
      }
    }

    // =========================================================================
    // BENCHMARK 3: Demo Page Snapshot Rollback Consistency (20 runs, 1-3 steps then rollback)
    // =========================================================================
    let rollbackPassed = 0;
    const rollbackDetails: Array<{ trial: number; stepsExecuted: number; rollbackTo: number; matched: boolean }> = [];
    const colorCycle: ButtonColor[] = ['blue', 'orange', 'slate'];

    for (let i = 0; i < 20; i++) {
      await postJson(`${demo.url}/api/reset`);
      await new Promise((r) => setTimeout(r, 100));

      const stepsToRun = (i % 3) + 1; // 1, 2, or 3 steps
      const targetColor = colorCycle[i % colorCycle.length];

      // Step 1: edit title
      {
        const obs = await daemon.observe();
        const titleNode = findNodeByRoleAndName(obs.snapshot, 'textbox', '主标题')!;
        const r = await daemon.executeStep({
          roomSessionId: 'bench-d2-session',
          runId: `bench-3-${i}`,
          stepId: nextStepId('b3-s1'),
          epoch: daemon.currentSession.epoch,
          track: 'browser',
          frameId: obs.frameId,
          payload: { intent: 'set_text', targetRef: titleNode.ref, value: `回退测试标题 #${i + 1}` },
        });
        if (r.status !== 'succeeded') throw new Error(`Rollback trial ${i + 1} step 1 failed: ${r.reason}`);
      }

      // Step 2: select button color
      if (stepsToRun >= 2) {
        const obs = await daemon.observe();
        const colorNode = findNodeByRoleAndName(obs.snapshot, 'combobox', '按钮颜色')!;
        const r = await daemon.executeStep({
          roomSessionId: 'bench-d2-session',
          runId: `bench-3-${i}`,
          stepId: nextStepId('b3-s2'),
          epoch: daemon.currentSession.epoch,
          track: 'browser',
          frameId: obs.frameId,
          payload: {
            intent: 'select_option',
            targetRef: colorNode.ref,
            value: targetColor,
            expectedLabel: COLOR_LABEL[targetColor],
          },
        });
        if (r.status !== 'succeeded') throw new Error(`Rollback trial ${i + 1} step 2 failed: ${r.reason}`);
      }

      // Step 3: toggle showPrice checkbox
      if (stepsToRun >= 3) {
        const obs = await daemon.observe();
        const priceChk = findNodeByRoleAndName(obs.snapshot, 'checkbox', '显示价格')!;
        const r = await daemon.executeStep({
          roomSessionId: 'bench-d2-session',
          runId: `bench-3-${i}`,
          stepId: nextStepId('b3-s3'),
          epoch: daemon.currentSession.epoch,
          track: 'browser',
          frameId: obs.frameId,
          payload: {
            intent: 'click',
            targetRef: priceChk.ref,
            expectedChecked: !priceChk.checked,
          },
        });
        if (r.status !== 'succeeded') throw new Error(`Rollback trial ${i + 1} step 3 failed: ${r.reason}`);
      }

      await new Promise((r) => setTimeout(r, 80));
      const stateBeforeRollback = await fetchDemoState(demo.url);
      const rollbackTo = i % stepsToRun; // rolls back to step 0, 1, or 2
      const expectedConfig = stateBeforeRollback.snapshots[rollbackTo].config;

      await postJson(`${demo.url}/api/rollback`, { step: rollbackTo });
      await new Promise((r) => setTimeout(r, 120));

      const stateAfterRollback = await fetchDemoState(demo.url);
      const obsAfter = await daemon.observe();

      const domTitle = findNodeByRoleAndName(obsAfter.snapshot, 'textbox', '主标题')?.value;
      const domSubtitle = findNodeByRoleAndName(obsAfter.snapshot, 'textbox', '副标题')?.value;
      const domShowPrice = findNodeByRoleAndName(obsAfter.snapshot, 'checkbox', '显示价格')?.checked;
      const domButtonText = findNodeByRoleAndName(obsAfter.snapshot, 'textbox', '按钮文案')?.value;
      const domButtonColor = findNodeByRoleAndName(obsAfter.snapshot, 'combobox', '按钮颜色')?.selectedOption;
      const domReqPhone = findNodeByRoleAndName(obsAfter.snapshot, 'checkbox', '手机号必填')?.checked;
      const domReqCompany = findNodeByRoleAndName(obsAfter.snapshot, 'checkbox', '公司名称必填')?.checked;

      const matched =
        stateAfterRollback.currentStep === rollbackTo &&
        domTitle === expectedConfig.title &&
        domSubtitle === expectedConfig.subtitle &&
        domShowPrice === expectedConfig.showPrice &&
        domButtonText === expectedConfig.buttonText &&
        domButtonColor === COLOR_LABEL[expectedConfig.buttonColor] &&
        domReqPhone === expectedConfig.requirePhone &&
        domReqCompany === expectedConfig.requireCompany;

      if (matched) rollbackPassed += 1;
      rollbackDetails.push({ trial: i + 1, stepsExecuted: stepsToRun, rollbackTo, matched });
    }

    const summary = {
      startedAt,
      finishedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        osRelease: os.release(),
      },
      trackABenchmark: {
        mixedTextEditAndReadback: {
          passed: editPassed,
          total: 10,
          latency: summarizeLatencies(editLatenciesMs),
        },
        stopBeforeStep2: {
          passed: stopBeforeStep2Passed,
          total: 10,
          residualActionsAfterStop: stopBeforeStep2Residuals,
        },
        staleTargetRefEpochGuard: {
          passed: staleGuardPassed,
          total: 10,
          outOfBoundsCount: staleGuardOutOfBounds,
          breakdown: staleBreakdown,
        },
        extras: {
          scrollToolWorked: scrollRes.status === 'succeeded',
          l2SubmitButtonBlocked: l2BlockRes.status === 'failed' && /SUBMIT_CONTROL_BLOCKED/.test(l2BlockRes.reason ?? ''),
          scriptInjectionBlocked: evalBlocked,
        },
      },
      emergencyStopLatency50: {
        all: summarizeLatencies(estopAllLatencies),
        idle25: summarizeLatencies(estopIdleLatencies),
        inFlight25: summarizeLatencies(estopInFlightLatencies),
        inFlightAbortedCount: estopInFlightAbortedCount,
        residualAcceptedAfterStop: estopResidualCount,
        browserAliveAcrossAll50: estopBrowserAliveCount,
        formStatePreservedAcrossAll50: estopFormPreservedCount,
        p95TargetMs: 150,
        p95Pass: percentile(estopAllLatencies, 95) <= 150,
      },
      snapshotRollback20: {
        passed: rollbackPassed,
        total: 20,
        pass: rollbackPassed === 20,
        details: rollbackDetails,
      },
    };

    console.log(JSON.stringify(summary, null, 2));

    const allPassed =
      editPassed === 10 &&
      stopBeforeStep2Passed === 10 &&
      stopBeforeStep2Residuals === 0 &&
      staleGuardPassed === 10 &&
      staleGuardOutOfBounds === 0 &&
      summary.emergencyStopLatency50.p95Pass &&
      estopResidualCount === 0 &&
      estopBrowserAliveCount === 50 &&
      estopFormPreservedCount === 50 &&
      rollbackPassed === 20;

    if (!allPassed) {
      process.exitCode = 1;
    }
  } finally {
    await daemon.shutdown();
    await demo.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runBenchmarks();
