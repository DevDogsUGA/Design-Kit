/** Keeps the servers of the site preview on this computer. */
import { Server } from "node:net";

const HERE = "127.0.0.1";

/**
 * From now on, every server that this process starts on a port listens on this
 * computer only. A plugin of the app can change each option of Vite until Vite
 * starts to listen, and Vite gives nobody the server that it starts for a
 * WebSocket on a port of its own. So this changes the function that both use. It
 * also holds after a restart of Vite. Returns a function that ends it.
 */
export function listenOnlyHere(): () => void {
  const original: unknown = Reflect.get(Server.prototype, "listen");
  if (typeof original !== "function")
    throw new Error("This version of Node has no Server.listen.");
  Reflect.set(
    Server.prototype,
    "listen",
    function (this: Server, ...args: unknown[]): unknown {
      return Reflect.apply(original, this, withOwnHost(args));
    },
  );
  return () => void Reflect.set(Server.prototype, "listen", original);
}

/** The arguments of `listen` can have five forms, and two of them have no port. */
function withOwnHost(args: readonly unknown[]): unknown[] {
  const [first, second, ...rest] = args;
  if (args.length === 0 || typeof first === "function")
    return [{ port: 0, host: HERE }, ...args];
  if (typeof first === "object" && first !== null)
    // The others are a file, or a server that another program has started.
    return "port" in first
      ? [{ ...first, host: hostFor(first) }, ...args.slice(1)]
      : [...args];
  if (typeof first === "string" && !(Number(first) >= 0)) return [...args];
  const isHost = typeof second === "string" || second === undefined;
  return isHost
    ? [first, hostFor({ host: second }), ...rest]
    : [first, HERE, second, ...rest];
}

/** A tool can start a server for itself on the address of IPv6. */
const hostFor = (options: object): string =>
  "host" in options && options.host === "::1" ? "::1" : HERE;
