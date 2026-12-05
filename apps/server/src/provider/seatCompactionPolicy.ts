import { isBoardSeat } from "../board/CompanyBoardAccess.ts";
import { seatCompactionLimit } from "./seatCompaction.ts";

/** The pilot resolves membership from the host Board, not the provider environment. */
export function claudeSeatCompactionPolicy(root: string | undefined) {
  return {
    seatCompactionLimit: (threadId: string) => {
      const limit = seatCompactionLimit(root, threadId, "claude");
      return limit !== undefined && isBoardSeat(root, threadId) ? limit : undefined;
    },
  };
}
