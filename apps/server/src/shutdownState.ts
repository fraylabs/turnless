/**
 * Whether this server has begun a graceful shutdown (app quit, install swap).
 * Provider streams that break because of it are a stop, not a provider error.
 */
let shuttingDown = false;

export type ShutdownSignal = "SIGTERM" | "SIGINT" | "SIGHUP";

export const makeShutdownReasonLogger = (writeLine: (line: string) => void, parentPid: number) => {
  let signalSeen = false;
  const write = (reason: string) =>
    writeLine(JSON.stringify({ event: "server.shutdown", reason, parentPid }));
  return {
    signal: (signal: ShutdownSignal) => {
      signalSeen = true;
      write(signal);
    },
    internal: (reason: string) => {
      if (!signalSeen) write(reason);
    },
  };
};

const shutdownReasonLogger = makeShutdownReasonLogger(
  (line) => process.stderr.write(`${line}\n`),
  process.ppid,
);

export const logShutdownSignal = (signal: ShutdownSignal): void =>
  shutdownReasonLogger.signal(signal);

export const logInternalShutdownRequest = (reason = "server-scope-close"): void =>
  shutdownReasonLogger.internal(reason);

export const installShutdownSignalLogging = (): void => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => logShutdownSignal(signal));
  }
  const onSighup = () => {
    logShutdownSignal("SIGHUP");
    // Keep Node's default SIGHUP termination behavior after recording it.
    process.off("SIGHUP", onSighup);
    process.kill(process.pid, "SIGHUP");
  };
  process.once("SIGHUP", onSighup);
};

/** `false` is only for tests. */
export const markShuttingDown = (on = true): void => {
  shuttingDown = on;
};

export const isShuttingDown = (): boolean => shuttingDown;
