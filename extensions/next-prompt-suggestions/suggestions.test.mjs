import test from "node:test";
import assert from "node:assert/strict";
import { SuggestionController, conversationContext, parseSuggestions, readConversationEvents } from "./suggestions.mjs";

const user = (content = "Plan a caching strategy.", data = {}) =>
    ({ type: "user.message", data: { content, ...data } });
const answer = (content = "Choose between a bounded LRU cache and a shared cache.", data = {}) =>
    ({ type: "assistant.message", data: { content, messageId: "answer", ...data } });
const output = { suggestions: [{ label: "Compare options", prompt: "Compare the two caching options for this plan." }] };
const idle = { type: "session.idle", data: { mode: "interactive" } };
const turnEnd = { type: "assistant.turn_end", data: { turnId: "last-turn" } };
const completedHistory = [
    user("Plan a caching strategy.", { messageId: "request" }),
    { type: "assistant.turn_start", data: { turnId: "last-turn", agentMode: "interactive" } },
    answer(undefined, { originatingMessageId: "request", turnId: "last-turn", phase: "final_answer" }),
    turnEnd,
];
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
};
function setup(overrides = {}) {
    const sent = [];
    const notices = [];
    const controller = new SuggestionController({
        sessionId: "test-conversation",
        readContext: async () => [user(), answer()],
        readActivity: async () => ({ hasActiveWork: false, abortable: false, mode: "interactive" }),
        generate: async () => output,
        send: async (prompt) => { sent.push(prompt); return "submitted-message"; },
        notify: async (message) => { notices.push(message); },
        ...overrides,
    });
    return { controller, sent, notices };
}
async function finish(controller) {
    await controller.markNaturalStop();
    await controller.observe(idle);
}

test("generates only after a natural main-agent completion, once per turn", async () => {
    let calls = 0;
    const { controller, sent } = setup({ generate: async () => { calls++; return output; } });
    await controller.observe(answer());
    await controller.observe({ ...idle, agentId: "child" });
    await controller.observe(idle);
    assert.equal(calls, 0);
    await finish(controller);
    await controller.observe(idle);
    assert.equal(calls, 1);
    assert.equal(controller.snapshot().status, "ready");
    assert.deepEqual(sent, []);
});

test("generates when idle arrives before the stop hook, once, then again after a new answer", async () => {
    let calls = 0;
    const { controller, sent } = setup({ generate: async () => { calls++; return output; } });
    await controller.observe(idle);
    assert.equal(calls, 0);
    await controller.markNaturalStop();
    await controller.markNaturalStop();
    await controller.observe(idle);
    assert.equal(calls, 1);
    await controller.observe(user("Plan the next change."));
    await controller.observe({ type: "assistant.turn_start", data: {} });
    await controller.observe(answer("Here is the next plan."));
    await finish(controller);
    assert.equal(calls, 2);
    assert.equal(controller.snapshot().status, "ready");
    assert.deepEqual(sent, []);
});

test("restart recovery regenerates a completed exchange once and new completion uses fresh context", async () => {
    const contexts = [];
    let events = completedHistory;
    const { controller, sent } = setup({
        readContext: async () => events,
        generate: async (context) => { contexts.push(context); return output; },
    });
    await controller.recover();
    await controller.recover();
    assert.equal(controller.snapshot().status, "ready");
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].at(-1).content, completedHistory[2].data.content);
    await controller.observe(user("A new question", { messageId: "new-request" }));
    events = [user("A new question", { messageId: "new-request" }),
        answer("A fresh answer", { originatingMessageId: "new-request" })];
    await controller.observe(events[1]);
    await finish(controller);
    assert.equal(contexts.length, 2);
    assert.equal(contexts[1].at(-1).content, "A fresh answer");
    assert.equal(controller.snapshot().status, "ready");
    assert.deepEqual(sent, []);
});

