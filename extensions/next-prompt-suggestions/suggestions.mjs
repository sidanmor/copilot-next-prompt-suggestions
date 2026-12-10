import { randomUUID } from "node:crypto";

export class SuggestionError extends Error {
    constructor(message, status = 409) {
        super(message);
        this.status = status;
    }
}

function boundedText(text, max) {
    if (text.length <= max) return text;
    const half = Math.floor((max - 24) / 2);
    return `${text.slice(0, half)}\n[...truncated...]\n${text.slice(-half)}`;
}

function isConversationMessage(event) {
    if (event.agentId || event.checkpoint ||
        typeof event.data.content !== "string" || !event.data.content.trim()) return false;
    if (event.type === "user.message") {
        return !event.data.isAutopilotContinuation &&
            (!event.data.source || event.data.source === "user");
    }
    return event.type === "assistant.message" && !event.data.toolRequests?.length &&
        (!event.data.phase || ["final", "final_answer"].includes(event.data.phase));
}

function requestForAnswer(messages) {
    const answer = messages.findLast((event) => event.type === "assistant.message");
    if (!answer) return undefined;
    return messages.findLast((event) => event.type === "user.message" &&
        (!answer.data.originatingMessageId || event.data.messageId === answer.data.originatingMessageId));
}

const recoveryTypes = ["user.message", "assistant.message", "assistant.turn_start", "assistant.turn_end",
    "abort", "session.error", "session.task_complete"];

function isPrimary(event) {
    return !event.agentId && !event.checkpoint;
}

export async function readConversationEvents(read, signal, { includeLifecycle = false } = {}) {
    const messages = [];
    let cursor;
    for (;;) {
        signal?.throwIfAborted();
        const page = await read({
            direction: "backward", view: "history", max: 30,
            types: includeLifecycle ? recoveryTypes : ["user.message", "assistant.message"], agentScope: "primary",
            includeEphemeral: false,
            ...(cursor === undefined ? {} : { cursor }),
        });
        signal?.throwIfAborted();
        if (page.cursorStatus === "expired") throw new Error("Conversation history changed while reading suggestions context.");
        messages.unshift(...page.events.filter(includeLifecycle ? isPrimary : isConversationMessage));
        const conversation = includeLifecycle ? messages.filter(isConversationMessage) : messages;
        if (!page.hasMore || (conversation.length >= 8 && requestForAnswer(conversation))) return messages;
        if (!page.cursor || page.cursor === cursor) throw new Error("Conversation history did not advance to an older page.");
        cursor = page.cursor;
    }
}

function hasCompletedExchange(events, mode) {
    const history = events.filter((event) => isPrimary(event) && recoveryTypes.includes(event.type) &&
        (event.type !== "user.message" || !event.data.source || event.data.source === "user"));
    const terminal = history.at(-1);
    if (!["assistant.turn_end", "session.task_complete"].includes(terminal?.type)) return false;
    const lastMessage = history.findLast((event) => !["assistant.turn_end", "session.task_complete"].includes(event.type));
    if (!lastMessage || lastMessage.type !== "assistant.message" || !isConversationMessage(lastMessage)) return false;
    if (terminal.type === "assistant.turn_end" && terminal.data.turnId && lastMessage.data.turnId &&
        terminal.data.turnId !== lastMessage.data.turnId) return false;
    const requestIndex = history.findLastIndex((event) => event.type === "user.message");
    if (requestIndex < 0 || !isConversationMessage(history[requestIndex])) return false;
    const lastStart = history.findLast((event) => event.type === "assistant.turn_start");
    if ((lastStart?.data.agentMode || mode) === "autopilot" &&
        !history.slice(requestIndex + 1).some((event) => event.type === "session.task_complete")) return false;
    return true;
}

export function conversationContext(events) {
    const messages = events.filter(isConversationMessage);
    const request = requestForAnswer(messages);
    const recent = messages.slice(-8);
    // A long, multi-message answer must not evict the request that started it.
    if (request && !recent.includes(request)) recent[0] = request;
    const selected = [];
    const requestContent = request ? boundedText(request.data.content, 4000) : "";
    let remaining = 24000 - requestContent.length;
    for (const event of recent.reverse()) {
        if (event === request) {
            selected.unshift({ role: "user", content: requestContent });
            continue;
        }
        if (remaining < 200) continue;
        const limit = selected.length === 0 ? 8000 : 4000;
        const content = boundedText(event.data.content, Math.min(remaining, limit));
        selected.unshift({ role: event.type === "user.message" ? "user" : "assistant", content });
        remaining -= content.length;
    }
    if (!request || !selected.some((message) => message.role === "user") || selected.at(-1)?.role !== "assistant") {
        throw new Error("No completed user/assistant exchange is available for suggestions.");
    }
    return selected;
}

