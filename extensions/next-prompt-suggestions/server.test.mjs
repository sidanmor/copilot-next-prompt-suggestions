import test from "node:test";
import assert from "node:assert/strict";
import { SuggestionController } from "./suggestions.mjs";
import { startSuggestionServer } from "./server.mjs";

async function fixture(t) {
    const sent = [];
    const controller = new SuggestionController({
        sessionId: "conversation",
        readContext: async () => [
            { type: "user.message", data: { content: "Plan the feature." } },
            { type: "assistant.message", data: { content: "Choose an approach." } },
        ],
        generate: async () => ({ suggestions: [{ label: "<script>not html</script>", prompt: "Compare the approaches." }] }),
        send: async (prompt) => { sent.push(prompt); return "message-id"; },
        notify: async () => {},
    });
    await controller.complete();
    const server = await startSuggestionServer({ controller });
    t.after(() => server.close());
    const url = new URL(server.url);
    const headers = { "x-suggestions-token": url.searchParams.get("token") };
    const post = (body, extra = {}) => ({
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", Origin: url.origin, ...extra },
        body: JSON.stringify(body),
    });
    return { controller, sent, url, headers, post };
}

test("loopback server authenticates state and rejects cross-origin submissions", async (t) => {
    const { url, headers, post, sent } = await fixture(t);
    assert.equal((await fetch(`${url.origin}/api/state`)).status, 403);
    assert.equal((await fetch(`${url.origin}/api/state`, { headers: { "x-suggestions-token": "0".repeat(64) } })).status, 403);
    const state = await (await fetch(`${url.origin}/api/state`, { headers })).json();
    assert.equal(state.sessionId, "conversation");
    const selected = { id: state.suggestions[0].id, revision: state.revision };
    assert.equal((await fetch(`${url.origin}/api/select`, post(selected, { Origin: "https://example.invalid" }))).status, 403);
    assert.equal((await fetch(`${url.origin}/api/select`, post(selected))).status, 200);
    assert.deepEqual(sent, ["Compare the approaches."]);
    assert.equal((await fetch(`${url.origin}/api/select`, post(selected))).status, 409);
});

test("validates request shape, body size, media type and malformed JSON", async (t) => {
    const { url, headers, post } = await fixture(t);
    const endpoint = `${url.origin}/api/select`;
    assert.equal((await fetch(endpoint, post({ id: 5, revision: "wrong" }))).status, 400);
    assert.equal((await fetch(endpoint, post(null))).status, 400);
    assert.equal((await fetch(endpoint, post({ text: "x".repeat(17000) }))).status, 413);
    assert.equal((await fetch(endpoint, { method: "POST", headers, body: "{}" })).status, 415);
    assert.equal((await fetch(endpoint, { ...post({}), body: "{" })).status, 400);
});

test("authenticated regeneration returns replacement cards without submitting anything", async (t) => {
    const { url, headers, post, sent } = await fixture(t);
    const state = await (await fetch(`${url.origin}/api/state`, { headers })).json();
    assert.equal((await fetch(`${url.origin}/api/regenerate`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision: state.revision }),
    })).status, 403);
    assert.equal((await fetch(`${url.origin}/api/regenerate`, post({}))).status, 400);
    const response = await fetch(`${url.origin}/api/regenerate`, post({ revision: state.revision }));
    assert.equal(response.status, 200);
    const next = await response.json();
    assert.equal(next.status, "ready");
    assert.notEqual(next.suggestions[0].id, state.suggestions[0].id);
    assert.equal((await fetch(`${url.origin}/api/regenerate`, post({ revision: state.revision }))).status, 409);
    assert.deepEqual(sent, []);
});

test("authenticated more ideas appends cards, validates revisions and enforces the six-card cap without sending", async (t) => {
    const { controller, url, post, sent } = await fixture(t);
    const endpoint = `${url.origin}/api/more`;
    const original = controller.snapshot();
    const input = { revision: original.revision };
    assert.equal((await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    })).status, 403);
    assert.equal((await fetch(endpoint, post(input, { Origin: "https://example.invalid" }))).status, 403);
    for (const body of [{}, { revision: "wrong" }]) {
        assert.equal((await fetch(endpoint, post(body))).status, 400);
    }
    let ideas = 0;
    controller.generate = async () => ({ suggestions: Array.from({ length: 3 }, () => {
        ideas++;
        return { label: `Idea ${ideas}`, prompt: `Explore alternative ${ideas}.` };
    }) });
    for (const count of [4, 6]) {
        const previous = controller.snapshot();
        const response = await fetch(endpoint, post({ revision: previous.revision }));
        assert.equal(response.status, 200);
        const next = await response.json();
        assert.equal(next.suggestions.length, count);
        assert.deepEqual(next.suggestions.slice(0, previous.suggestions.length), previous.suggestions);
    }
    assert.equal(controller.snapshot().canAddMore, false);
    assert.equal((await fetch(endpoint, post(input))).status, 409);
    assert.equal((await fetch(endpoint, post({ revision: controller.snapshot().revision }))).status, 409);
    assert.deepEqual(sent, []);
});

test("edited Unicode prompts pass through the HTTP endpoint exactly, with length validation", async (t) => {
    const { controller, url, post, sent } = await fixture(t);
    const state = controller.snapshot();
    const input = { id: state.suggestions[0].id, revision: state.revision };
    for (const prompt of ["", " ".repeat(5), "x".repeat(1501)]) {
        assert.equal((await fetch(`${url.origin}/api/select`, post({ ...input, prompt }))).status, 400);
    }
    const prompt = "\u4e2d".repeat(1400);
    const response = await fetch(`${url.origin}/api/select`, post({ ...input, prompt }));
    assert.equal(response.status, 200);
    assert.deepEqual(sent, [prompt]);
});

test("serves protected canvas with CSP and allows session-local enable/disable", async (t) => {
    const { url, headers, post, controller } = await fixture(t);
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
    assert.match(await page.text(), /What comes next/);
    assert.equal((await fetch(`${url.origin}/api/enabled`, post({ enabled: false }))).status, 200);
    assert.equal(controller.snapshot().enabled, false);
    assert.equal((await fetch(`${url.origin}/api/enabled`, post({ enabled: "yes" }))).status, 400);
    const state = await fetch(`${url.origin}/api/state`, { headers });
    assert.equal(state.headers.get("cache-control"), "no-store");
});
