// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { closeDeliveredSecretTodo } from "../../../../turnless/modules/coordination/tasks.mjs";
import { BoardViewService } from "../board/BoardViewService.ts";
import type { DeliveredSecretStore } from "./secretDelivery.ts";

const sending = new Set<string>();

export const withSecretNotice = <A, E, R>(
  id: string,
  send: Effect.Effect<A, E, R>,
  alreadySending: A,
) =>
  Effect.suspend(() => {
    if (sending.has(id)) return Effect.succeed(alreadySending);
    sending.add(id);
    return send.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          sending.delete(id);
        }),
      ),
    );
  });

/** A persisted notice lets a sweep retry if the Board is temporarily unavailable. */
export const reconcileDeliveredSecretNotices = (store: DeliveredSecretStore) =>
  Effect.gen(function* () {
    const service = yield* Effect.serviceOption(BoardViewService);
    if (Option.isNone(service)) return;
    const board = service.value;
    const notices = yield* Effect.try(() => {
      store.sweep();
      return store.closedNotices();
    });
    for (const entry of notices) {
      const projectId = entry.projectId;
      if (projectId === undefined || sending.has(entry.id)) continue;
      yield* board
        .humanWrite(projectId, (db) =>
          closeDeliveredSecretTodo(db, projectId, `secret-${entry.id}`, entry.reason),
        )
        .pipe(Effect.andThen(Effect.try(() => store.finishNotice(entry))), Effect.ignore);
    }
  }).pipe(Effect.ignore);