function normalizedPrompt(prompt) {
    return prompt.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function parseSuggestions(value, { allowDuplicates = false } = {}) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).some((key) => key !== "suggestions") ||
        !Array.isArray(value.suggestions) || value.suggestions.length > 3) {
        throw new Error("Expected an object containing zero to three suggestions.");
    }
    const seen = new Set();
    return value.suggestions.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item) ||
            Object.keys(item).some((key) => !["label", "prompt"].includes(key)) ||
            typeof item.label !== "string" || !item.label.trim() || item.label.length > 80 ||
            typeof item.prompt !== "string" || !item.prompt.trim() || item.prompt.length > 1500) {
            throw new Error("Each suggestion must contain a short label and a nonempty prompt.");
        }
        const prompt = item.prompt.trim();
        const normalized = normalizedPrompt(prompt);
        if (seen.has(normalized) && !allowDuplicates) throw new Error("The model returned duplicate suggestions.");
        seen.add(normalized);
        return { label: item.label.trim(), prompt };
    });
}

export class SuggestionController {
    constructor({ sessionId, readContext, readActivity, generate, send, notify, onReady = async () => {} }) {
        this.sessionId = sessionId;
        this.readContext = readContext;
        this.readActivity = readActivity;
        this.generate = generate;
        this.send = send;
        this.notify = notify;
        this.onReady = onReady;
        this.enabled = true;
        this.busy = true;
        this.naturalStop = false;
        this.idle = undefined;
        this.completed = false;
        this.epoch = 0;
        this.revision = 0;
        this.status = "waiting";
        this.message = "Suggestions will appear after the next completed answer.";
        this.suggestions = [];
    }

    snapshot() {
        return {
            sessionId: this.sessionId, revision: this.revision, enabled: this.enabled,
            status: this.status, message: this.message,
            canRegenerate: this.canRegenerate,
            canAddMore: this.canAddMore,
            suggestions: this.suggestions.map((item) => ({ ...item })),
        };
    }

    get canRegenerate() {
        return this.completed && !this.busy && this.status !== "generating";
    }

    get canAddMore() {
        return this.canRegenerate && this.suggestions.length < 6;
    }

    update(status, message, suggestions = []) {
        this.status = status;
        this.message = message;
        this.suggestions = suggestions;
        this.revision++;
    }

    invalidate() {
        this.epoch++;
        this.abort?.abort();
        this.busy = true;
        this.naturalStop = false;
        this.idle = undefined;
        this.completed = false;
        this.context = undefined;
        this.update(this.enabled ? "waiting" : "disabled",
            this.enabled ? "Waiting for the agent to finish." : "Automatic suggestions are off.");
    }

    setEnabled(enabled) {
        this.enabled = enabled;
        this.epoch++;
        this.abort?.abort();
        this.update(enabled ? "waiting" : "disabled", enabled ?
            "Suggestions will appear after the next completed answer." : "Automatic suggestions are off.");
    }

    async recover() {
        if (this.completed || this.recovering || this.epoch !== 0) return;
        this.recovering = true;
        const epoch = this.epoch;
        const abort = new AbortController();
        this.abort = abort;
        try {
            const activity = await this.readActivity();
            if (epoch !== this.epoch || activity.hasActiveWork || activity.abortable) return;
            const events = await this.readContext(abort.signal, { includeLifecycle: true });
            if (epoch !== this.epoch || !hasCompletedExchange(events, activity.mode)) return;
            const current = await this.readActivity();
            if (epoch !== this.epoch || this.completed || current.hasActiveWork || current.abortable || !this.enabled) return;
            this.context = conversationContext(events);
            await this.complete();
        } catch (error) {
            if (epoch !== this.epoch) return;
            this.update("error", `Suggestions recovery unavailable: ${error.message}`);
            await this.notify(this.message);
        } finally {
            if (this.abort === abort) this.abort = undefined;
            this.recovering = false;
        }
    }

    async markNaturalStop() {
        this.naturalStop = true;
        if (this.idle && this.idle.mode !== "autopilot") await this.complete();
    }

    async observe(event) {
        if (event.agentId || event.checkpoint) return;
        if (["user.message", "assistant.turn_start"].includes(event.type)) {
            if (event.type === "user.message" && !event.data.isAutopilotContinuation) {
                this.requestId = event.data.messageId;
            }
            this.invalidate();
        } else if (event.type === "assistant.message") {
            if (!this.busy || this.status === "generating") this.invalidate();
        } else if (event.type === "session.error") {
            this.invalidate();
            this.update("waiting", "The agent encountered an error. Suggestions were cleared.");
        } else if (event.type === "session.idle") {
            if (event.data.aborted) {
                this.invalidate();
                this.update("waiting", "The turn was stopped. Suggestions were cleared.");
            } else {
                this.idle = event.data;
                if (event.data.mode !== "autopilot" && this.naturalStop) await this.complete();
                else if (this.epoch === 0) await this.recover();
            }
        } else if (event.type === "session.autopilot_stopped") {
            if (event.data.requestId && this.requestId && event.data.requestId !== this.requestId) return;
            if (event.data.reason === "task_complete") await this.complete();
            else {
                this.invalidate();
                this.update("waiting", "Autopilot stopped without completing the task.");
            }
        }
    }

