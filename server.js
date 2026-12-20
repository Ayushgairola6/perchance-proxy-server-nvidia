
import "dotenv/config";
import express from "express";
import { randomUUID } from "node:crypto";

const app = express();

const PORT = process.env.PORT || 3000;
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY;
const PROXY_API_KEY = process.env.PROXY_API_KEY;

const NVIDIA_BASE_URL = (
  process.env.NVIDIA_BASE_URL ||
  "https://integrate.api.nvidia.com/v1"
).replace(/\/+$/, "");

const REQUEST_TIMEOUT = Number(
  process.env.REQUEST_TIMEOUT || 600000
);

const LOG_ERROR_BODY_LIMIT = 10000;

if (!NVIDIA_API_KEY) {
  throw new Error("Missing NVIDIA_API_KEY");
}

if (!PROXY_API_KEY) {
  throw new Error("Missing PROXY_API_KEY");
}

// --------------------------------------------------
// Logging utilities
// --------------------------------------------------

function log(level, requestId, message, data = {}) {
  const timestamp = new Date().toISOString();

  console.log(
    JSON.stringify({
      timestamp,
      level,
      requestId,
      message,
      ...data
    })
  );
}

function elapsed(start) {
  return `${Date.now() - start}ms`;
}

function getMessageSummary(messages) {
  if (!Array.isArray(messages)) return null;

  return messages.map((message) => ({
    role: message?.role || "unknown",
    contentType: typeof message?.content,
    contentLength:
      typeof message?.content === "string"
        ? message.content.length
        : null,
    hasToolCalls: Array.isArray(message?.tool_calls),
    hasImages:
      typeof message?.content === "string"
        ? message.content.includes("image")
        : Array.isArray(message?.content)
          ? message.content.some(
              (item) => item?.type === "image_url"
            )
          : false
  }));
}

// --------------------------------------------------
// Middleware
// --------------------------------------------------

app.disable("x-powered-by");

app.use((req, res, next) => {
  const requestId = randomUUID();

  req.requestId = requestId;
  req.startTime = Date.now();

  res.setHeader("X-Request-ID", requestId);

  log("INFO", requestId, "Incoming request", {
    method: req.method,
    path: req.path,
    userAgent: req.headers["user-agent"] || null,
    origin: req.headers.origin || null
  });

  res.on("finish", () => {
    log("INFO", requestId, "HTTP response finished", {
      status: res.statusCode,
      duration: elapsed(req.startTime)
    });
  });

  res.on("close", () => {
    if (!res.writableEnded) {
      log("WARN", requestId, "Client connection closed early", {
        duration: elapsed(req.startTime)
      });
    }
  });

  next();
});

// CORS
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept"
  );

  res.setHeader("Access-Control-Expose-Headers", "X-Request-ID");

  res.setHeader("Access-Control-Max-Age", "86400");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  next();
});

// JSON parsing
app.use(express.json({ limit: "10mb" }));

// --------------------------------------------------
// Authentication
// --------------------------------------------------

function authenticate(req, res, next) {
  const authorization = req.headers.authorization || "";

  const suppliedKey = authorization.replace(/^Bearer\s+/i, "");

  if (suppliedKey !== PROXY_API_KEY) {
    log("WARN", req.requestId, "Authentication failed");

    return res.status(401).json({
      error: {
        message: "Invalid proxy API key",
        type: "authentication_error",
        code: "invalid_api_key"
      }
    });
  }

  next();
}

// --------------------------------------------------
// Health check
// --------------------------------------------------

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "NVIDIA NIM Proxy",
    timestamp: new Date().toISOString()
  });
});

// Protect API routes
app.use("/v1", authenticate);

// --------------------------------------------------
// NVIDIA model listing
// --------------------------------------------------