test("restart recovery rejects incomplete, aborted, errored, child and tool-only history", async () => {
    for (const events of [
        [],
        completedHistory.slice(0, -1),
        [...completedHistory, user("Not answered")],
        [...completedHistory, { type: "abort", data: {} }],
        [...completedHistory, { type: "session.error", data: {} }],
        [...completedHistory, { type: "assistant.turn_start", data: {} }],
        completedHistory.map((event) => ({ ...event, agentId: "child" })),
        completedHistory.map((event) => ({ ...event, checkpoint: true })),
        [...completedHistory.slice(0, -2), answer("Still working", { phase: "commentary" }), turnEnd],
        [...completedHistory.slice(0, -2), answer("", { toolRequests: [{ name: "ask_user" }] }), turnEnd],
        [...completedHistory.slice(0, -1), { ...turnEnd, data: { turnId: "another-turn" } }],
    ]) {
        let calls = 0;
        const { controller } = setup({
            readContext: async () => events,
            generate: async () => { calls++; return output; },
        });
        await controller.recover();
        assert.equal(calls, 0, JSON.stringify(events));
        assert.equal(controller.snapshot().canRegenerate, false);
    }
});

test("restart recovery checks activity before and after history and yields to newer work", async () => {
    for (const scenario of ["active", "abortable", "became-active", "new-event", "disabled", "disposed"]) {
        let checks = 0;
        let calls = 0;
        const { controller } = setup({
            readActivity: async () => ({
                hasActiveWork: scenario === "active" || (scenario === "became-active" && ++checks > 1),
                abortable: scenario === "abortable",
                mode: "interactive",
            }),
            readContext: async () => {
                if (scenario === "new-event") await controller.observe(user("New work"));
                if (scenario === "disabled") controller.setEnabled(false);
                if (scenario === "disposed") controller.dispose();
                return completedHistory;
            },
            generate: async () => { calls++; return output; },
        });
        await controller.recover();
        assert.equal(calls, 0, scenario);
    }
});

test("restart recovery surfaces unavailable history instead of silently showing an empty success", async () => {
    const { controller, notices } = setup({
        readContext: async () => { throw new Error("History unavailable"); },
    });
    await controller.recover();
    assert.equal(controller.snapshot().status, "error");
    assert.match(controller.snapshot().message, /recovery unavailable: History unavailable/);
    assert.equal(notices.length, 1);
});

test("a restart during an active answer recovers at idle if its stop hook was missed", async () => {
    let active = true;
    const { controller, sent } = setup({
        readActivity: async () => ({ hasActiveWork: active, abortable: active, mode: "interactive" }),
        readContext: async () => completedHistory,
    });
    await controller.recover();
    assert.equal(controller.snapshot().status, "waiting");
    active = false;
    await controller.observe(idle);
    assert.equal(controller.snapshot().status, "ready");
    assert.deepEqual(sent, []);
});

test("restart recovery requires task_complete for an Autopilot exchange", async () => {
    for (const completed of [false, true]) {
        const events = completedHistory.map((event) => event.type === "assistant.turn_start" ?
            { ...event, data: { ...event.data, agentMode: "autopilot" } } : event);
        if (completed) events.push({ type: "session.task_complete", data: {} });
        const { controller } = setup({ readContext: async () => events });
        await controller.recover();
        assert.equal(controller.snapshot().status, completed ? "ready" : "waiting");
    }
});

test("recovery history includes terminal boundaries and uncompleted newer messages", async () => {
    let request;
    const events = [...completedHistory, user("New work"), answer("Calling a tool", { toolRequests: [{}] })];
    const result = await readConversationEvents(async (input) => {
        request = input;
        return { events, hasMore: false };
    }, undefined, { includeLifecycle: true });
    assert.deepEqual(result, events);
    assert.ok(request.types.includes("abort"));
    assert.ok(request.types.includes("assistant.turn_end"));
    assert.ok(request.types.includes("session.task_complete"));
    assert.equal(request.agentScope, "primary");
});

test("autopilot continuation idle is not completion; task_complete is", async () => {
    const { controller } = setup();
    controller.markNaturalStop();
    await controller.observe({ ...idle, data: { mode: "autopilot" } });
    assert.equal(controller.snapshot().status, "waiting");
    await controller.observe({ type: "session.autopilot_stopped", data: { reason: "task_complete" } });
    assert.equal(controller.snapshot().status, "ready");
});

