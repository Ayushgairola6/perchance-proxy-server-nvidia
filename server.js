
import express from "express";
import { Readable } from "node:stream";

const app = express();

const PORT = process.env.PORT || 3000;
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY;
const PROXY_API_KEY = process.env.PROXY_API_KEY;

const NVIDIA_BASE_URL =
  process.env.NVIDIA_BASE_URL || "https://integrate.api.nvidia.com/v1";

const REQUEST_TIMEOUT = Number(
  process.env.REQUEST_TIMEOUT || 600000
);

if (!NVIDIA_API_KEY) {
  throw new Error("Missing NVIDIA_API_KEY environment variable");
}

if (!PROXY_API_KEY) {
  throw new Error("Missing PROXY_API_KEY environment variable");
}

app.disable("x-powered-by");

// CORS: Perchance browser requests must be allowed.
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
  res.setHeader("Access-Control-Max-Age", "86400");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  next();
});

app.use(express.json({ limit: "10mb" }));

// Authentication: Perchance sends this key as a Bearer token.
// This is our proxy key, NOT the NVIDIA key.
function authenticate(req, res, next) {
  const authorization = req.headers.authorization || "";
  const suppliedKey = authorization.replace(/^Bearer\s+/i, "");

  if (!suppliedKey || suppliedKey !== PROXY_API_KEY) {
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

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "NVIDIA NIM Proxy"
  });
});

app.use("/v1", authenticate);

// OpenAI-compatible model listing.
// NVIDIA's model list is forwarded directly.
app.get("/v1/models", async (req, res) => {
  try {
    const upstream = await fetch(`${NVIDIA_BASE_URL}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${NVIDIA_API_KEY}`,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(30000)
    });

    const responseBody = await upstream.text();

    res.status(upstream.status);

    res.setHeader(
      "Content-Type",
      upstream.headers.get("content-type") || "application/json"
    );

    res.send(responseBody);
  } catch (error) {
    console.error("Model listing failed:", error.message);

    res.status(502).json({
      error: {
        message: "Could not retrieve models from NVIDIA",
        type: "upstream_error",
        code: "nvidia_connection_error"
      }
    });
  }
});

// OpenAI-compatible chat completions.
app.post("/v1/chat/completions", async (req, res) => {
  const body = req.body;

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({
      error: {
        message: "Invalid JSON request body",
        type: "invalid_request_error"
      }
    });
  }

  if (!body.model || typeof body.model !== "string") {
    return res.status(400).json({
      error: {
        message: "A model ID is required",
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

  const controller = new AbortController();

  let clientDisconnected = false;

  // Cancel the NVIDIA request if the client disconnects.
  res.on("close", () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      controller.abort();
    }
  });

  const timeout = setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT);

  try {
    console.log(
      `[NVIDIA] ${body.model} | stream=${Boolean(body.stream)}`
    );

    const upstream = await fetch(
      `${NVIDIA_BASE_URL}/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${NVIDIA_API_KEY}`,
          "Content-Type": "application/json",
          Accept: body.stream
            ? "text/event-stream"
            : "application/json"
        },
        body: JSON.stringify(body),
        signal: controller.signal
      }
    );

    // Preserve NVIDIA's status and content type.
    res.status(upstream.status);

    const contentType =
      upstream.headers.get("content-type") || "application/json";

    res.setHeader("Content-Type", contentType);

    if (upstream.headers.get("cache-control")) {
      res.setHeader(
        "Cache-Control",
        upstream.headers.get("cache-control")
      );
    }

    if (upstream.headers.get("x-request-id")) {
      res.setHeader(
        "X-Upstream-Request-ID",
        upstream.headers.get("x-request-id")
      );
    }

    // Forward the upstream response without changing its content.
    if (!upstream.body) {
      return res.end();
    }

    Readable.fromWeb(upstream.body).pipe(res);

  } catch (error) {
    if (clientDisconnected) {
      return;
    }

    console.error("NVIDIA request failed:", {
      model: body.model,
      error: error.message,
      name: error.name
    });

    if (!res.headersSent) {
      const isTimeout = error.name === "TimeoutError";

      res.status(isTimeout ? 504 : 502).json({
        error: {
          message: isTimeout
            ? "NVIDIA request timed out"
            : "Could not connect to NVIDIA NIM",
          type: "upstream_error",
          code: isTimeout
            ? "upstream_timeout"
            : "nvidia_connection_error",
          details: error.message
        }
      });
    } else {
      res.end();
    }
  } finally {
    clearTimeout(timeout);
  }
});

// Reject unsupported API routes.
app.use("/v1", (req, res) => {
  res.status(404).json({
    error: {
      message: "Unsupported API endpoint",
      type: "invalid_request_error"
    }
  });
});

// General error handler.
app.use((error, req, res, next) => {
  console.error("Server error:", error.message);

  if (!res.headersSent) {
    res.status(500).json({
      error: {
        message: "Internal proxy error",
        type: "server_error"
      }
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`NVIDIA NIM Proxy running on port ${PORT}`);
});