    async complete() {
        if (this.completed) return;
        this.completed = true;
        this.busy = false;
        if (!this.enabled) return;
        await this.generateForCompletedTurn();
    }

    async regenerate({ revision }) {
        if (revision !== this.revision || !this.canRegenerate) {
            throw new SuggestionError("Wait for a completed answer before regenerating suggestions.");
        }
        this.epoch++;
        await this.generateForCompletedTurn();
        return this.snapshot();
    }

    async moreIdeas({ revision }) {
        if (revision !== this.revision || !this.canAddMore) {
            throw new SuggestionError("More ideas requires a completed answer and fewer than six cards.");
        }
        this.epoch++;
        await this.generateForCompletedTurn(true);
        return this.snapshot();
    }

    async generateForCompletedTurn(append = false) {
        const epoch = this.epoch;
        const existing = append ? [...this.suggestions] : [];
        const maxSuggestions = Math.min(3, 6 - existing.length);
        const abort = new AbortController();
        this.abort = abort;
        this.update("generating", append ? "Finding more distinct ideas..." : "Finding useful next prompts...", existing);
        try {
            if (!this.context) {
                const events = await this.readContext(abort.signal);
                if (epoch !== this.epoch) return;
                this.context = conversationContext(events);
            }
            const suggestions = parseSuggestions(await this.generate(this.context, abort.signal, undefined, {
                existingSuggestions: existing.map(({ label, prompt }) => ({ label, prompt })),
                maxSuggestions,
            }), { allowDuplicates: append });
            if (epoch !== this.epoch) return;
            const seen = new Set(existing.map((item) => normalizedPrompt(item.prompt)));
            const additions = suggestions.filter((item) => {
                const normalized = normalizedPrompt(item.prompt);
                if (seen.has(normalized)) return false;
                seen.add(normalized);
                return true;
            })
                .slice(0, maxSuggestions).map((item) => ({ ...item, id: randomUUID() }));
            const combined = [...existing, ...additions];
            const message = append ?
                (additions.length ? `Added ${additions.length} new ${additions.length === 1 ? "idea" : "ideas"} (${combined.length}/6 cards).` :
                    "No additional distinct ideas were found. Existing cards are unchanged.") :
                (combined.length ? "Choose a prompt to send it to this conversation." : "No useful follow-up is needed for this answer.");
            this.update(combined.length ? "ready" : "empty", message, combined);
        } catch (error) {
            if (epoch !== this.epoch) return;
            this.update("error", `${append ? "More ideas" : "Suggestions"} unavailable: ${error.message}`, existing);
            await this.notify(this.message);
        } finally {
            if (this.abort === abort) this.abort = undefined;
        }
        if (epoch === this.epoch) {
            try { await this.onReady(); }
            catch (error) { await this.notify(`Could not open next prompt suggestions: ${error.message}. Use /next-prompts open.`); }
        }
    }

    async select({ id, revision, prompt }) {
        if (this.busy || !["ready", "error"].includes(this.status) || revision !== this.revision) {
            throw new SuggestionError("These suggestions are no longer current. Wait for the next answer.");
        }
        const item = this.suggestions.find((suggestion) => suggestion.id === id);
        if (!item) throw new SuggestionError("Unknown suggestion.", 400);
        if (prompt !== undefined && (typeof prompt !== "string" || !prompt.trim() || prompt.length > 1500)) {
            throw new SuggestionError("Edited prompts must contain 1 to 1500 characters.", 400);
        }
        this.invalidate();
        this.update("sending", "Sending the selected prompt...");
        const epoch = this.epoch;
        try {
            const messageId = await this.send(prompt === undefined ? item.prompt : prompt);
            if (epoch === this.epoch) this.update("waiting", "Prompt submitted. Waiting for the agent to finish.");
            return { messageId };
        } catch (error) {
            if (epoch === this.epoch) this.update("error",
                `Submission could not be confirmed: ${error.message}. Check the conversation before sending again.`);
            await this.notify(`Next prompt submission could not be confirmed: ${error.message}`);
            throw new SuggestionError("Submission could not be confirmed. Check the conversation before sending again.", 502);
        }
    }

    dispose() {
        this.epoch++;
        this.abort?.abort();
    }
}
