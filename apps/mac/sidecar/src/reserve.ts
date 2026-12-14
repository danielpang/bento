import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/**
 * Binds the requested loopback port, or any free one when it is 0 or taken.
 * The port is held from before migrations until `startServer` adds the app's
 * listener. Until then every request is told the server is starting, because
 * a server with no request listener accepts and never answers.
 */
export async function reservePort(port: number): Promise<Server> {
  const http = createServer();
  const starting = (_req: IncomingMessage, res: ServerResponse) => {
    // The app's listener is attached beside this one and answers itself.
    if (http.listenerCount("request") > 1) return;
    res.writeHead(503, { "content-type": "application/json", "retry-after": "1", connection: "close" });
    res.end(JSON.stringify({ ok: false, starting: true }));
  };
  http.on("request", starting);
  const bind = (p: number) =>
    new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(p, "127.0.0.1", () => {
        http.off("error", reject);
        resolve();
      });
    });
  try {
    await bind(port);
  } catch (error) {
    if (port === 0 || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    await bind(0);
  }
  return http;
}
