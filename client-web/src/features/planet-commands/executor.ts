import type {
  Command,
  CommandResponse,
  CommandResult,
  EventSnapshotResponse,
} from "@shared/types";

import {
  isGameFinishedResult,
  rejectionPlayerMessage,
  toPlayerFacingMessage,
} from "@/common/player-facing-error";
import { sfx } from "@/engine/audio";
import { isNotificationsFrozen } from "@/features/notifications/notify";
import { useNotificationsStore } from "@/features/notifications/store";
import type { CommandJournalFocus } from "@/features/planet-commands/store";
import { usePlanetCommandStore } from "@/features/planet-commands/store";
import { translateCommandType } from "@/i18n/translate";

export interface SubmitPlanetCommandInput {
  commandType: string;
  planetId: string;
  focus?: CommandJournalFocus;
  execute: () => Promise<CommandResponse>;
  fetchAuthoritativeSnapshot?: (input: {
    planetId: string;
    requestId: string;
  }) => Promise<EventSnapshotResponse>;
  recoveryTimeoutMs?: number;
  /**
   * 静默 HTTP 202 成功确认音：调用侧已在交互瞬间播放乐观触感音效（如 buildPlace /
   * beltDragTick / orderMove）时设为 true，消除 20ms 后再响一次 `sfx.commandOk()` 的双声问题；
   * 服务端拒绝与网络异常仍照常播 `sfx.commandFail()`。
   */
  silentOk?: boolean;
}

export interface BatchCommandClient {
  sendCommands: (commands: Command[]) => Promise<CommandResponse>;
}

export interface SubmitPlanetCommandBatchOptions {
  planetId: string;
  /** 批次主命令类型；省略时取 `commands[0].type`。 */
  commandType?: string;
  /** 自定义日志摘要前缀（如「铺设传送带 ×8」）；省略时按命令类型与数量自动生成。 */
  summaryLabel?: string;
  focus?: CommandJournalFocus;
  fetchAuthoritativeSnapshot?: (input: {
    planetId: string;
    requestId: string;
  }) => Promise<EventSnapshotResponse>;
  recoveryTimeoutMs?: number;
  /** 静默 HTTP 202 成功确认音，避免与交互瞬间播过的乐观触感音效叠音。 */
  silentOk?: boolean;
}

export interface SubmitPlanetCommandBatchResult {
  /** 服务器是否受理了整批请求。 */
  accepted: boolean;
  /** 服务器返回的 request_id；空批次或网络异常时为 null。 */
  requestId: string | null;
  /** 按命令下标对齐的追踪 ID（`${requestId}:${index}`），供乐观层精确对账与回滚。 */
  commandIds: string[];
  /** 原始服务器响应（含每条命令的完整 results）；空批次或网络异常时为 undefined。 */
  response?: CommandResponse;
  /** 每条命令的预检结果。 */
  results: CommandResult[];
  /** 被拒绝或失败的命令下标（全成功时为空数组）。 */
  failedIndices: number[];
  /** 本地/网络异常时的玩家可读错误文案。 */
  errorMessage?: string;
}

function createLocalRequestId(commandType: string) {
  return globalThis.crypto?.randomUUID?.()
    ?? `local-${commandType}-${Date.now()}`;
}

function scheduleAuthoritativeRecovery(
  requestId: string,
  planetId: string,
  fetchAuthoritativeSnapshot: NonNullable<SubmitPlanetCommandInput["fetchAuthoritativeSnapshot"]>,
  recoveryTimeoutMs = 1600,
) {
  window.setTimeout(async () => {
    const latestEntry = usePlanetCommandStore
      .getState()
      .journal.find((entry) => entry.requestId === requestId);
    if (!latestEntry || latestEntry.status !== "pending") {
      return;
    }

    usePlanetCommandStore.getState().markPendingRecovery(requestId);
    try {
      const snapshot = await fetchAuthoritativeSnapshot({
        planetId,
        requestId,
      });
      if (!snapshot) {
        return;
      }
      const pendingEntry = usePlanetCommandStore
        .getState()
        .journal.find((entry) => entry.requestId === requestId);
      if (!pendingEntry || pendingEntry.status !== "pending") {
        return;
      }
      usePlanetCommandStore.getState().hydrateAuthoritativeSnapshot(snapshot);
    } catch {
      // Keep the journal entry pending; the next SSE reconnect or manual refresh can recover it.
    }
  }, recoveryTimeoutMs);
}

/** 本地预检拦截的节流窗口（ms）：消退后此时长内同原因只进历史，不再弹（连点不刷屏）。 */
const LOCAL_BLOCK_THROTTLE_MS = 8000;

/**
 * 命令失败时弹全局 danger toast：工作台抽屉里的文字反馈不够显眼，
 * 玩家需要立刻知道「哪条命令失败、为什么」。
 *
 * throttleMs 只给本地预检拦截用（同原因连点合并计数 + 消退后节流）；
 * 服务端拒绝是每次操作的真实结论，不节流。
 */
