import { isBoardSeat } from "../board/CompanyBoardAccess.ts";
import { actingSeat } from "../mcp/agentRunSeats.ts";
import { seatCodeMode } from "./seatCodeMode.ts";

/**
 * Code Mode follows the seat a thread acts as: the seat itself, and the agent
 * runs it starts. Claude Code only takes it up in a conversation that starts
 * new, so a seat's running conversation keeps its ordinary tools.
 */
export function claudeSeatCodeModePolicy(root: string | undefined) {
  return {
    seatCodeMode: (threadId: string) => {
      const seat = actingSeat(threadId);
      return seat !== undefined && seatCodeMode(root, seat) && isBoardSeat(root, seat);
    },
  };
}
