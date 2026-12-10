import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

test("retained canvas can reopen during join, recover, and generate after the next answer", async (t) => {
    let canvas;
    let url;
    let generations = 0;
    const sent = [];
    const notices = [];
    const handlers = new Map();
    const history = [
        { type: "user.message", data: { content: "Plan the cache.", messageId: "request" } },
        { type: "assistant.turn_start", data: { agentMode: "interactive", turnId: "turn" } },
        { type: "assistant.message", data: {
            content: "Compare local and shared caches.", phase: "final_answer",
            originatingMessageId: "request", turnId: "turn",
        } },
        { type: "assistant.turn_end", data: { turnId: "turn" } },
    ];
    const session = {
        sessionId: "rehydrated-session",
        rpc: {
            metadata: { activity: async () => ({ hasActiveWork: false, abortable: false }) },
            mode: { get: async () => "interactive" },
            eventLog: { read: async () => ({ events: history, hasMore: false }) },
        },
        on: (type, handler) => { handlers.set(type, handler); },
        log: async (message) => { notices.push(message); },
        send: async (prompt) => { sent.push(prompt); },
    };
    const host = {
        joinSession: async (options) => {
            canvas = options.canvases.definitions[0];
            host.hooks = options.hooks.handlers;
            // The real host can rehydrate retained canvases before joinSession resolves.
            ({ url } = await canvas.open({ instanceId: "retained", sessionId: session.sessionId, session }));
            return session;
        },
        generate: async () => {
            generations++;
            return { suggestions: [{ label: "Compare", prompt: `Compare the alternatives (${generations}).` }] };
        },
    };
    globalThis.__suggestionExtensionTest = host;
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier === "@microsoft/copilot-sdk/extension") {
                return { url: "test:suggestion-sdk", shortCircuit: true };
            }
            if (specifier === "./generate.mjs" && context.parentURL?.includes("extension.mjs")) {
                return { url: "test:suggestion-generator", shortCircuit: true };
            }
            return next(specifier, context);
        },
        load(url, context, next) {
            if (url === "test:suggestion-sdk") return {
                format: "module", shortCircuit: true,
                source: "export const createCanvas = x => x; export const joinSession = x => globalThis.__suggestionExtensionTest.joinSession(x);",
            };
            if (url === "test:suggestion-generator") return {
                format: "module", shortCircuit: true,
                source: "export const generateSuggestions = (...args) => globalThis.__suggestionExtensionTest.generate(...args);",
            };
            return next(url, context);
        },
    });
    t.after(async () => {
        handlers.get("session.shutdown")?.();
        await canvas?.onClose({ instanceId: "retained" });
        hooks.deregister();
        delete globalThis.__suggestionExtensionTest;
    });
    await import("./extension.mjs");
    const token = new URL(url).searchParams.get("token");
    async function ready() {
        const deadline = Date.now() + 2000;
        for (;;) {
            const response = await fetch(new URL("/api/state", url), {
                headers: { "x-suggestions-token": token },
            });
            assert.equal(response.status, 200);
            const state = await response.json();
            if (state.status === "ready") return state;
            assert.notEqual(state.status, "error", state.message);
            assert.ok(Date.now() < deadline, state.message);
            await delay(10);
        }
    }
    const recovered = await ready();
    assert.equal(recovered.sessionId, session.sessionId);
    assert.equal(generations, 1);
    handlers.get("user.message")({ type: "user.message", data: { messageId: "new-request" } });
    handlers.get("assistant.turn_start")({ type: "assistant.turn_start", data: {} });
    handlers.get("session.idle")({ type: "session.idle", data: { mode: "interactive" } });
    host.hooks.onAgentStop();
    const fresh = await ready();
    assert.equal(generations, 2);
    assert.notEqual(fresh.suggestions[0].id, recovered.suggestions[0].id);
    assert.deepEqual(sent, []);
    assert.deepEqual(notices, []);
});