function notifyCommandFailure(commandType: string, playerMessage: string, href?: string, throttleMs?: number) {
  if (isNotificationsFrozen()) {
    return;
  }
  useNotificationsStore.getState().push({
    kind: "danger",
    title: href ? "对局已结束" : `${translateCommandType(commandType)}失败`,
    body: playerMessage,
    href,
    mergeKey: href ? "command-fail:GAME_FINISHED" : `command-fail:${commandType}`,
    ...(throttleMs ? { throttleMs } : {}),
  });
}

/**
 * 本地预检拦截（缺料 / 占格 / 资源点 / 无选中单位…）也走同一条全局 danger toast：
 * 这类拦截根本不下发命令，若只写 journal 条目，玩家在工作台抽屉关闭时（默认布局）
 * 拿不到任何持久反馈，触屏/笔更没有 hover 提示，观感就是「点了没反应」（试玩 1014 层 01 P1）。
 * 同 mergeKey 在窗口内合并计数、消退后节流，避免连续点同一原因刷屏。
 */
export function notifyLocalBlock(commandType: string, playerMessage: string) {
  notifyCommandFailure(commandType, playerMessage, undefined, LOCAL_BLOCK_THROTTLE_MS);
}

export async function submitPlanetCommand(input: SubmitPlanetCommandInput) {
  // 下发前先写一条本地占位：请求在途时「最新反馈」立刻变成这条命令，
  // 不再残留上一条命令的结果（试玩 1013 H）。回执到达后按 localRequestId 原位替换。
  const localRequestId = createLocalRequestId(input.commandType);
  usePlanetCommandStore.getState().addJournalEntry({
    requestId: localRequestId,
    commandType: input.commandType,
    planetId: input.planetId,
    status: "pending",
    acceptedMessage: `${translateCommandType(input.commandType)}已提交，等待服务器确认…`,
    focus: input.focus,
    pendingRecovery: false,
  });
  try {
    const response = await input.execute();
    usePlanetCommandStore.getState().reconcileAcceptedResponse({
      commandType: input.commandType,
      planetId: input.planetId,
      response,
      focus: input.focus,
      localRequestId,
    });

    // 与战争页对齐：HTTP 接受/拒绝即刻反馈，不等权威回写。
    if (response.accepted) {
      if (!input.silentOk) {
        sfx.commandOk();
      }
    } else {
      sfx.commandFail();
      const finished = response.results.some((result) => isGameFinishedResult(result));
      notifyCommandFailure(
        input.commandType,
        rejectionPlayerMessage(response.results, `${input.commandType} rejected`),
        finished ? "/settlement" : undefined,
      );
    }

    if (response.accepted && input.fetchAuthoritativeSnapshot) {
      scheduleAuthoritativeRecovery(
        response.request_id,
        input.planetId,
        input.fetchAuthoritativeSnapshot,
        input.recoveryTimeoutMs,
      );
    }

    return response;
  } catch (error) {
    const rawMessage = error instanceof Error
      ? error.message
      : `${input.commandType} failed`;
    const playerMessage = toPlayerFacingMessage(rawMessage);
    // 原位把占位条目改成失败，保持它在队列里的位置（提交失败也是一次「本次操作」的结论）。
    usePlanetCommandStore.getState().addJournalEntry({
      requestId: localRequestId,
      commandType: input.commandType,
      planetId: input.planetId,
      status: "failed",
      acceptedMessage: `${translateCommandType(input.commandType)}提交失败`,
      authoritativeCode: "LOCAL_ERROR",
      authoritativeMessage: playerMessage,
      debugMessage: rawMessage,
      authoritativeSource: "response",
      focus: input.focus,
      pendingRecovery: false,
    });
    sfx.commandFail();
    notifyCommandFailure(input.commandType, playerMessage);
    return undefined;
  }
}

function isResultRejected(result: CommandResult): boolean {
  const status = result.status?.toLowerCase() ?? "";
  const code = result.code?.toUpperCase() ?? "";
  return status === "rejected" || status === "failed" || (Boolean(code) && code !== "OK");
}

function resolveBatchFailedIndices(commandsCount: number, response: CommandResponse): number[] {
  const failed: number[] = [];
  response.results.forEach((result, fallbackIndex) => {
    if (isResultRejected(result)) {
      const idx = typeof result.command_index === "number" ? result.command_index : fallbackIndex;
      failed.push(idx);
    }
  });
  if (!response.accepted && failed.length === 0) {
    return Array.from({ length: commandsCount }, (_, idx) => idx);
  }
  return failed;
}