test("a previous autopilot request completing cannot finish a newer user request", async () => {
    const { controller } = setup();
    await controller.observe(user("New request", { messageId: "new-request" }));
    await controller.observe({
        type: "session.autopilot_stopped", data: { reason: "task_complete", requestId: "old-request" },
    });
    assert.equal(controller.snapshot().status, "waiting");
    await controller.observe({
        type: "session.autopilot_stopped", data: { reason: "task_complete", requestId: "new-request" },
    });
    assert.equal(controller.snapshot().status, "ready");
});

test("aborts, errors and non-successful autopilot stops clear cards without generation", async () => {
    for (const event of [
        { ...idle, data: { aborted: true } },
        { type: "session.error", data: {} },
        { type: "session.autopilot_stopped", data: { reason: "error" } },
    ]) {
        const { controller } = setup();
        await finish(controller);
        await controller.observe(event);
        assert.deepEqual(controller.snapshot().suggestions, []);
        await assert.rejects(controller.select({ id: "old", revision: 1 }), /no longer current/);
    }
});

test("a new prompt cancels generation and discards late results", async () => {
    const result = deferred();
    const started = deferred();
    let signal;
    const { controller } = setup({ generate: async (_, cancellation) => {
        signal = cancellation;
        started.resolve();
        return result.promise;
    } });
    const generating = finish(controller);
    await started.promise;
    controller.invalidate();
    assert.equal(signal.aborted, true);
    result.resolve(output);
    await generating;
    assert.equal(controller.snapshot().status, "waiting");
    assert.deepEqual(controller.snapshot().suggestions, []);
});

test("continued assistant activity invalidates already displayed suggestions", async () => {
    const { controller } = setup();
    await finish(controller);
    await controller.observe({ type: "assistant.turn_start", data: {} });
    assert.equal(controller.snapshot().status, "waiting");
    assert.deepEqual(controller.snapshot().suggestions, []);
});

test("select sends the exact prompt once, rejects stale revisions and duplicate clicks", async () => {
    const send = deferred();
    const prompts = [];
    const { controller } = setup({ send: (prompt) => { prompts.push(prompt); return send.promise; } });
    await finish(controller);
    const state = controller.snapshot();
    const input = { id: state.suggestions[0].id, revision: state.revision };
    await assert.rejects(controller.select({ ...input, revision: state.revision - 1 }), /no longer current/);
    const first = controller.select(input);
    await assert.rejects(controller.select(input), /no longer current/);
    send.resolve("message-123");
    assert.deepEqual(await first, { messageId: "message-123" });
    assert.deepEqual(prompts, [output.suggestions[0].prompt]);
});

test("an uncertain submission is surfaced and cannot be retried from the old card", async () => {
    const { controller, notices } = setup({ send: async () => { throw new Error("transport closed"); } });
    await finish(controller);
    const state = controller.snapshot();
    const input = { id: state.suggestions[0].id, revision: state.revision };
    await assert.rejects(controller.select(input), /could not be confirmed/);
    await assert.rejects(controller.select(input), /no longer current/);
    assert.equal(controller.snapshot().status, "error");
    assert.equal(controller.snapshot().canRegenerate, false);
    assert.match(notices[0], /transport closed/);
});

test("regenerate replaces cards using the same completed context without sending a prompt", async () => {
    let reads = 0;
    let generations = 0;
    const contexts = [];
    const { controller, sent } = setup({
        readContext: async () => { reads++; return [user(), answer()]; },
        generate: async (context) => {
            contexts.push(context);
            generations++;
            return { suggestions: [{ label: `Choice ${generations}`, prompt: `Compare choice ${generations}.` }] };
        },
    });
    await finish(controller);
    const old = controller.snapshot();
    const state = await controller.regenerate({ revision: old.revision });
    assert.equal(reads, 1);
    assert.equal(generations, 2);
    assert.deepEqual(contexts[1], contexts[0]);
    assert.equal(state.suggestions.length, 1);
    assert.equal(state.suggestions[0].label, "Choice 2");
    assert.notEqual(state.suggestions[0].id, old.suggestions[0].id);
    await assert.rejects(controller.select({ id: old.suggestions[0].id, revision: old.revision }), /no longer current/);
    assert.deepEqual(sent, []);
});

