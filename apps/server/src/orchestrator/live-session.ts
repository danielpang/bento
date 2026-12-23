import { shouldHoldLiveSession, type TurnState } from "@bento/core";
import type { LiveAsk, LiveWire } from "@bento/agents";
import type { LineChannel } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import {
  claimQueuedMessages,
  markMessagesSent,
  requeueMessages,
} from "./messages.js";
import { claimAnswers, recordQuestion, requeueAnswers, withdrawQuestions, type ClaimedAnswer } from "./questions.js";

/**
 * Where a live session's messages come from and whether it waits for more,
 * which differs for a card, a planner and a worker. attachLiveConversation
 * owns the stdin mechanics.
 */
export interface LiveConversation {
  /**
   * Takes the messages that parked during a turn, oldest first. The caller
   * marks them sent or requeues them.
   */
  claim(): Promise<{ id: string; text: string }[]>;
  /**
   * False once what comes next needs the agent started again. It ends with
   * its turn then, and messages stay parked for the next run.
   */
  goesOn?(): Promise<boolean>;
  markSent(ids: string[]): Promise<void>;
  requeue(ids: string[]): Promise<void>;
  /**
   * Seconds to hold the process after a finished turn. 0 closes stdin and
   * ends the run.
   */
  holdFor(ok: boolean): Promise<number>;
  /** The transcript line announcing the hold, said once per run. */
  waitingNotice(idleSec: number): string;
  /** Called each time the hold is armed, after `waiting()` turns true. */
  onWaiting?(): Promise<void>;
  /** Seconds to hold after a person interrupted a turn. Absent or 0 ends the run. */
  holdAfterInterrupt?(): number;
  /** The transcript line saying the session is waiting after an interrupt. */
  interruptedNotice?(idleSec: number): string;
  /** Where questions go when a person can answer. Absent: declined at once. */
  questions?: {
    /** Stores a question. Returns the row's id, or null when it was already stored. */
    record(ask: LiveAsk): Promise<string | null>;
    /** Answers a person gave that the agent does not have yet, taken for writing. */
    claimAnswers(): Promise<ClaimedAnswer[]>;
    requeueAnswers(ids: string[]): Promise<void>;
    withdraw(requestIds: string[]): Promise<void>;
  };
}

/** What a question is told when nobody can answer it. */
export const NOBODY_TO_ASK =
  "Nobody can answer questions in this run. Make the most reasonable choice yourself, say which one you made and why, and carry on.";

export interface LiveConversationHandle {
  deliver: (text: string) => Promise<boolean>;
  /** `interrupted` when a person stopped the turn. */
  onTurnFinished: (ok: boolean, interrupted?: boolean) => Promise<void>;
  /** Stops the current turn, not the session. False when it cannot. */
  interrupt: () => boolean;
  /**
   * The same, with the reason nothing was sent: "waiting" (no turn),
   * "unnamed" (a turn from before this process attached), "closed".
   */
  tryInterrupt: () => "sent" | "waiting" | "unnamed" | "closed";
  /** Questions the agent just asked, as the protocol read them off its output. */
  ask: (asks: LiveAsk[]) => Promise<void>;
  withdraw: (requestIds: string[]) => Promise<void>;
  /**
   * Settles once every question so far is stored, so a withdrawal does not
   * race an insert.
   */
  recorded: () => Promise<void>;
  dispose: () => void;
  /** True between turns while the process is held open for a message. */
  waiting: () => boolean;
  /**
   * Writes what is parked now, without waiting for the turn's end (a nudge
   * from another server). True when something was written.
   */
  pump: () => Promise<boolean>;
  /** Lets go without ending: timer cleared, stdin left open for the new owner. */
  detach: () => void;
}

/**
 * Owns one run's live stdin conversation: delivery, parked messages, and the
 * hold or close after a turn. Shared by first execution and reattach.
 */
