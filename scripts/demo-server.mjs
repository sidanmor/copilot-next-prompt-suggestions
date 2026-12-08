import { SuggestionController } from "../extensions/next-prompt-suggestions/suggestions.mjs";
import { startSuggestionServer } from "../extensions/next-prompt-suggestions/server.mjs";

const examples = {
    cache: {
        request: "Plan a caching strategy for this API. Don't edit files yet.",
        answer: "A bounded local cache is simplest for one instance. A shared cache supports multiple instances. Compare the tradeoffs before implementing.",
        initial: [
            { label: "Compare cache options", prompt: "Compare a bounded local cache with a shared cache for this API. Keep this as a plan; do not edit files." },
            { label: "Define cache boundaries", prompt: "Help me decide what to cache, when to expire it, and how to invalidate stale entries. Do not implement yet." },
            { label: "Plan validation", prompt: "Propose tests and measurements that would validate this caching strategy without implementing it yet." },
        ],
        more: [
            { label: "Consider failure modes", prompt: "Describe how the caching plan should handle unavailable or stale data. Keep this planning-only." },
            { label: "Estimate memory needs", prompt: "Explain how to estimate a safe memory bound for the planned cache without changing code." },
            { label: "Plan a gradual rollout", prompt: "Outline a reversible rollout and monitoring plan for this caching strategy. Do not deploy anything." },
        ],
    },
    login: {
        request: "Help me plan a fix for a login bug. Don't change code yet.",
        answer: "First establish whether the failure occurs during credential validation or session creation. Gather evidence before selecting a fix.",
        initial: [
            { label: "Outline an investigation", prompt: "Outline a focused investigation of this login bug. Separate confirmed facts from hypotheses and do not edit code." },
            { label: "List missing evidence", prompt: "What evidence would distinguish a credential-validation failure from a session-creation failure? Keep this as a plan." },
            { label: "Define regression cases", prompt: "Propose regression-test cases for this login flow without implementing them yet." },
        ],
        regenerated: [
            { label: "Trace the failure", prompt: "Help me map the login request and session-creation flow, noting where evidence is still missing. Do not change files." },
            { label: "Plan safe diagnostics", prompt: "Suggest privacy-preserving diagnostics for this login investigation. Do not log secrets or implement changes." },
        ],
        more: [],
    },
};

const servers = [];
const controllers = [];
const urls = {};
for (const [name, example] of Object.entries(examples)) {
    let replacements = 0;
    const controller = new SuggestionController({
        sessionId: `illustrative-${name}-demo`,
        readContext: async () => [
            { type: "user.message", data: { content: example.request } },
            { type: "assistant.message", data: { content: example.answer } },
        ],
        generate: async (_, signal, timeout, { existingSuggestions }) => {
            await new Promise((resolve) => setTimeout(resolve, 400));
            signal?.throwIfAborted();
            if (existingSuggestions.length) return { suggestions: example.more };
            const suggestions = replacements++ === 0 ? example.initial :
                replacements === 2 ? (example.regenerated || example.initial) : [];
            return { suggestions };
        },
        send: async (prompt) => {
            console.log(JSON.stringify({ event: "simulated-send", example: name, prompt }));
            return "demo-only-message";
        },
        notify: async (message) => console.error(message),
    });
    await controller.complete();
    const server = await startSuggestionServer({ controller });
    controllers.push(controller);
    servers.push(server);
    urls[name] = server.url;
}
console.log(JSON.stringify({ event: "ready", urls, examples }));

let closing = false;
async function close() {
    if (closing) return;
    closing = true;
    controllers.forEach((controller) => controller.dispose());
    await Promise.all(servers.map((server) => server.close()));
    process.exit(0);
}
process.on("SIGINT", () => { void close(); });
process.on("SIGTERM", () => { void close(); });
setTimeout(() => { void close(); }, 600000).unref();
