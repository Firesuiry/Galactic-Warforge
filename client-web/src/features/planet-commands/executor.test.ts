import type { Command } from "@shared/types";
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  submitPlanetCommand,
  submitPlanetCommandBatch,
} from "@/features/planet-commands/executor";
import { reportLocalPreflightBlock } from "@/features/planet-commands/local-preflight";
import { usePlanetCommandStore } from "@/features/planet-commands/store";
import { useNotificationsStore } from "@/features/notifications/store";

const { sfxMock } = vi.hoisted(() => ({
  sfxMock: {
    commandOk: vi.fn(),
    commandFail: vi.fn(),
    invalidPlace: vi.fn(),
  },
}));

vi.mock("@/engine/audio", () => ({
  sfx: sfxMock,
}));

describe("planet command executor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    usePlanetCommandStore.getState().resetForPlanet("planet-1-1");
    useNotificationsStore.getState().resetNotifications();
    sfxMock.commandOk.mockClear();
    sfxMock.commandFail.mockClear();
    sfxMock.invalidPlace.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("accepted 后在超时补拉 snapshot，并用 authoritative 结果回写", async () => {
    const execute = vi.fn().mockResolvedValue({
      request_id: "req-build-1",
      accepted: true,
      enqueue_tick: 320,
      results: [
        {
          command_index: 0,
          status: "queued",
          code: "OK",
          message: "build accepted",
        },
      ],
    });
    const fetchAuthoritativeSnapshot = vi.fn().mockResolvedValue({
      available_from_tick: 1,
      has_more: false,
      events: [
        {
          event_id: "evt-command-result-build",
          tick: 321,
          event_type: "command_result",
          visibility_scope: "p1",
          payload: {
            request_id: "req-build-1",
            code: "OK",
            message: "wind_turbine 已开始施工",
          },
        },
      ],
    });

    await submitPlanetCommand({
      commandType: "build",
      planetId: "planet-1-1",
      execute,
      fetchAuthoritativeSnapshot,
      recoveryTimeoutMs: 800,
    });

    expect(usePlanetCommandStore.getState().journal[0]).toMatchObject({
      requestId: "req-build-1",
      status: "pending",
    });
    expect(sfxMock.commandOk).toHaveBeenCalledTimes(1);
    expect(sfxMock.commandFail).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchAuthoritativeSnapshot).toHaveBeenCalledWith({
      planetId: "planet-1-1",
      requestId: "req-build-1",
    });
    expect(usePlanetCommandStore.getState().journal[0]).toMatchObject({
      requestId: "req-build-1",
      status: "succeeded",
      authoritativeMessage: "wind_turbine 已开始施工",
      authoritativeSource: "snapshot",
    });
  });

  it("SSE 已先回写时，不再触发 snapshot 补拉", async () => {
    const execute = vi.fn().mockResolvedValue({
      request_id: "req-scan-2",
      accepted: true,
      enqueue_tick: 410,
      results: [
        {
          command_index: 0,
          status: "queued",
          code: "OK",
          message: "scan_planet accepted",
        },
      ],
    });
    const fetchAuthoritativeSnapshot = vi.fn();

    await submitPlanetCommand({
      commandType: "scan_planet",
      planetId: "planet-1-1",
      execute,
      fetchAuthoritativeSnapshot,
      recoveryTimeoutMs: 500,
    });

    act(() => {
      usePlanetCommandStore.getState().reconcileAuthoritativeEvent({
        event_id: "evt-command-result-scan",
        tick: 411,
        event_type: "command_result",
        visibility_scope: "p1",
        payload: {
          request_id: "req-scan-2",
          code: "OK",
          message: "planet scan complete",
        },
      } as never);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(fetchAuthoritativeSnapshot).not.toHaveBeenCalled();
    expect(usePlanetCommandStore.getState().journal[0]).toMatchObject({
      requestId: "req-scan-2",
      status: "succeeded",
      authoritativeSource: "event",
    });
  });

  it("回归（试玩 1013 H）：请求在途时最新反馈就是这条命令，回执到达后原位替换", async () => {
    let resolveCommand: ((value: unknown) => void) | undefined;
    const execute = vi.fn(() => new Promise((resolve) => {
      resolveCommand = resolve;
    }));

    const pendingSubmit = submitPlanetCommand({
      commandType: "scan_planet",
      planetId: "planet-1-1",
      execute: execute as never,
    });

    // 还没有任何回执：账本里已经有一条 pending 占位，文案说明「已提交，等待服务器确认…」。
    const placeholder = usePlanetCommandStore.getState().journal[0];
    expect(placeholder).toMatchObject({
      commandType: "scan_planet",
      planetId: "planet-1-1",
      status: "pending",
      acceptedMessage: "扫描行星已提交，等待服务器确认…",
    });

    await act(async () => {
      resolveCommand?.({
        request_id: "req-scan-pending",
        accepted: true,
        enqueue_tick: 500,
        results: [{ command_index: 0, status: "queued", code: "OK", message: "scan_planet accepted" }],
      });
      await pendingSubmit;
    });

    // 占位被原位替换成服务器 request_id，位置不变（没有插到队首、也没有留下两条）。
    const journal = usePlanetCommandStore.getState().journal;
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({
      requestId: "req-scan-pending",
      status: "pending",
      acceptedMessage: "scan_planet accepted",
    });
  });

  it("本地提交失败时只向玩家展示翻译后的文案，原文留在 debugMessage", async () => {
    const execute = vi.fn().mockRejectedValue(new Error("502 Bad Gateway"));

    await submitPlanetCommand({
      commandType: "produce",
      planetId: "planet-1-1",
      execute,
    });

    const entry = usePlanetCommandStore.getState().journal[0];
    expect(entry).toMatchObject({
      status: "failed",
      authoritativeCode: "LOCAL_ERROR",
      authoritativeMessage: "服务器连接异常，请稍后重试。",
      debugMessage: "502 Bad Gateway",
    });
    expect(sfxMock.commandFail).toHaveBeenCalledTimes(1);
    expect(sfxMock.commandOk).not.toHaveBeenCalled();
  });

  it("服务端拒绝时播 commandFail", async () => {
    const execute = vi.fn().mockResolvedValue({
      request_id: "req-reject-1",
      accepted: false,
      results: [
        {
          command_index: 0,
          status: "rejected",
          code: "INSUFFICIENT_RESOURCES",
          message: "矿石不足",
        },
      ],
    });

    await submitPlanetCommand({
      commandType: "build",
      planetId: "planet-1-1",
      execute,
    });

    expect(usePlanetCommandStore.getState().journal[0]).toMatchObject({
      status: "failed",
      authoritativeCode: "INSUFFICIENT_RESOURCES",
    });
    expect(sfxMock.commandFail).toHaveBeenCalledTimes(1);
    expect(sfxMock.commandOk).not.toHaveBeenCalled();
  });

  it("服务端拒绝时弹出显眼的失败 toast（中文原文直出）", async () => {
    const execute = vi.fn().mockResolvedValue({
      request_id: "req-reject-2",
      accepted: false,
      results: [
        {
          command_index: 0,
          status: "rejected",
          code: "INSUFFICIENT_RESOURCES",
          message: "建造还需要 1 个齿轮",
        },
      ],
    });

    await submitPlanetCommand({
      commandType: "build",
      planetId: "planet-1-1",
      execute,
    });

    const toasts = useNotificationsStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      kind: "danger",
      title: "建造失败",
      body: "建造还需要 1 个齿轮",
    });
    // 服务端中文文案直接进入日志
    expect(usePlanetCommandStore.getState().journal[0]).toMatchObject({
      status: "failed",
      authoritativeMessage: "建造还需要 1 个齿轮",
      debugMessage: "建造还需要 1 个齿轮",
    });
  });

  it("GAME_FINISHED 拒绝时提示对局已结束并链到结算页", async () => {
    const execute = vi.fn().mockResolvedValue({
      request_id: "req-finished",
      accepted: false,
      results: [
        {
          command_index: 0,
          status: "rejected",
          code: "GAME_FINISHED",
          message: "game finished: victory already declared, commands are no longer accepted",
        },
      ],
    });

    await submitPlanetCommand({
      commandType: "build",
      planetId: "planet-1-1",
      execute,
    });

    expect(useNotificationsStore.getState().toasts[0]).toMatchObject({
      kind: "danger",
      title: "对局已结束",
      body: "对局已结束，请前往结算页查看战报。",
      href: "/settlement",
    });
    expect(usePlanetCommandStore.getState().journal[0]).toMatchObject({
      status: "failed",
      authoritativeCode: "GAME_FINISHED",
      authoritativeMessage: "对局已结束，请前往结算页查看战报。",
    });
  });

  it("本地提交失败时同样弹出失败 toast", async () => {
    const execute = vi.fn().mockRejectedValue(new Error("fetch failed"));

    await submitPlanetCommand({
      commandType: "build",
      planetId: "planet-1-1",
      execute,
    });

    expect(useNotificationsStore.getState().toasts[0]).toMatchObject({
      kind: "danger",
      title: "建造失败",
      body: "服务器连接异常，请稍后重试。",
    });
  });

  it("silentOk: true 时 HTTP 受理不重复播 commandOk，但拒绝仍播 commandFail（消除双声）", async () => {
    await submitPlanetCommand({
      commandType: "build",
      planetId: "planet-1-1",
      silentOk: true,
      execute: vi.fn().mockResolvedValue({
        request_id: "req-silent-ok",
        accepted: true,
        enqueue_tick: 10,
        results: [{ command_index: 0, status: "accepted", code: "OK", message: "已受理" }],
      }),
    });

    expect(sfxMock.commandOk).not.toHaveBeenCalled();
    expect(sfxMock.commandFail).not.toHaveBeenCalled();

    await submitPlanetCommand({
      commandType: "build",
      planetId: "planet-1-1",
      silentOk: true,
      execute: vi.fn().mockResolvedValue({
        request_id: "req-silent-reject",
        accepted: false,
        enqueue_tick: 11,
        results: [{ command_index: 0, status: "rejected", code: "INVALID_POSITION", message: "位置被占用" }],
      }),
    });

    expect(sfxMock.commandOk).not.toHaveBeenCalled();
    expect(sfxMock.commandFail).toHaveBeenCalledTimes(1);
  });

  it("submitPlanetCommandBatch 单次 POST /commands 下发整批命令，写精简日志摘要并返回对齐 commandIds", async () => {
    const commands: Command[] = Array.from({ length: 8 }, (_, i) => ({
      type: "build",
      target: { layer: "planet", planet_id: "planet-1-1", position: { x: 10 + i, y: 12, z: 0 } },
      payload: { building_type: "conveyor_belt_mk1", direction: "east" },
    }));
    const sendCommands = vi.fn().mockResolvedValue({
      request_id: "req-belt-batch-1",
      accepted: true,
      enqueue_tick: 520,
      results: commands.map((_, index) => ({
        command_index: index,
        status: "accepted",
        code: "OK",
        message: "已受理，下一 tick 执行",
      })),
    });

    const result = await submitPlanetCommandBatch(
      { sendCommands },
      commands,
      {
        planetId: "planet-1-1",
        summaryLabel: "铺设传送带 ×8",
        silentOk: true,
      },
    );

    // 8 格带只发 1 次 HTTP POST，彻底消除 8 次顺序请求抖动
    expect(sendCommands).toHaveBeenCalledTimes(1);
    expect(sendCommands).toHaveBeenCalledWith(commands);
    expect(result.accepted).toBe(true);
    expect(result.requestId).toBe("req-belt-batch-1");
    expect(result.commandIds).toEqual([
      "req-belt-batch-1:0",
      "req-belt-batch-1:1",
      "req-belt-batch-1:2",
      "req-belt-batch-1:3",
      "req-belt-batch-1:4",
      "req-belt-batch-1:5",
      "req-belt-batch-1:6",
      "req-belt-batch-1:7",
    ]);
    expect(result.failedIndices).toEqual([]);
    expect(sfxMock.commandOk).not.toHaveBeenCalled();
    expect(sfxMock.commandFail).not.toHaveBeenCalled();

    // 日志只写 1 条精简摘要，而不是 8 遍「已受理 / 已受理 / ...」
    const journal = usePlanetCommandStore.getState().journal;
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({
      requestId: "req-belt-batch-1",
      commandType: "build",
      status: "pending",
      acceptedMessage: "铺设传送带 ×8 已受理（8 条）",
    });
  });

  it("submitPlanetCommandBatch：silentOk 未设时仅播 1 次 commandOk；超时触发权威 snapshot 补拉", async () => {
    const commands: Command[] = [
      { type: "demolish", target: { layer: "planet", entity_id: "b-1" } },
      { type: "demolish", target: { layer: "planet", entity_id: "b-2" } },
    ];
    const sendCommands = vi.fn().mockResolvedValue({
      request_id: "req-demolish-batch",
      accepted: true,
      enqueue_tick: 600,
      results: [
        { command_index: 0, status: "accepted", code: "OK", message: "ok" },
        { command_index: 1, status: "accepted", code: "OK", message: "ok" },
      ],
    });
    const fetchAuthoritativeSnapshot = vi.fn().mockResolvedValue({
      available_from_tick: 1,
      has_more: false,
      events: [
        {
          event_id: "evt-demolish-done",
          tick: 601,
          event_type: "command_result",
          visibility_scope: "p1",
          payload: {
            request_id: "req-demolish-batch",
            code: "OK",
            message: "已拆除 2 座建筑",
          },
        },
      ],
    });

    await submitPlanetCommandBatch(
      { sendCommands },
      commands,
      {
        planetId: "planet-1-1",
        fetchAuthoritativeSnapshot,
        recoveryTimeoutMs: 400,
      },
    );

    expect(sfxMock.commandOk).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
      await Promise.resolve();
    });

    expect(fetchAuthoritativeSnapshot).toHaveBeenCalledWith({
      planetId: "planet-1-1",
      requestId: "req-demolish-batch",
    });
    expect(usePlanetCommandStore.getState().journal[0]).toMatchObject({
      requestId: "req-demolish-batch",
      status: "succeeded",
      authoritativeSource: "snapshot",
    });
  });

  it("submitPlanetCommandBatch 遇到部分/整批拒绝或网络错误时回传 failedIndices、播一次 commandFail 并去重提示", async () => {
    const commands: Command[] = [
      { type: "build", target: { layer: "planet", position: { x: 1, y: 1, z: 0 } } },
      { type: "build", target: { layer: "planet", position: { x: 2, y: 1, z: 0 } } },
      { type: "build", target: { layer: "planet", position: { x: 3, y: 1, z: 0 } } },
    ];
    const sendCommands = vi.fn().mockResolvedValue({
      request_id: "req-batch-reject",
      accepted: false,
      enqueue_tick: 700,
      results: [
        { command_index: 0, status: "accepted", code: "OK", message: "ok" },
        { command_index: 1, status: "rejected", code: "INVALID_POSITION", message: "位置被占用" },
        { command_index: 2, status: "rejected", code: "INVALID_POSITION", message: "位置被占用" },
      ],
    });

    const rejected = await submitPlanetCommandBatch(
      { sendCommands },
      commands,
      { planetId: "planet-1-1", silentOk: true },
    );

    expect(rejected.accepted).toBe(false);
    expect(rejected.failedIndices).toEqual([1, 2]);
    expect(rejected.commandIds).toEqual([
      "req-batch-reject:0",
      "req-batch-reject:1",
      "req-batch-reject:2",
    ]);
    expect(sfxMock.commandFail).toHaveBeenCalledTimes(1);
    expect(useNotificationsStore.getState().toasts[0]).toMatchObject({
      kind: "danger",
      body: "批量建造 ×3（2/3 条被拒绝）：位置被占用",
    });

    // 空批次静默返回，不发请求、不写日志
    const empty = await submitPlanetCommandBatch({ sendCommands }, [], { planetId: "planet-1-1" });
    expect(empty).toEqual({
      accepted: false,
      requestId: null,
      commandIds: [],
      results: [],
      failedIndices: [],
    });
    expect(sendCommands).toHaveBeenCalledTimes(1);

    // 网络异常回传全量 failedIndices
    const failingClient = { sendCommands: vi.fn().mockRejectedValue(new Error("fetch failed")) };
    const netErr = await submitPlanetCommandBatch(failingClient, commands, { planetId: "planet-1-1" });
    expect(netErr.accepted).toBe(false);
    expect(netErr.requestId).toBeNull();
    expect(netErr.failedIndices).toEqual([0, 1, 2]);
    expect(netErr.errorMessage).toBe("服务器连接异常，请稍后重试。");
    expect(sfxMock.commandFail).toHaveBeenCalledTimes(2);
  });

  it("local-preflight 本地拦截播放柔和 sfx.invalidPlace()，而非刺耳 commandFail()", () => {
    reportLocalPreflightBlock("build", "planet-1-1", "无法建造：位置被占用", {
      buildingType: "wind_turbine",
      position: { x: 5, y: 6, z: 0 },
    });

    expect(sfxMock.invalidPlace).toHaveBeenCalledTimes(1);
    expect(sfxMock.commandFail).not.toHaveBeenCalled();
    expect(usePlanetCommandStore.getState().journal[0]).toMatchObject({
      status: "failed",
      authoritativeCode: "LOCAL_PREFLIGHT",
      authoritativeMessage: "无法建造：位置被占用",
    });
    expect(useNotificationsStore.getState().toasts[0]).toMatchObject({
      kind: "danger",
      body: "无法建造：位置被占用",
    });
  });
});