export function attachLiveConversation(input: {
  runId: string;
  wire: LiveWire;
  liveChannel: LineChannel;
  conversation: LiveConversation;
  /**
   * Epoch ms no hold may pass (the run limit less a margin); a longer hold
   * closes stdin instead.
   */
  holdUntil?: number;
  /** Asked before closing stdin. False: another process owns the run now. */
  mayEnd?: () => Promise<boolean>;
  sayAsUser: (text: string) => Promise<void>;
  saySystem: (text: string) => Promise<void>;
  /** The transcript line for a question, carrying its id for the console. */
  sayAsked?: (questionId: string, ask: LiveAsk) => Promise<void>;
  /**
   * Each switch between working and waiting, starting with "working". Goes on
   * the bus so the console's Stop knows whether a turn is running.
   */
  onTurnState?: (state: TurnState) => void;
}): LiveConversationHandle {
  const { wire, liveChannel, conversation } = input;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let announcedWait = false;
  let waiting = false;
  let detached = false;
  let announced: TurnState | null = null;
  const announce = (state: TurnState) => {
    if (detached || announced === state) return;
    announced = state;
    input.onTurnState?.(state);
  };

  const clearIdle = () => {
    waiting = false;
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  };

  /** Nothing is waiting to reach the process, including messages held for a handshake. */
  const quiet = () => liveChannel.pending === 0 && wire.held === 0;

  /** Writes a message. False when it did not go in; a held message counts as in. */
  const write = (text: string): boolean => {
    const lines = wire.send(text);
    if (lines === null) return false;
    for (const line of lines) if (!liveChannel.write(line)) return false;
    return !liveChannel.ended;
  };

  const closeWhenQuiet = () => {
    clearIdle();
    if (quiet()) liveChannel.end();
  };

  /** Ends stdin once nothing is waiting, if this process still owns the run. */
  const endStdinIfOurs = async (): Promise<void> => {
    if (!quiet()) return;
    if (input.mayEnd && !(await input.mayEnd())) return;
    liveChannel.end();
  };

  const goesOn = async () => (await conversation.goesOn?.()) ?? true;

  const deliver = async (text: string): Promise<boolean> => {
    if (detached || !(await goesOn()) || detached) return false;
    clearIdle();
    const accepted = write(text);
    if (accepted) {
      announce("working");
      await input.sayAsUser(text);
    }
    return accepted;
  };

  /**
   * Feeds parked messages as one: written, marked sent, then shown. A refused
   * write requeues them.
   */
  const pumpParked = async (): Promise<boolean> => {
    if (detached || !(await goesOn())) return false;
    const claimed = await conversation.claim();
    if (claimed.length === 0) return false;
    clearIdle();
    const joined = claimed.map((m) => m.text).join("\n");
    const accepted = write(joined);
    if (accepted) {
      announce("working");
      await conversation.markSent(claimed.map((m) => m.id));
      await input.sayAsUser(joined);
      return true;
    }
    await conversation.requeue(claimed.map((m) => m.id));
    return false;
  };

  /** Writes a person's answers into the agent mid turn. True when one went in. */
  const pumpAnswers = async (): Promise<boolean> => {
    if (detached || !conversation.questions || !wire.answer) return false;
    const claimed = await conversation.questions.claimAnswers();
    if (claimed.length === 0) return false;
    const failed: string[] = [];
    for (const answer of claimed) {
      const lines = wire.answer(answer.ask, answer.answers);
      if (!lines.every((line) => liveChannel.write(line))) {
        failed.push(answer.id);
        continue;
      }
      await input.sayAsUser(
        Object.entries(answer.answers)
          .map(([question, chosen]) => `${question} ${chosen}`)
          .join("\n"),
      );
    }
    if (failed.length > 0) await conversation.questions.requeueAnswers(failed);
    return failed.length < claimed.length;
  };

  /** Answers first: the agent is blocked on those. */
  const pump = async (): Promise<boolean> => {
    const answered = await pumpAnswers();
    const sent = await pumpParked();
    return answered || sent;
  };

  const hold = async (idleSec: number, notice: string | null): Promise<void> => {
    if (notice) await input.saySystem(notice);
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      waiting = false;
      endStdinIfOurs().catch((err: unknown) => {
        console.warn(`could not end the held session of run ${input.runId}:`, err);
      });
    }, idleSec * 1000);
    idleTimer.unref?.();
    waiting = true;
    announce("waiting");
    await conversation.onWaiting?.();
  };
  const fits = (idleSec: number) => input.holdUntil === undefined || Date.now() + idleSec * 1000 <= input.holdUntil;

  /**
   * Open questions and inserts in flight. A turn's end withdraws them: pi
   * says nothing when an abort resolves a dialog.
   */
  const asked = new Set<string>();
  let recording: Promise<void> = Promise.resolve();
  const withdrawAsked = async (): Promise<void> => {
    if (asked.size === 0) return;
    const ids = [...asked];
    asked.clear();
    await recording;
    await conversation.questions?.withdraw(ids);
  };

  const onTurnFinished = async (ok: boolean, interrupted = false): Promise<void> => {
    if (detached) return;
    await withdrawAsked();
    if (await pumpParked()) return;
    // Another turn is due (Claude Code takes what was sent mid turn as its
    // own turn), so the agent is not "waiting" yet.
    if (wire.working) return;

    const stays = await goesOn();
    // A person stopped the turn to say something else: wait for it.
    if (stays && interrupted && quiet()) {
      const idleSec = conversation.holdAfterInterrupt?.() ?? 0;
      if (idleSec > 0 && fits(idleSec)) {
        await hold(idleSec, conversation.interruptedNotice?.(idleSec) ?? null);
        return;
      }
    }

    if (stays && quiet()) {
      const idleSec = await conversation.holdFor(ok);
      if (idleSec > 0 && fits(idleSec)) {
        let notice: string | null = null;
        if (!announcedWait) {
          announcedWait = true;
          notice = conversation.waitingNotice(idleSec);
        }
        await hold(idleSec, notice);
        return;
      }
    }

    clearIdle();
    await endStdinIfOurs();
  };

  const tryInterrupt = (): "sent" | "waiting" | "unnamed" | "closed" => {
    if (detached || !wire.interrupt || liveChannel.ended) return "closed";
    // Held between turns, so there is no turn to stop. Interrupting would
    // also clear the hold timer with no turn end to come.
    if (waiting) return "waiting";
    const lines = wire.interrupt();
    if (lines === null) return "unnamed";
    clearIdle();
    return lines.every((line) => liveChannel.write(line)) ? "sent" : "closed";
  };
  const interrupt = (): boolean => tryInterrupt() === "sent";

  /** Questions are stored when someone can answer, and declined at once otherwise. */
  const ask = async (asks: LiveAsk[]): Promise<void> => {
    if (detached) return;
    if (conversation.questions && wire.answer) for (const one of asks) asked.add(one.id);
    const done = (async () => {
      for (const one of asks) {
        if (conversation.questions && wire.answer) {
          const id = await conversation.questions.record(one);
          if (id) await input.sayAsked?.(id, one);
          continue;
        }
        for (const line of wire.decline?.(one, NOBODY_TO_ASK) ?? []) liveChannel.write(line);
      }
    })();
    recording = Promise.all([recording, done.catch(() => {})]).then(() => {});
    await done;
  };

  const withdraw = async (requestIds: string[]): Promise<void> => {
    if (detached || requestIds.length === 0) return;
    for (const id of requestIds) asked.delete(id);
    // After any insert in flight, or a row would be written after its
    // withdrawal.
    await recording;
    await conversation.questions?.withdraw(requestIds);
  };

  announce("working");

  return {
    deliver,
    onTurnFinished,
    interrupt,
    tryInterrupt,
    ask,
    withdraw,
    recorded: () => recording,
    dispose() {
      if (detached) return;
      closeWhenQuiet();
    },
    waiting: () => waiting,
    pump,
    detach() {
      detached = true;
      // The timer only, never the channel: ending stdin would end the agent
      // under its new owner.
      clearIdle();
    },
  };
}