function buildBatchJournalResponse(
  commandType: string,
  commandsCount: number,
  summaryLabel: string | undefined,
  response: CommandResponse,
  failedIndices: number[],
): CommandResponse {
  if (commandsCount <= 1) {
    return response;
  }
  const label = summaryLabel?.trim() || `批量${translateCommandType(commandType)} ×${commandsCount}`;
  if (response.accepted) {
    return {
      ...response,
      results: [
        {
          command_index: 0,
          status: response.results[0]?.status ?? "accepted",
          code: "OK",
          message: `${label} 已受理（${commandsCount} 条）`,
        },
      ],
    };
  }

  const finishedResult = response.results.find((result) => isGameFinishedResult(result));
  if (finishedResult) {
    return {
      ...response,
      results: [finishedResult],
    };
  }

  const rejectedResults = response.results.filter(isResultRejected);
  const firstRejected = rejectedResults[0] ?? response.results[0];
  const uniqueReasons = Array.from(
    new Set(
      rejectedResults
        .map((result) => result.message?.trim())
        .filter((msg): msg is string => Boolean(msg)),
    ),
  );
  const reasonText = uniqueReasons.length > 0
    ? uniqueReasons.slice(0, 2).join("；")
    : `${commandType} rejected`;
  const rejectedCount = failedIndices.length || commandsCount;

  return {
    ...response,
    results: [
      {
        command_index: firstRejected?.command_index ?? 0,
        status: "rejected",
        code: firstRejected?.code || "VALIDATION_FAILED",
        message: `${label}（${rejectedCount}/${commandsCount} 条被拒绝）：${reasonText}`,
      },
    ],
  };
}

/**
 * 原生批量命令提交：通过单次 `POST /commands`（`client.sendCommands(commands)`）下发整批命令，
 * 消除连铺传送带 / 链式建造 / 框选拆除时的 N 次顺序 HTTP 请求抖动与 N 条冗余日志/音效。
 */
export async function submitPlanetCommandBatch(
  client: BatchCommandClient,
  commands: readonly Command[],
  opts: SubmitPlanetCommandBatchOptions,
): Promise<SubmitPlanetCommandBatchResult> {
  if (commands.length === 0) {
    return {
      accepted: false,
      requestId: null,
      commandIds: [],
      results: [],
      failedIndices: [],
    };
  }

  const commandType = opts.commandType ?? commands[0].type;
  const label = opts.summaryLabel?.trim()
    || (commands.length > 1
      ? `批量${translateCommandType(commandType)} ×${commands.length}`
      : translateCommandType(commandType));
  const localRequestId = createLocalRequestId(`${commandType}-batch`);

  usePlanetCommandStore.getState().addJournalEntry({
    requestId: localRequestId,
    commandType,
    planetId: opts.planetId,
    status: "pending",
    acceptedMessage: `${label}已提交，等待服务器确认…`,
    focus: opts.focus,
    pendingRecovery: false,
  });

  try {
    const response = await client.sendCommands([...commands]);
    const failedIndices = resolveBatchFailedIndices(commands.length, response);
    const journalResponse = buildBatchJournalResponse(
      commandType,
      commands.length,
      opts.summaryLabel,
      response,
      failedIndices,
    );

    usePlanetCommandStore.getState().reconcileAcceptedResponse({
      commandType,
      planetId: opts.planetId,
      response: journalResponse,
      focus: opts.focus,
      localRequestId,
    });

    if (response.accepted) {
      if (!opts.silentOk) {
        sfx.commandOk();
      }
    } else {
      sfx.commandFail();
      const finished = response.results.some((result) => isGameFinishedResult(result));
      const toastMessage = commands.length > 1 && !finished
        ? (journalResponse.results[0]?.message ?? rejectionPlayerMessage(response.results, `${commandType} rejected`))
        : rejectionPlayerMessage(response.results, `${commandType} rejected`);
      notifyCommandFailure(
        commandType,
        toastMessage,
        finished ? "/settlement" : undefined,
      );
    }

    if (response.accepted && opts.fetchAuthoritativeSnapshot) {
      scheduleAuthoritativeRecovery(
        response.request_id,
        opts.planetId,
        opts.fetchAuthoritativeSnapshot,
        opts.recoveryTimeoutMs,
      );
    }

    const commandIds = commands.map((_, index) => `${response.request_id}:${index}`);
    return {
      accepted: response.accepted,
      requestId: response.request_id,
      commandIds,
      response,
      results: response.results,
      failedIndices,
    };
  } catch (error) {
    const rawMessage = error instanceof Error
      ? error.message
      : `${commandType} batch failed`;
    const playerMessage = toPlayerFacingMessage(rawMessage);
    usePlanetCommandStore.getState().addJournalEntry({
      requestId: localRequestId,
      commandType,
      planetId: opts.planetId,
      status: "failed",
      acceptedMessage: `${label}提交失败`,
      authoritativeCode: "LOCAL_ERROR",
      authoritativeMessage: playerMessage,
      debugMessage: rawMessage,
      authoritativeSource: "response",
      focus: opts.focus,
      pendingRecovery: false,
    });
    sfx.commandFail();
    notifyCommandFailure(commandType, playerMessage);
    return {
      accepted: false,
      requestId: null,
      commandIds: [],
      results: [],
      failedIndices: commands.map((_, index) => index),
      errorMessage: playerMessage,
    };
  }
}