test("regenerate works after an empty result and retries a failed context read", async () => {
    const empty = setup({ generate: async () => ({ suggestions: [] }) });
    await finish(empty.controller);
    assert.equal(empty.controller.snapshot().canRegenerate, true);
    await empty.controller.regenerate({ revision: empty.controller.snapshot().revision });
    assert.equal(empty.controller.snapshot().status, "empty");
    let reads = 0;
    const failed = setup({ readContext: async () => {
        if (++reads === 1) throw new Error("History unavailable");
        return [user(), answer()];
    } });
    await finish(failed.controller);
    assert.equal(failed.controller.snapshot().status, "error");
    assert.equal(failed.controller.snapshot().canRegenerate, true);
    await failed.controller.regenerate({ revision: failed.controller.snapshot().revision });
    assert.equal(failed.controller.snapshot().status, "ready");
});

test("more ideas appends distinct cards, reuses context, supplies exclusions and stops at six", async () => {
    let reads = 0;
    const calls = [];
    const idea = (number) => ({ label: `Idea ${number}`, prompt: `Explore option ${number}.` });
    const batches = [
        output,
        { suggestions: [
            { label: "Repeated original", prompt: `  ${output.suggestions[0].prompt.toUpperCase().replaceAll(" ", "\n ")}  ` },
            idea(1), { label: "Repeated new idea", prompt: "EXPLORE   OPTION 1." },
        ] },
        { suggestions: [idea(2), idea(3), idea(4)] },
        { suggestions: [idea(5), idea(6), idea(7)] },
    ];
    const { controller, sent } = setup({
        readContext: async () => { reads++; return [user(), answer()]; },
        generate: async (context, signal, timeout, options) => {
            calls.push({ context, options });
            return batches[calls.length - 1];
        },
    });
    await finish(controller);
    const original = controller.snapshot().suggestions;
    for (const count of [2, 5, 6]) {
        const previous = controller.snapshot();
        const next = await controller.moreIdeas({ revision: previous.revision });
        assert.deepEqual(next.suggestions.slice(0, previous.suggestions.length), previous.suggestions);
        assert.equal(next.suggestions.length, count);
        assert.deepEqual(calls.at(-1).options.existingSuggestions,
            previous.suggestions.map(({ label, prompt }) => ({ label, prompt })));
        assert.strictEqual(calls.at(-1).context, calls[0].context);
    }
    const state = controller.snapshot();
    assert.deepEqual(state.suggestions.slice(0, original.length), original);
    assert.equal(new Set(state.suggestions.map((item) => item.id)).size, 6);
    assert.equal(new Set(state.suggestions.map((item) => item.prompt.toLowerCase())).size, 6);
    assert.deepEqual(calls.map((call) => call.options.maxSuggestions), [3, 3, 3, 1]);
    assert.equal(reads, 1);
    assert.equal(state.canAddMore, false);
    await assert.rejects(controller.moreIdeas({ revision: state.revision }), /fewer than six/);
    assert.equal(calls.length, 4);
    assert.deepEqual(sent, []);
    controller.generate = async () => output;
    const regenerated = await controller.regenerate({ revision: state.revision });
    assert.equal(regenerated.suggestions.length, 1);
    assert.equal(regenerated.canAddMore, true);
    assert.ok(!state.suggestions.some((item) => item.id === regenerated.suggestions[0].id));
});

