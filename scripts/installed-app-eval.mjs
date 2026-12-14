// Evaluate JavaScript in the running, installed Loom Desktop window.
//
// Start the app with WebView2 remote debugging, then run an expression in its
// page (the real app, its real data):
//
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9333'
//   & "$env:LOCALAPPDATA\Loom IDE\loom-ide.exe"
//   node scripts/installed-app-eval.mjs "document.title"
//   node scripts/installed-app-eval.mjs --file check.js
//   node scripts/installed-app-eval.mjs --screenshot out.png
//   node scripts/installed-app-eval.mjs --click 640 320   (a real mouse click at viewport x, y)
//
// The expression may be async (it is awaited). The result is printed as JSON.
import { readFileSync, writeFileSync } from "node:fs";

const port = process.env.LOOM_CDP_PORT || "9333";
const args = process.argv.slice(2);

async function target() {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = list.find((t) => t.type === "page");
  if (!page) throw new Error("no page target; is Loom Desktop running with remote debugging?");
  return page;
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    let id = 0;
    ws.onopen = () =>
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            pending.set(++id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close: () => ws.close(),
      });
    ws.onerror = (e) => reject(new Error(`websocket: ${e.message || e.type}`));
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message));
      else p.res(msg.result);
    };
  });
}

const cdp = await connect((await target()).webSocketDebuggerUrl);
try {
  if (args[0] === "--click") {
    const [x, y] = [Number(args[1]), Number(args[2])];
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
    }
    console.log(`clicked ${x},${y}`);
  } else if (args[0] === "--screenshot") {
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(args[1], Buffer.from(shot.data, "base64"));
    console.log(args[1]);
  } else {
    const expression = args[0] === "--file" ? readFileSync(args[1], "utf8") : args.join(" ");
    const r = await cdp.send("Runtime.evaluate", {
      expression: `(async () => { return (${expression}); })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      console.error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(r.result.value, null, 1));
    }
  }
} finally {
  cdp.close();
}
