import { startServer } from "./server.js";

startServer()
  .then((server) => {
    /**
     * Graceful stop on SIGTERM. Runs in flight are not touched: their
     * sandboxes keep the agents alive and the next boot reattaches (see
     * recoverInterruptedRuns). The deadline covers a stop that cannot finish.
     */
    let stopping = false;
    const shutdown = (signal: NodeJS.Signals) => {
      if (stopping) return;
      stopping = true;
      console.log(`received ${signal}, shutting down`);
      const deadline = setTimeout(() => process.exit(1), 10_000);
      deadline.unref();
      void server.stop().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