test("more ideas rejects active, stale and concurrent requests and preserves cards when no new ideas are found", async () => {
    const { controller, sent } = setup();
    await assert.rejects(controller.moreIdeas({ revision: controller.snapshot().revision }), /completed answer/);
    await finish(controller);
    const original = controller.snapshot();
    await assert.rejects(controller.moreIdeas({ revision: original.revision - 1 }), /completed answer/);
    const result = deferred();
    controller.generate = () => result.promise;
    const pending = controller.moreIdeas({ revision: original.revision });
    const generating = controller.snapshot();
    assert.equal(generating.status, "generating");
    assert.equal(generating.canAddMore, false);
    assert.deepEqual(generating.suggestions, original.suggestions);
    await assert.rejects(controller.moreIdeas({ revision: generating.revision }), /completed answer/);
    await assert.rejects(controller.regenerate({ revision: generating.revision }), /completed answer/);
    await assert.rejects(controller.select({
        id: original.suggestions[0].id, revision: generating.revision,
    }), /no longer current/);
    result.resolve(output);
    const unchanged = await pending;
    assert.deepEqual(unchanged.suggestions, original.suggestions);
    assert.match(unchanged.message, /No additional distinct ideas/);
    controller.generate = async () => ({ suggestions: [] });
    const empty = await controller.moreIdeas({ revision: unchanged.revision });
    assert.deepEqual(empty.suggestions, original.suggestions);
    assert.equal(empty.canAddMore, true);
    assert.deepEqual(sent, []);
});

test("a failed more-ideas attempt keeps existing cards available for explicit selection", async () => {
    const { controller, notices, sent } = setup();
    await finish(controller);
    const original = controller.snapshot();
    controller.generate = async () => { throw new Error("Model unavailable"); };
    const failed = await controller.moreIdeas({ revision: original.revision });
    assert.equal(failed.status, "error");
    assert.equal(failed.canAddMore, true);
    assert.deepEqual(failed.suggestions, original.suggestions);
    assert.match(failed.message, /More ideas unavailable: Model unavailable/);
    assert.deepEqual(notices, [failed.message]);
    assert.deepEqual(sent, []);
    await controller.select({ id: original.suggestions[0].id, revision: failed.revision });
    assert.deepEqual(sent, [original.suggestions[0].prompt]);
});

test("new prompts and disabling suggestions cancel more ideas and discard late additions", async () => {
    for (const cancel of [
        (controller) => controller.observe(user("A new task.")),
        (controller) => controller.setEnabled(false),
    ]) {
        const { controller, sent } = setup();
        await finish(controller);
        const result = deferred();
        let signal;
        controller.generate = async (_, cancellation) => { signal = cancellation; return result.promise; };
        const pending = controller.moreIdeas({ revision: controller.snapshot().revision });
        await cancel(controller);
        const cancelled = controller.snapshot();
        assert.equal(signal.aborted, true);
        assert.deepEqual(cancelled.suggestions, []);
        result.resolve({ suggestions: [{ label: "Late idea", prompt: "This must not appear." }] });
        await pending;
        assert.deepEqual(controller.snapshot(), cancelled);
        assert.deepEqual(sent, []);
    }
});

test("more ideas is available after empty results and with automatic generation disabled", async () => {
    const { controller, sent } = setup({ generate: async () => ({ suggestions: [] }) });
    await finish(controller);
    const empty = controller.snapshot();
    assert.equal(empty.canAddMore, true);
    controller.generate = async () => output;
    const next = await controller.moreIdeas({ revision: empty.revision });
    assert.equal(next.suggestions.length, 1);
    controller.setEnabled(false);
    const manual = await controller.moreIdeas({ revision: controller.snapshot().revision });
    assert.equal(manual.suggestions.length, 1);
    assert.equal(manual.enabled, false);
    assert.deepEqual(sent, []);
});

test("regenerate rejects active turns, stale revisions and duplicate generation requests", async () => {
    const result = deferred();
    const started = deferred();
    const { controller } = setup();
    await assert.rejects(controller.regenerate({ revision: controller.snapshot().revision }), /completed answer/);
    await finish(controller);
    const revision = controller.snapshot().revision;
    await assert.rejects(controller.regenerate({ revision: revision - 1 }), /completed answer/);
    controller.generate = async () => { started.resolve(); return result.promise; };
    const generating = controller.regenerate({ revision });
    await started.promise;
    assert.equal(controller.snapshot().canRegenerate, false);
    await assert.rejects(controller.regenerate({ revision: controller.snapshot().revision }), /completed answer/);
    controller.invalidate();
    result.resolve(output);
    await generating;
    assert.equal(controller.snapshot().status, "waiting");
    assert.deepEqual(controller.snapshot().suggestions, []);
});

