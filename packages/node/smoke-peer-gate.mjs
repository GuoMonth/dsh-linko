import { once } from "node:events";
import { connect, createServer } from "node:net";

export async function peerGate(initialTarget) {
  const sockets = new Set();
  let targetPort = initialTarget;
  let enabled = true;
  const server = createServer((client) => {
    if (!enabled || targetPort === undefined) { client.destroy(); return; }
    const peer = connect(targetPort, "127.0.0.1");
    const close = () => { client.destroy(); peer.destroy(); };
    for (const socket of [client, peer]) {
      sockets.add(socket);
      socket.on("error", close);
      socket.once("close", () => { sockets.delete(socket); close(); });
    }
    client.pipe(peer).pipe(client);
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  return {
    port: server.address().port,
    setTarget(port) { targetPort = port; },
    block() {
      enabled = false;
      for (const socket of sockets) socket.destroy();
    },
    allow() { enabled = true; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
