const token = new URL(location.href).searchParams.get("token");
const status = document.querySelector("#status");
const cards = document.querySelector("#suggestions");
const error = document.querySelector("#error");
const enabled = document.querySelector("#enabled");
const regenerate = document.querySelector("#regenerate");
const moreIdeas = document.querySelector("#more-ideas");
let revision = -1;
let latestState;
let pending = false;
let connected = false;
let connectionError = false;

async function request(path, body) {
    const response = await fetch(path, {
        method: body === undefined ? "GET" : "POST",
        headers: { "x-suggestions-token": token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(45000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
}

function showError(message) {
    error.textContent = message;
    error.hidden = false;
}

function syncControls() {
    regenerate.textContent = latestState?.status === "error" && latestState.canRegenerate ? "Retry" : "Regenerate";
    regenerate.disabled = pending || !connected || !latestState?.canRegenerate;
    moreIdeas.disabled = pending || !connected || !latestState?.canAddMore;
    moreIdeas.title = latestState?.suggestions.length >= 6 ? "Six-card limit reached. Regenerate to start a new set." :
        "Append distinct suggestions without replacing existing cards (up to six).";
    enabled.disabled = pending || !connected;
    for (const control of cards.querySelectorAll("button, textarea")) {
        control.disabled = pending || !connected || !["ready", "error"].includes(latestState?.status);
    }
}

async function act(path, body) {
    if (pending) return;
    pending = true;
    syncControls();
    error.hidden = true;
    try {
        const result = await request(path, body);
        if (Number.isInteger(result.revision)) render(result);
    } catch (failure) { showError(failure.message); }
    finally {
        pending = false;
        await refresh();
        syncControls();
    }
}

function render(state, force = false) {
    if (state.revision < revision) return;
    latestState = state;
    enabled.checked = state.enabled;
    if (state.revision === revision && !force) {
        syncControls();
        return;
    }
    revision = state.revision;
    status.textContent = state.message;
    const retained = new Set(state.suggestions.map((suggestion) => suggestion.id));
    const existingCards = new Map([...cards.children].map((card) => [card.dataset.suggestionId, card]));
    for (const [id, card] of existingCards) {
        if (!retained.has(id)) card.remove();
    }
    for (const suggestion of state.suggestions) {
        if (existingCards.has(suggestion.id)) continue;
        const card = document.createElement("article");
        card.className = "card";
        card.dataset.suggestionId = suggestion.id;
        const button = document.createElement("button");
        button.className = "card-send";
        button.type = "button";
        const title = document.createElement("strong");
        title.textContent = suggestion.label;
        const prompt = document.createElement("span");
        prompt.className = "prompt";
        prompt.textContent = suggestion.prompt;
        const send = document.createElement("span");
        send.className = "send";
        send.textContent = "Send";
        button.append(title, prompt, send);
        const input = () => ({ id: suggestion.id, revision: latestState.revision });
        button.addEventListener("click", () => { void act("/api/select", input()); });
        const actions = document.createElement("div");
        actions.className = "card-actions";
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "secondary";
        edit.textContent = "Edit";
        edit.setAttribute("aria-label", "Edit & send");
        const copy = document.createElement("button");
        copy.type = "button";
        copy.className = "secondary";
        copy.textContent = "Copy";
        copy.setAttribute("aria-label", `Copy prompt: ${suggestion.label}`);
        const copyResult = document.createElement("span");
        copyResult.className = "copy-result";
        copyResult.setAttribute("role", "status");
        copy.addEventListener("click", async (event) => {
            event.stopPropagation();
            copyResult.textContent = "";
            try {
                await navigator.clipboard.writeText(suggestion.prompt);
                copyResult.textContent = "Copied.";
            } catch (failure) {
                showError(`Could not copy: ${failure.message}. Select the prompt text to copy manually.`);
            }
        });
        actions.append(edit, copy, copyResult);
        const form = document.createElement("form");
        form.className = "editor";
        form.hidden = true;
        const label = document.createElement("label");
        label.textContent = "Edit prompt";
        const textarea = document.createElement("textarea");
        textarea.value = suggestion.prompt;
        textarea.maxLength = 1500;
        textarea.required = true;
        textarea.rows = 6;
        label.append(textarea);
        const note = document.createElement("p");
        note.className = "editor-note";
        note.textContent = "1,500 characters max.";
        const editorActions = document.createElement("div");
        editorActions.className = "editor-actions";
        const submit = document.createElement("button");
        submit.type = "submit";
        submit.className = "primary";
        submit.textContent = "Send";
        submit.setAttribute("aria-label", "Send edited prompt");
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.className = "secondary";
        cancel.textContent = "Cancel";
        editorActions.append(submit, cancel);
        form.append(label, note, editorActions);
        edit.addEventListener("click", () => {
            button.hidden = true;
            actions.hidden = true;
            form.hidden = false;
            textarea.focus();
        });
        cancel.addEventListener("click", () => {
            textarea.value = suggestion.prompt;
            form.hidden = true;
            button.hidden = false;
            actions.hidden = false;
            edit.focus();
        });
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            if (form.reportValidity()) void act("/api/select", { ...input(), prompt: textarea.value });
        });
        card.append(button, actions, form);
        cards.append(card);
    }
    syncControls();
}

enabled.addEventListener("change", () => {
    void act("/api/enabled", { enabled: enabled.checked });
});
regenerate.addEventListener("click", () => {
    if (latestState) void act("/api/regenerate", { revision: latestState.revision });
});
moreIdeas.addEventListener("click", () => {
    if (latestState) void act("/api/more", { revision: latestState.revision });
});

async function refresh() {
    try {
        const state = await request("/api/state");
        const reconnected = !connected;
        connected = true;
        if (connectionError) {
            error.hidden = true;
            connectionError = false;
        }
        render(state, reconnected);
    } catch (failure) {
        connected = false;
        connectionError = true;
        syncControls();
        showError(`Connection unavailable: ${failure.message}`);
    }
}

async function poll() {
    await refresh();
    setTimeout(poll, 1200);
}
void poll();