test("manual regeneration remains available with automatic suggestions disabled", async () => {
    const { controller, sent } = setup();
    controller.setEnabled(false);
    await finish(controller);
    assert.equal(controller.snapshot().canRegenerate, true);
    await controller.regenerate({ revision: controller.snapshot().revision });
    assert.equal(controller.snapshot().status, "ready");
    assert.equal(controller.snapshot().enabled, false);
    assert.deepEqual(sent, []);
});

test("a new completed turn never reuses cached context from the previous turn", async () => {
    let content = "Old goal";
    const contexts = [];
    const { controller } = setup({
        readContext: async () => [user(content), answer()],
        generate: async (context) => { contexts.push(context); return output; },
    });
    await finish(controller);
    content = "New goal";
    controller.invalidate();
    await finish(controller);
    assert.equal(contexts[1][0].content, "New goal");
});

test("edited prompts are validated before sending and are submitted verbatim once", async () => {
    const { controller, sent } = setup();
    await finish(controller);
    const state = controller.snapshot();
    const input = { id: state.suggestions[0].id, revision: state.revision };
    for (const prompt of ["", "   ", "x".repeat(1501), null, 123]) {
        await assert.rejects(controller.select({ ...input, prompt }), /1 to 1500/);
    }
    assert.deepEqual(sent, []);
    const prompt = "  Compare only these options.\nKeep this as a plan.  ";
    await controller.select({ ...input, prompt });
    await assert.rejects(controller.select({ ...input, prompt }), /no longer current/);
    assert.deepEqual(sent, [prompt]);
});

test("disable cancels in-flight work and re-enabling waits for a new completed turn", async () => {
    const { controller } = setup();
    controller.setEnabled(false);
    await finish(controller);
    assert.equal(controller.snapshot().status, "disabled");
    controller.setEnabled(true);
    await controller.observe(idle);
    assert.equal(controller.snapshot().status, "waiting");
    await controller.observe(user("Continue planning."));
    await finish(controller);
    assert.equal(controller.snapshot().status, "ready");
});

test("empty results are valid and malformed results surface errors without fallback cards", async () => {
    const empty = setup({ generate: async () => ({ suggestions: [] }) });
    await finish(empty.controller);
    assert.equal(empty.controller.snapshot().status, "empty");
    const bad = setup({ generate: async () => ({ suggestions: [{ label: "", prompt: "Do work" }] }) });
    await finish(bad.controller);
    assert.equal(bad.controller.snapshot().status, "error");
    assert.equal(bad.notices.length, 1);
    assert.deepEqual(bad.controller.snapshot().suggestions, []);
});

test("late history reads do not start a generator after a new turn", async () => {
    const history = deferred();
    let calls = 0;
    const { controller } = setup({
        readContext: () => history.promise,
        generate: async () => { calls++; return output; },
    });
    const pending = finish(controller);
    controller.invalidate();
    history.resolve([user(), answer()]);
    await pending;
    assert.equal(calls, 0);
});

test("panel opening failure preserves ready suggestions and reports a useful error", async () => {
    const { controller, notices } = setup({ onReady: async () => { throw new Error("no renderer"); } });
    await finish(controller);
    assert.equal(controller.snapshot().status, "ready");
    assert.match(notices[0], /next-prompts open/);
});

