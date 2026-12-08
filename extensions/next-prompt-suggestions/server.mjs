import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { SuggestionError } from "./suggestions.mjs";

export async function startSuggestionServer({ controller }) {
    const token = randomBytes(32).toString("hex");
    const assets = new Map(await Promise.all([
        ["/", "ui.html", "text/html; charset=utf-8"],
        ["/ui.js", "ui.js", "text/javascript; charset=utf-8"],
        ["/ui.css", "ui.css", "text/css; charset=utf-8"],
    ].map(async ([route, file, type]) =>
        [route, { type, body: await readFile(new URL(file, import.meta.url)) }])));
    let origin;
    const server = createServer(async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'");
        const json = (status, data) => {
            res.writeHead(status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(data));
        };
        try {
            if (req.headers.host !== new URL(origin).host ||
                (req.headers.origin && req.headers.origin !== origin)) {
                return json(403, { error: "Invalid request origin." });
            }
            const url = new URL(req.url, origin);
            if (req.method === "GET" && url.pathname === "/favicon.ico") {
                res.writeHead(204);
                return res.end();
            }
            if (req.method === "GET" && ["/ui.js", "/ui.css"].includes(url.pathname)) {
                const asset = assets.get(url.pathname);
                res.writeHead(200, { "Content-Type": asset.type });
                return res.end(asset.body);
            }
            const supplied = req.headers["x-suggestions-token"] || url.searchParams.get("token");
            if (typeof supplied !== "string" || !/^[0-9a-f]{64}$/.test(supplied) ||
                !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) {
                return json(403, { error: "Invalid access token." });
            }
            if (req.method === "GET" && url.pathname === "/") {
                res.writeHead(200, { "Content-Type": assets.get("/").type });
                return res.end(assets.get("/").body);
            }
            if (req.method === "GET" && url.pathname === "/api/state") return json(200, controller.snapshot());
            if (req.method === "POST" && ["/api/select", "/api/enabled", "/api/regenerate", "/api/more"].includes(url.pathname)) {
                if (req.headers["content-type"] !== "application/json") return json(415, { error: "JSON required." });
                const chunks = [];
                let bytes = 0;
                for await (const chunk of req) {
                    bytes += chunk.length;
                    if (bytes > 16384) return json(413, { error: "Request too large." });
                    chunks.push(chunk);
                }
                let input;
                try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
                catch (error) {
                    if (!(error instanceof SyntaxError)) throw error;
                    return json(400, { error: "Invalid JSON." });
                }
                if (!input || typeof input !== "object" || Array.isArray(input)) return json(400, { error: "Object required." });
                if (url.pathname === "/api/enabled") {
                    if (typeof input.enabled !== "boolean") return json(400, { error: "Boolean enabled required." });
                    controller.setEnabled(input.enabled);
                    return json(200, controller.snapshot());
                }
                if (["/api/regenerate", "/api/more"].includes(url.pathname)) {
                    if (!Number.isInteger(input.revision)) return json(400, { error: "Revision required." });
                    return json(200, await (url.pathname === "/api/more" ?
                        controller.moreIdeas(input) : controller.regenerate(input)));
                }
                if (typeof input.id !== "string" || !Number.isInteger(input.revision)) {
                    return json(400, { error: "Suggestion ID and revision required." });
                }
                return json(200, await controller.select(input));
            }
            json(404, { error: "Not found." });
        } catch (error) {
            json(error instanceof SuggestionError ? error.status : 500, { error: error.message });
        }
    });
    server.requestTimeout = 15000;
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;
    return {
        url: `${origin}/?token=${token}`,
        close: () => new Promise((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
            server.closeIdleConnections();
        }),
    };
}
