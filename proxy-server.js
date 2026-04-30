const http = require("http");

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

function jsonError(res, code, msg) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message: msg, type: "invalid_request_error" } }));
}

function authHeaders(clientReq) {
  const h = {};
  if (clientReq.headers.authorization) h.Authorization = clientReq.headers.authorization;
  if (clientReq.headers["x-api-key"]) h["x-api-key"] = clientReq.headers["x-api-key"];
  if (clientReq.headers["codex-proxy-key"]) h["codex-proxy-key"] = clientReq.headers["codex-proxy-key"];
  return h;
}

function buildResponsesReq(model, promptText, imageUrls, tool) {
  const content = [{ type: "input_text", text: promptText }];
  for (const url of imageUrls) {
    content.push({ type: "input_image", image_url: url });
  }
  const req = {
    model: model || "gpt-5.4",
    instructions: "",
    input: [{ type: "message", role: "user", content }],
    tools: [tool],
    tool_choice: { type: "image_generation" },
    stream: true,
    store: false,
    reasoning: { effort: "medium", summary: "auto" },
  };
  return req;
}

function upstreamRequest(method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const upstream = new URL(UPSTREAM + path);
    const opts = { method, hostname: upstream.hostname, port: upstream.port, path: upstream.pathname, headers };
    const preq = http.request(opts, (pres) => {
      const chunks = [];
      pres.on("data", (c) => chunks.push(c));
      pres.on("end", () => resolve(Buffer.concat(chunks).toString()));
    });
    preq.on("error", reject);
    if (body) preq.write(JSON.stringify(body));
    preq.end();
  });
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
      if (ev.type === "response.output_item.done") {
        if (ev.item?.type === "image_generation_call" && ev.item.result) {
          results.push(ev.item.result);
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

async function handleImageEdits(clientReq, clientRes) {
  let input;
  try {
    const body = await readBody(clientReq);
    input = JSON.parse(body.toString());
  } catch {
    return jsonError(clientRes, 400, "Invalid JSON");
  }

  const prompt = input.prompt?.trim();
  if (!prompt) return jsonError(clientRes, 400, "prompt is required");

  // Collect images from JSON body: image, images[], mask
  const imageUrls = [];
  function addImage(url) {
    if (url && typeof url === "string" && url.trim()) imageUrls.push(url.trim());
  }
  addImage(input.image);
  if (Array.isArray(input.images)) input.images.forEach((u) => addImage(u));
  // Support image_url format: {image: {image_url: "..."}}
  if (input.image?.image_url) addImage(input.image.image_url);

  if (imageUrls.length === 0) return jsonError(clientRes, 400, "image is required");

  const tool = {
    type: "image_generation",
    action: "edit",
    model: IMAGE_TOOL_MODEL,
    output_format: "png",
  };
  if (input.size) tool.size = input.size;

  const responsesReq = buildResponsesReq(input.model, prompt, imageUrls, tool);

  try {
    const raw = await upstreamRequest("POST", "/v1/responses",
      { "Content-Type": "application/json", ...authHeaders(clientReq) },
      responsesReq);
    const results = extractImagesFromSSE(raw);
    if (results.length === 0) {
      return jsonError(clientRes, 502, "No image result from upstream");
    }
    const data = results.map((b64) => ({ b64_json: b64 }));
    clientRes.writeHead(200, { "Content-Type": "application/json" });
    clientRes.end(JSON.stringify({ created: Math.floor(Date.now() / 1000), data }));
  } catch (err) {
    jsonError(clientRes, 502, err.message);
  }
}

async function handleImageGeneration(clientReq, clientRes) {
  let input;
  try {
    const body = await readBody(clientReq);
    input = JSON.parse(body.toString());
  } catch {
    return jsonError(clientRes, 400, "Invalid JSON");
  }

  const prompt = input.prompt?.trim();
  if (!prompt) return jsonError(clientRes, 400, "prompt is required");

  const size = input.size || "1024x1024";
  const n = Math.min(Math.max(input.n || 1, 1), 4);

  const tool = {
    type: "image_generation",
    action: "generate",
    model: IMAGE_TOOL_MODEL,
    size,
    output_format: "png",
  };
  if (input.quality) tool.quality = input.quality;

  const responsesReq = buildResponsesReq(input.model, prompt, [], tool);

  try {
    const raw = await upstreamRequest("POST", "/v1/responses",
      { "Content-Type": "application/json", ...authHeaders(clientReq) },
      responsesReq);
    const results = extractImagesFromSSE(raw);
    if (results.length === 0) {
      return jsonError(clientRes, 502, "No image generated");
    }
    const data = results.slice(0, n).map((b64) => ({ b64_json: b64 }));
    clientRes.writeHead(200, { "Content-Type": "application/json" });
    clientRes.end(JSON.stringify({ created: Math.floor(Date.now() / 1000), data }));
  } catch (err) {
    jsonError(clientRes, 502, err.message);
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "POST" && url.pathname === "/v1/images/generations") {
    return handleImageGeneration(req, res);
  }
  if (req.method === "POST" && url.pathname === "/v1/images/edits") {
    return handleImageEdits(req, res);
  }
  proxyRequest(req, res, url.pathname + url.search);
});

server.listen(PORT, "0.0.0.0", () => {
  process.stdout.write(`proxy ready on :${PORT} => ${UPSTREAM}\n`);
});
