const http = require("http");
const https = require("https");

const UPSTREAM = process.env.UPSTREAM || "http://127.0.0.1:8081";
const PORT = parseInt(process.env.PORT || "8080", 10);
const IMAGE_TOOL_MODEL = "gpt-image-2";

function copyHeaders(src, res) {
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined || v === null) continue;
    if (["host", "connection", "keep-alive", "transfer-encoding"].includes(k.toLowerCase())) continue;
    res.setHeader(k, v);
  }
}

function proxyRequest(clientReq, clientRes, targetPath) {
  const upstream = new URL(UPSTREAM + targetPath);
  const opts = {
    method: clientReq.method,
    hostname: upstream.hostname,
    port: upstream.port,
    path: upstream.pathname + upstream.search,
    headers: { ...clientReq.headers, host: upstream.hostname },
  };

  const preq = http.request(opts, (pres) => {
    copyHeaders(pres.headers, clientRes);
    clientRes.writeHead(pres.statusCode, pres.headers);
    pres.pipe(clientRes);
  });
  preq.on("error", (err) => {
    clientRes.writeHead(502);
    clientRes.end(JSON.stringify({ error: { message: err.message, type: "proxy_error" } }));
  });
  clientReq.pipe(preq);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function handleImageGeneration(clientReq, clientRes) {
  let input;
  try {
    const body = await readBody(clientReq);
    input = JSON.parse(body.toString());
  } catch {
    clientRes.writeHead(400, { "Content-Type": "application/json" });
    return clientRes.end(JSON.stringify({ error: { message: "Invalid JSON", type: "invalid_request_error" } }));
  }

  const prompt = input.prompt?.trim();
  if (!prompt) {
    clientRes.writeHead(400, { "Content-Type": "application/json" });
    return clientRes.end(JSON.stringify({ error: { message: "prompt is required", type: "invalid_request_error" } }));
  }

  const size = input.size || "1024x1024";
  const n = Math.min(Math.max(input.n || 1, 1), 4);

  const imageTool = {
    type: "image_generation",
    action: "generate",
    model: IMAGE_TOOL_MODEL,
    size,
    output_format: "png",
  };
  if (input.quality) imageTool.quality = input.quality;

  const responsesReq = {
    model: input.model || "gpt-5.4",
    instructions: "",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: prompt }] }],
    tools: [imageTool],
    tool_choice: { type: "image_generation" },
    stream: true,
    store: false,
    reasoning: { effort: "medium", summary: "auto" },
  };

  const upstream = new URL(UPSTREAM + "/v1/responses");
  const headers = {
    "Content-Type": "application/json",
    Authorization: clientReq.headers.authorization || "",
  };
  if (clientReq.headers["x-api-key"]) headers["x-api-key"] = clientReq.headers["x-api-key"];
  if (clientReq.headers["codex-proxy-key"]) headers["codex-proxy-key"] = clientReq.headers["codex-proxy-key"];

  const opts = {
    method: "POST",
    hostname: upstream.hostname,
    port: upstream.port,
    path: upstream.pathname,
    headers,
  };

  const preq = http.request(opts, (pres) => {
    const chunks = [];
    pres.on("data", (c) => chunks.push(c));
    pres.on("end", () => {
      const raw = Buffer.concat(chunks).toString();
      const results = extractImagesFromSSE(raw);
      if (results.length === 0) {
        clientRes.writeHead(502, { "Content-Type": "application/json" });
        return clientRes.end(JSON.stringify({ error: { message: "No image generated", type: "server_error" } }));
      }
      const data = results.slice(0, n).map((b64) => ({ b64_json: b64 }));
      clientRes.writeHead(200, { "Content-Type": "application/json" });
      clientRes.end(JSON.stringify({ created: Math.floor(Date.now() / 1000), data }));
    });
  });
  preq.on("error", (err) => {
    clientRes.writeHead(502, { "Content-Type": "application/json" });
    clientRes.end(JSON.stringify({ error: { message: err.message, type: "proxy_error" } }));
  });
  preq.write(JSON.stringify(responsesReq));
  preq.end();
}

function extractImagesFromSSE(raw) {
  const results = [];
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const ev = JSON.parse(payload);
      // response.completed (non-streaming) or response.output_item.done (streaming)
      if (ev.type === "response.output_item.done") {
        const item = ev.item;
        if (item?.type === "image_generation_call" && item.result) {
          results.push(item.result);
        }
      } else if (ev.type === "response.completed") {
        const output = ev.response?.output;
        if (Array.isArray(output)) {
          for (const item of output) {
            if (item.type === "image_generation_call" && item.result) {
              results.push(item.result);
            }
          }
        }
      }
    } catch { /* skip malformed SSE */ }
  }
  return results;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "POST" && url.pathname === "/v1/images/generations") {
    return handleImageGeneration(req, res);
  }
  proxyRequest(req, res, url.pathname + url.search);
});

server.listen(PORT, "0.0.0.0", () => {
  process.stdout.write(`proxy ready on :${PORT} => ${UPSTREAM}\n`);
});
