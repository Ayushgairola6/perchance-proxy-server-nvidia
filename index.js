
const ALLOWED_ORIGINS = new Set([
  "https://perchance.org",
  "https://www.perchance.org"
]);

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";

    const corsHeaders = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Authorization, Content-Type, Accept",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin"
    };

    const respond = (body, status = 200, headers = {}) =>
      new Response(body, {
        status,
        headers: { ...corsHeaders, ...headers }
      });

    if (!ALLOWED_ORIGINS.has(origin)) {
      return new Response("Origin not allowed", { status: 403 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    if (!env.NVIDIA_API_KEY || !env.PROXY_TOKEN) {
      return respond("Worker secrets are not configured", 500);
    }

    const auth = request.headers.get("Authorization");
    if (auth !== `Bearer ${env.PROXY_TOKEN}`) {
      return respond("Unauthorized proxy access", 401);
    }

    const incoming = new URL(request.url);

    const allowedPaths = [
      "/v1/models",
      "/v1/chat/completions"
    ];

    if (!allowedPaths.includes(incoming.pathname)) {
      return respond("Endpoint not allowed", 404);
    }

    if (
      incoming.pathname === "/v1/models" &&
      request.method !== "GET"
    ) {
      return respond("Method not allowed", 405);
    }

    if (
      incoming.pathname === "/v1/chat/completions" &&
      request.method !== "POST"
    ) {
      return respond("Method not allowed", 405);
    }

    const target = new URL(
      "https://integrate.api.nvidia.com" +
      incoming.pathname
    );

    target.search = incoming.search;

    const headers = new Headers(request.headers);
    headers.set(
      "Authorization",
      `Bearer ${env.NVIDIA_API_KEY}`
    );
    headers.set("Content-Type", "application/json");
    headers.delete("Host");
    headers.delete("Origin");
    headers.delete("Cookie");

    try {
      const upstream = await fetch(target.toString(), {
        method: request.method,
        headers,
        body: request.method === "POST"
          ? request.body
          : undefined,
        redirect: "manual"
      });

      const responseHeaders = new Headers(corsHeaders);

      const contentType =
        upstream.headers.get("Content-Type");

      if (contentType) {
        responseHeaders.set("Content-Type", contentType);
      }

      responseHeaders.set("Cache-Control", "no-store");

      return new Response(upstream.body, {
        status: upstream.status,
        headers: responseHeaders
      });

    } catch (error) {
      return respond(
        "NVIDIA connection error: " + error.message,
        502
      );
    }
  }
};
