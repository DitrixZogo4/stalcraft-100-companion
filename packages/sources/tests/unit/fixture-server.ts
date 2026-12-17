import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FixtureServer {
  readonly url: string;
  readonly requests: { url: string; headers: http.IncomingHttpHeaders }[];
  close(): Promise<void>;
}

/** Starts a local HTTP fixture server on loopback for adapter tests. */
export async function startFixtureServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, index: number) => void,
): Promise<FixtureServer> {
  const requests: { url: string; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((req, res) => {
    const index = requests.length;
    requests.push({ url: req.url ?? "/", headers: { ...req.headers } });
    handler(req, res, index);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
