import readline from "node:readline";
import { handleMcpRequest } from "../src/mcp";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let queue = Promise.resolve();

async function processLine(line) {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return;
  }

  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: trimmed,
  });

  const response = await handleMcpRequest(request);
  if (response.status === 202 || response.status === 204) {
    return;
  }

  const body = (await response.text()).trim();
  if (body.length > 0) {
    process.stdout.write(body + "\n");
  }
}

rl.on("line", (line) => {
  queue = queue
    .then(() => processLine(line))
    .catch(() => {
      const err = JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "Internal error" },
      });
      process.stdout.write(err + "\n");
    });
});

rl.on("close", () => {
  queue.finally(() => {
    process.exit(0);
  });
});
