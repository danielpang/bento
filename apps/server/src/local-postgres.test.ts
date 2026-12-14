import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { waitForPostgres } from "./local-postgres.js";

/** Docker opens the port while Postgres is still running initdb. */
test("a port that accepts TCP but speaks no Postgres is not ready", async () => {
  // Accepts the connection and stays silent, as Docker's port proxy does
  // while the database starts.
  const accepted: net.Socket[] = [];
  const server = net.createServer((socket) => accepted.push(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;

  try {
    await assert.rejects(
      waitForPostgres(`postgres://postgres:postgres@127.0.0.1:${port}/app`, 1_500),
      /did not become ready/,
      "an open port must not be mistaken for a usable database",
    );
  } finally {
    // close() waits for open connections and the probe's socket never ends by
    // itself, so destroy it first.
    for (const socket of accepted) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a database that answers a query is ready", async () => {
  const url = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
  await waitForPostgres(url, 15_000);
});