app.get("/v1/models", async (req, res) => {
  const requestId = req.requestId;
  const start = Date.now();

  const url = `${NVIDIA_BASE_URL}/models`;

  log("INFO", requestId, "Fetching NVIDIA models", { url });

  try {
    const upstream = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${NVIDIA_API_KEY}`,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(30000)
    });

    const responseText = await upstream.text();

    log("INFO", requestId, "NVIDIA models response", {
      status: upstream.status,
      contentType: upstream.headers.get("content-type"),
      duration: elapsed(start),
      responseLength: responseText.length
    });

    if (!upstream.ok) {
      log("ERROR", requestId, "NVIDIA models error body", {
        body: responseText.slice(0, LOG_ERROR_BODY_LIMIT)
      });
    }

    res.status(upstream.status);

    res.setHeader(
      "Content-Type",
      upstream.headers.get("content-type") || "application/json"
    );

    res.send(responseText);

  } catch (error) {
    log("ERROR", requestId, "NVIDIA models request failed", {
      name: error.name,
      message: error.message,
      duration: elapsed(start)
    });

    res.status(502).json({
      error: {
        message: "Could not retrieve models from NVIDIA",
        type: "upstream_error",
        code: "nvidia_connection_error"
      }
    });
  }
});

// --------------------------------------------------
// Chat completions
// --------------------------------------------------

app.post("/v1/chat/completions", async (req, res) => {
  const requestId = req.requestId;
  const start = Date.now();
  const body = req.body;

  log("INFO", requestId, "Chat completion received", {
    model: body?.model,
    stream: body?.stream === true,
    messageCount: Array.isArray(body?.messages)
      ? body.messages.length
      : null,
    messages: getMessageSummary(body?.messages),
    maxTokens: body?.max_tokens ?? null,
    maxCompletionTokens: body?.max_completion_tokens ?? null,
    temperature: body?.temperature ?? null,
    topP: body?.top_p ?? null,
    hasTools: Array.isArray(body?.tools),
    toolCount: Array.isArray(body?.tools)
      ? body.tools.length
      : 0,
    responseFormat: body?.response_format?.type ?? null,
    bodyKeys: body && typeof body === "object"
      ? Object.keys(body)
      : []
  });

  // Validate request
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({
      error: {
        message: "Invalid JSON request body",
        type: "invalid_request_error"
      }
    });
  }

  if (typeof body.model !== "string" || !body.model.trim()) {
    return res.status(400).json({
      error: {
        message: "A valid model ID is required",
        type: "invalid_request_error",
        param: "model"
      }
    });
  }

  if (!Array.isArray(body.messages)) {
    return res.status(400).json({
      error: {
        message: "messages must be an array",
        type: "invalid_request_error",
        param: "messages"
      }
    });
  }

  const url = `${NVIDIA_BASE_URL}/chat/completions`;

  const controller = new AbortController();

  let timedOut = false;
  let clientDisconnected = false;

  const timeout = setTimeout(() => {
    timedOut = true;

    log("ERROR", requestId, "Upstream request timed out", {
      timeout: REQUEST_TIMEOUT
    });

    controller.abort();
  }, REQUEST_TIMEOUT);

  // Detect client disconnect.
  const onClientClose = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;

      log("WARN", requestId, "Client disconnected; aborting NVIDIA request");

      controller.abort();
    }
  };

  res.on("close", onClientClose);

  try {
    log("INFO", requestId, "Sending request to NVIDIA", {
      url,
      model: body.model,
      stream: body.stream === true
    });

    const upstream = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${NVIDIA_API_KEY}`,
        "Content-Type": "application/json",
        Accept: body.stream === true
          ? "text/event-stream"
          : "application/json"
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    const headers = {
      status: upstream.status,
      statusText: upstream.statusText,
      contentType: upstream.headers.get("content-type"),
      requestId:
        upstream.headers.get("x-request-id") ||
        upstream.headers.get("request-id"),
      duration: elapsed(start)
    };

    log(
      upstream.ok ? "INFO" : "ERROR",
      requestId,
      "NVIDIA response received",
      headers
    );

    // Forward relevant response headers.
    res.status(upstream.status);

    res.setHeader(
      "Content-Type",
      upstream.headers.get("content-type") ||
        "application/json"
    );

    res.setHeader(
      "X-Upstream-Status",
      String(upstream.status)
    );

    if (headers.requestId) {
      res.setHeader(
        "X-Upstream-Request-ID",
        headers.requestId
      );
    }

    // Error responses: read and log the actual NVIDIA error.
    if (!upstream.ok) {
      const errorBody = await upstream.text();

      log("ERROR", requestId, "NVIDIA error response body", {
        status: upstream.status,
        bodyLength: errorBody.length,
        body: errorBody.slice(0, LOG_ERROR_BODY_LIMIT)
      });

      if (!res.destroyed) {
        res.send(errorBody);
      }

      return;
    }

    // Handle empty response.
    if (!upstream.body) {
      log("WARN", requestId, "NVIDIA returned an empty response");

      return res.end();
    }

    // Non-streaming response.
    if (body.stream !== true) {
      const responseText = await upstream.text();

      log("INFO", requestId, "NVIDIA completion received", {
        responseLength: responseText.length,
        duration: elapsed(start)
      });

      if (!res.destroyed) {
        res.send(responseText);
      }

      return;
    }

    // Streaming response: forward chunks immediately.
    log("INFO", requestId, "Starting SSE stream");

    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("X-Accel-Buffering", "no");

    let chunkCount = 0;
    let totalBytes = 0;
    let firstChunkTime = null;

    const reader = upstream.body.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        if (clientDisconnected || res.destroyed) {
          log("WARN", requestId, "Stream stopped: client disconnected");
          await reader.cancel();
          return;
        }

        if (firstChunkTime === null) {
          firstChunkTime = Date.now();

          log("INFO", requestId, "First stream chunk received", {
            timeToFirstChunk: elapsed(start)
          });
        }

        chunkCount++;
        totalBytes += value.byteLength;

        const canContinue = res.write(Buffer.from(value));

        if (!canContinue) {
          await new Promise((resolve) => {
            res.once("drain", resolve);
          });
        }
      }

      log("INFO", requestId, "NVIDIA stream completed", {
        chunks: chunkCount,
        totalBytes,
        duration: elapsed(start),
        timeToFirstChunk: firstChunkTime
          ? `${firstChunkTime - start}ms`
          : null
      });

      if (!res.destroyed) {
        res.end();
      }

    } finally {
      reader.releaseLock();
    }

  } catch (error) {
    if (clientDisconnected) {
      log("WARN", requestId, "Request stopped after client disconnect");
      return;
    }

    const isTimeout = timedOut;

    log("ERROR", requestId, "Chat completion failed", {
      name: error.name,
      message: error.message,
      timedOut: isTimeout,
      duration: elapsed(start)
    });

    if (!res.headersSent) {
      res.status(isTimeout ? 504 : 502).json({
        error: {
          message: isTimeout
            ? "NVIDIA request timed out"
            : "NVIDIA connection or response failure",
          type: "upstream_error",
          code: isTimeout
            ? "upstream_timeout"
            : "nvidia_connection_error",
          details: error.message,
          request_id: requestId
        }
      });
    } else if (!res.destroyed) {
      res.end();
    }

  } finally {
    clearTimeout(timeout);
    res.removeListener("close", onClientClose);

    log("INFO", requestId, "Chat completion handler finished", {
      duration: elapsed(start)
    });
  }
});

// --------------------------------------------------
// Unsupported routes
// --------------------------------------------------

app.use("/v1", (req, res) => {
  res.status(404).json({
    error: {
      message: "Unsupported API endpoint",
      type: "invalid_request_error"
    }
  });
});

// --------------------------------------------------
// JSON parsing and general errors
// --------------------------------------------------

app.use((error, req, res, next) => {
  log("ERROR", req.requestId || "unknown", "Server middleware error", {
    name: error.name,
    message: error.message,
    status: error.status
  });

  if (!res.headersSent) {
    res.status(error.status || 500).json({
      error: {
        message: error.status === 400
          ? "Invalid JSON request body"
          : "Internal proxy error",
        type: "server_error"
      }
    });
  }
});

// --------------------------------------------------
// Start server
// --------------------------------------------------

app.listen(PORT, "0.0.0.0", () => {
  console.log("-----------------------------------");
  console.log("NVIDIA NIM PROXY");
  console.log("-----------------------------------");
  console.log(`Port: ${PORT}`);
  console.log(`NVIDIA endpoint: ${NVIDIA_BASE_URL}`);
  console.log(`Timeout: ${REQUEST_TIMEOUT}ms`);
  console.log("API key: configured (hidden)");
  console.log("-----------------------------------");
});