test("context excludes hidden/tool/child messages and bounds model input", () => {
    const events = [
        user("Discuss the architecture.", { transformedContent: "HIDDEN ENRICHMENT" }),
        { ...answer("CHILD"), agentId: "child" },
        answer("TOOL", { toolRequests: [{ name: "test" }] }),
        user("SYSTEM", { source: "system" }),
        user("CONTINUE", { isAutopilotContinuation: true }),
        answer("COMMENTARY", { phase: "commentary" }),
        answer("Here are the architecture options.", { phase: "final_answer" }),
    ];
    assert.deepEqual(conversationContext(events), [
        { role: "user", content: "Discuss the architecture." },
        { role: "assistant", content: "Here are the architecture options." },
    ]);
    const large = [];
    for (let i = 0; i < 10; i++) large.push(user("u".repeat(20000)), answer("a".repeat(20000)));
    const context = conversationContext(large);
    assert.ok(context.length <= 8);
    assert.ok(context.reduce((sum, item) => sum + item.content.length, 0) <= 24000);
    assert.match(context.at(-1).content, /truncated/);
    assert.throws(() => conversationContext([user()]), /No completed/);
});

test("rejects duplicate, excessive, oversized or non-object model suggestions", () => {
    for (const result of [
        [], null, { suggestions: Array(4).fill(output.suggestions[0]) },
        { suggestions: [output.suggestions[0], output.suggestions[0]] },
        { suggestions: [{ label: "Label", prompt: "x".repeat(1501) }] },
        { suggestions: [], extra: true },
    ]) assert.throws(() => parseSuggestions(result));
});

test("pages past long tool-heavy turns to retrieve the actual originating request", async () => {
    const events = [
        user("Implement the suggestions extension.", { messageId: "request" }),
        ...Array.from({ length: 75 }, () => answer("", { toolRequests: [{ name: "inspect" }] })),
        answer("The extension is installed.", { phase: "final_answer", originatingMessageId: "request" }),
    ];
    let calls = 0;
    const read = async (input) => {
        calls++;
        const end = input.cursor === undefined ? events.length : Number(input.cursor);
        const start = Math.max(0, end - input.max);
        return { events: events.slice(start, end), cursor: String(start), hasMore: start > 0, cursorStatus: "ok" };
    };
    assert.throws(() => conversationContext(events.slice(-30)), /No completed/);
    const messages = await readConversationEvents(read);
    assert.equal(calls, 3);
    assert.deepEqual(conversationContext(messages), [
        { role: "user", content: "Implement the suggestions extension." },
        { role: "assistant", content: "The extension is installed." },
    ]);
});

test("follows continuation metadata even when a page is short and stops once context is sufficient", async () => {
    const exchanges = Array.from({ length: 4 }, (_, index) => [
        user(`Request ${index}`, { messageId: `request-${index}` }),
        answer(`Answer ${index}`, { originatingMessageId: `request-${index}` }),
    ]).flat();
    let calls = 0;
    const messages = await readConversationEvents(async (input) => {
        calls++;
        if (input.cursor === undefined) return {
            events: exchanges.slice(-1), cursor: "older", hasMore: true, cursorStatus: "ok",
        };
        assert.equal(input.cursor, "older");
        return { events: exchanges.slice(0, -1), cursor: "oldest", hasMore: true, cursorStatus: "ok" };
    });
    assert.equal(calls, 2);
    assert.equal(messages.length, 8);
});

test("context paging honors cancellation and reports expired cursors rather than mixing history", async () => {
    const abort = new AbortController();
    await assert.rejects(readConversationEvents(async () => {
        abort.abort();
        return { events: [], cursor: "next", hasMore: true, cursorStatus: "ok" };
    }, abort.signal), { name: "AbortError" });
    await assert.rejects(readConversationEvents(async () => ({
        events: [], cursor: "expired", hasMore: true, cursorStatus: "expired",
    })), /history changed/);
});

test("long multi-message answers preserve their originating request within the size limits", () => {
    const events = [
        user("Original goal: implement suggestions.", { messageId: "original" }),
        ...Array.from({ length: 12 }, () => answer("a".repeat(12000), {
            phase: "final_answer", originatingMessageId: "original",
        })),
    ];
    const context = conversationContext(events);
    assert.equal(context[0].role, "user");
    assert.equal(context[0].content, "Original goal: implement suggestions.");
    assert.equal(context.at(-1).role, "assistant");
    assert.ok(context.length <= 8);
    assert.ok(context.reduce((sum, message) => sum + message.content.length, 0) <= 24000);
});
