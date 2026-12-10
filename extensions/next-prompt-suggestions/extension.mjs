import { joinSession, createCanvas } from "@microsoft/copilot-sdk/extension";
import { SuggestionController, readConversationEvents } from "./suggestions.mjs";
import { generateSuggestions } from "./generate.mjs";
import { startSuggestionServer } from "./server.mjs";

const canvasId = "next-prompt-suggestions";
const instanceId = "next-prompts-panel";
const servers = new Map();
let controller;
let autoOpen = true;
let opened = false;

async function openPanel(session) {
    await session.rpc.canvas.open({ canvasId, instanceId, input: {} });
}

function initializeController(session) {
    controller ??= new SuggestionController({
        sessionId: session.sessionId,
        readContext: (signal, options) => readConversationEvents(
            (input) => session.rpc.eventLog.read(input), signal, options),
        readActivity: async () => {
            const [activity, mode] = await Promise.all([session.rpc.metadata.activity(), session.rpc.mode.get()]);
            return { ...activity, mode };
        },
        generate: generateSuggestions,
        send: (prompt) => session.send({ prompt }),
        notify: (message) => session.log(message, { level: "warning" }),
        onReady: async () => {
            if (autoOpen && !opened) {
                opened = true;
                await openPanel(session);
            }
        },
    });
    return controller;
}

const canvas = createCanvas({
    id: canvasId,
    displayName: "Next prompt suggestions",
    description: "Contextual follow-up prompts for this conversation, with user-operated click-to-send cards.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    actions: [{
        name: "status",
        description: "Read suggestion state without submitting a prompt.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        handler: () => controller.snapshot(),
    }],
    open: async ({ instanceId: panelId, sessionId, session }) => {
        if (sessionId !== session.sessionId) throw new Error("This panel belongs to a different conversation.");
        const controller = initializeController(session);
        opened = true;
        if (!servers.has(panelId)) {
            const pending = startSuggestionServer({ controller });
            servers.set(panelId, pending);
            try { await pending; }
            catch (error) { servers.delete(panelId); throw error; }
        }
        return { url: (await servers.get(panelId)).url, title: "Next prompt suggestions" };
    },
    onClose: async ({ instanceId: panelId }) => {
        autoOpen = false;
        const pending = servers.get(panelId);
        if (pending) {
            servers.delete(panelId);
            await (await pending).close();
        }
    },
});

const session = await joinSession({
    canvases: { definitions: [canvas] },
    hooks: { handlers: {
        onUserPromptSubmitted: () => { controller?.invalidate(); },
        onAgentStop: () => {
            void controller?.markNaturalStop().catch((error) =>
                session.log(`Next prompt suggestions: ${error.message}`, { level: "error" }));
        },
    } },
    interaction: { commands: [{
        name: "next-prompts",
        description: "Next prompt suggestions: open, on, off, or status.",
        handler: async ({ args }) => {
            const action = args.trim().toLowerCase() || "open";
            if (action === "open") return openPanel(session);
            if (action === "on" || action === "off") controller.setEnabled(action === "on");
            else if (action !== "status") {
                await session.log("Usage: /next-prompts open|on|off|status");
                return;
            }
            const state = controller.snapshot();
            await session.log(`Next prompt suggestions ${state.enabled ? "on" : "off"}. ${state.message}`);
        },
    }] },
    tools: { definitions: [{
        name: "next_prompt_suggestions_status",
        description: "Read automatic next-prompt suggestion status. Does not generate or submit prompts.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        handler: () => ({ textResultForLlm: JSON.stringify(controller.snapshot()), resultType: "success" }),
    }] },
});

initializeController(session);

for (const type of ["user.message", "assistant.turn_start", "assistant.message", "session.idle",
    "session.autopilot_stopped", "session.error"]) {
    session.on(type, (event) => {
        void controller.observe(event).catch((error) =>
            session.log(`Next prompt suggestions: ${error.message}`, { level: "error" }));
    });
}
session.on("session.shutdown", () => { controller.dispose(); });
// Do not block extension registration while reading history or running inference.
void controller.recover().catch((error) =>
    session.log(`Next prompt suggestions recovery: ${error.message}`, { level: "error" }));