/** A card's conversation: messages park on the feature, and the gate decides the hold. */
export function cardConversation(
  ctx: Pick<AppContext, "db">,
  input: {
    featureId: string;
    runId: string;
    role: string;
    gateType: string;
    idleSec: number;
    /** A session card: held whatever its stage's gate says. */
    session?: boolean;
  },
): LiveConversation {
  return {
    claim: () => claimQueuedMessages(ctx.db, input.featureId, { runId: input.runId }),
    markSent: (ids) => markMessagesSent(ctx.db, ids, input.runId),
    requeue: (ids) => requeueMessages(ctx.db, ids),
    holdFor: async (ok) =>
      shouldHoldLiveSession({
        ok,
        role: input.role,
        gateType: input.gateType,
        idleSec: input.idleSec,
        session: input.session === true,
      })
        ? input.idleSec
        : 0,
    // Nothing is said when the agent waits or after a stopped turn: to the
    // person a card is one conversation, and the composer and Stop already
    // show the wait.
    waitingNotice: () => "",
    // Every stage, manual or not.
    holdAfterInterrupt: () => input.idleSec,
    questions: {
      record: (ask) => recordQuestion(ctx.db, input.runId, ask),
      claimAnswers: () => claimAnswers(ctx.db, input.runId),
      requeueAnswers: (ids) => requeueAnswers(ctx.db, ids),
      withdraw: (requestIds) => withdrawQuestions(ctx.db, input.runId, requestIds),
    },
  };
}

/**
 * No conversation: stdin closes when the first turn ends. For live adapter
 * runs nobody talks to (a swarm's judge, resolver, subplanner).
 */
export function headlessConversation(): LiveConversation {
  return {
    claim: async () => [],
    markSent: async () => {},
    requeue: async () => {},
    holdFor: async () => 0,
    waitingNotice: () => "",
  };
}
