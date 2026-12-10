# Next prompt suggestions for GitHub Copilot

Useful next steps, after Copilot finishes answering. This plugin adds a canvas
with contextual prompt cards you can **send**, **edit**, or **copy**. Nothing is
sent until you explicitly choose to send it.

This is a separate plugin from [Prompt Enricher](https://github.com/sidanmor/copilot-prompt-enricher).
The enricher improves what you submit; this plugin suggests what you might ask
**next**. They can be used together.

![Next prompt suggestions canvas showing contextual follow-up cards and the More ideas control](docs/images/next-prompt-suggestions.png)

## Watch the usage video

https://github.com/user-attachments/assets/fa0a0f9d-974e-4b9f-b707-c3a93b1fa28d

**56-second walkthrough with Andrew narration and English captions.**
[Watch or download the narrated walkthrough](docs/videos/next-prompt-suggestions-demo.mp4).
[English captions](docs/videos/next-prompt-suggestions-demo.en.vtt).

The demo shows installation, completed-answer suggestions, More ideas, Copy,
Edit & send, and Regenerate. Narration uses Andrew
(`en-US-AndrewMultilingualNeural`). Recorded views use the actual canvas renderer
with illustrative conversations and a simulated send handler, not private
session history or a live timed model response. Real wording and timing vary.

## Requirements

- The **GitHub Copilot desktop app** with SDK extensions, completion events,
  `session.send`, and extension canvas support enabled. A standalone terminal CLI
  has no desktop side panel. VS Code Copilot Chat and remote/cloud sessions are
  not supported by this implementation.
- A separately installed and signed-in [Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started),
  available on `PATH`, plus an account with Copilot model access.
- Node.js 22 or newer for development checks. The app supplies the extension SDK;
  no npm dependencies need installing.

Installing a plugin does not override account permissions or organization policy.
The installed app/CLI must support the legacy plugin manifest's executable
`extensions` field; other plugin clients may not implement it.

## Install

In a terminal, add this repository's marketplace and install the plugin:

```sh
copilot plugin marketplace add sidanmor/copilot-next-prompt-suggestions
copilot plugin install next-prompt-suggestions@sidanmor-next-prompt-suggestions
```

In the desktop app, enable **next-prompt-suggestions** through **Customize** if
your app exposes plugin controls. Reload extensions or restart existing local
sessions so the completion observer is active.

**Already using the standalone extension?** Disable or move your old
`$COPILOT_HOME/extensions/next-prompt-suggestions` copy before enabling the plugin.
Do not run both: they register the same hook, command, tool, and canvas.
You do not need to disable Prompt Enricher.

## First use

1. Ask Copilot a normal question, such as:
   `Plan a caching strategy for this API. Don't edit files yet.`
2. Let the main agent finish its answer. The panel opens after the first result.
   To open it manually, run `/next-prompts open` inside the Copilot conversation.
3. Choose a card to send its exact prompt to **the same conversation**. Use
   **Edit & send** to adjust it first, or **Copy** to copy without sending.

Illustrative suggestions for that planning request might be:

| Card | Prompt |
| --- | --- |
| Compare cache options | Compare a bounded local cache with a shared cache for this API. Keep this as a plan; do not edit files. |
| Define cache boundaries | Help me decide what to cache, when to expire it, and how to invalidate stale entries. Do not implement yet. |
| Plan validation | Propose tests and measurements that would validate this caching strategy without implementing it yet. |

These are examples, not promised model output. A second example is planning a
login-bug investigation: useful follow-ups might ask for an evidence checklist
or regression-test plan without authorizing a code change.

## Canvas controls

| Control | What happens |
| --- | --- |
| Click a card | Send its exact prompt once, using the session's normal mode, hooks, and permissions. |
| Edit | Open an inline editor; Send submits exactly your edited text, up to 1,500 characters. Cancel keeps the original card. |
| Copy | Copy the original prompt without sending or generating anything. |
| More ideas | Request up to three additional ideas, keeping existing cards and drafts, with **six cards maximum**. |
| Regenerate / Retry | Replace the current set using the same completed exchange, or retry a failed generation. |
| Auto | Turn automatic generation on/off for this session. |

The compact panel keeps prompts and actions visible. Expand **About suggestions**
for usage information and help. The walkthrough video shows the original layout;
the same actions remain available.

More ideas asks the model for different next steps, not rewordings, and filters
normalized duplicate prompt text. Semantic uniqueness is model-guided, not a
guarantee. Empty results and errors preserve existing cards. At six cards the
button is disabled; Regenerate starts a new set.

**More ideas and Regenerate never send a prompt or rerun the main agent.**
They do make another isolated model call and consume Copilot usage. Controls
are disabled during main-agent work or generation. Copy and sending remain
separate, explicit actions.

Commands inside Copilot:

```text
/next-prompts open
/next-prompts on
/next-prompts off
/next-prompts status
```

Manual generation remains available after completion even when automatic
suggestions are off. Session settings and cards reset when extensions reload.
On restart, the plugin regenerates suggestions from the latest completed exchange
when the session is idle. It skips unfinished, aborted, and errored exchanges;
Autopilot recovery requires a recorded task completion. Recovery consumes an
isolated model call, just like normal suggestion generation, and never sends a prompt.
Closing the panel suppresses automatic reopening until reload; the open command
still works.

## Why are there sometimes no cards?

Returning **zero suggestions is intentional** when no useful next step remains;
the model is instructed not to invent busywork. Regenerate can request another
set. Suggestions appear only after a natural interactive/plan completion, or an
Autopilot `task_complete`, not while a turn is still running or after an abort.

A new prompt or renewed assistant activity clears old cards and cancels pending
results so a suggestion cannot silently belong to an outdated exchange.

If you see an error rather than an intentional empty result, check the panel
message, `/next-prompts status`, CLI sign-in and model access. If the CLI cannot
be found, add it to `PATH` or set `COPILOT_CLI_PATH` to its native executable or
npm `node_modules/@github/copilot/npm-loader.js` entry point, then restart.
Windows `.cmd` and `.bat` wrappers cannot be spawned directly by the SDK.

If a send cannot be confirmed, check the conversation before trying again.
Uncertain submissions are not retried automatically.

## How it works

```mermaid
flowchart LR
    Main["Main agent finishes"] --> Observer["Completion observer"]
    Observer --> Context["Bounded visible conversation"]
    Context --> Worker["Separate tool-free Copilot worker"]
    Worker <-->|Model call| Service["Copilot model service"]
    Worker --> Validate["Validate, deduplicate, discard stale results"]
    Validate --> Canvas["Loopback canvas: 0-3 initial cards"]
    Canvas -->|More ideas: append, max 6| Worker
    Canvas -->|User explicitly sends| Submit["Normal session.send"]
    Submit --> Main
```

The eager extension registers a completion observer, command, read-only status
tool, and canvas. It pages backward through the current session's visible history
to find the request associated with the final answer, even after long tool-heavy
turns. It passes at most **eight messages and 24,000 content characters** to the
worker, not files, tool results, hidden reasoning, or unrelated sessions.

The worker uses `auto`, no tools, no extensions or skills, no repository hooks
or custom-instruction discovery, and no cross-session retrieval. It cannot
perform the suggested work. Responses are validated; generations time out after
30 seconds. New activity aborts work and invalidates revisions. Submission
reserves the selected card before sending to prevent double clicks.

The renderer talks to a loopback-only server with a random access token,
host/origin checks, a restrictive content security policy, and text-only rendering.
Cards and completed context are in memory. Stable card IDs preserve edit drafts
when More ideas appends results.

## Privacy, usage, and limitations

- This is **not offline inference**. Bounded conversation text and, for More
  ideas, the existing suggestions are sent to Copilot's model service.
- Each automatic generation, More ideas, or Regenerate consumes additional
  model usage using the locally signed-in CLI account, which may differ from
  your app's selected repository account. Generation does not delay the main
  answer, but suggestions appear later.
- Worker runtime state can be retained under
  `$COPILOT_HOME/extension-data/next-prompt-suggestions/runtime`
  (`COPILOT_HOME` defaults to `~/.copilot`), outside the installed plugin.
  The plugin does not maintain a separate transcript archive.
- No analytics or third-party assets are loaded by the canvas. Never share its
  temporary token-bearing URL.
- Generated text can be imperfect. Review it before sending, especially when
  the preceding task has constraints. Sending retains normal permission checks.

## Update and uninstall

```sh
copilot plugin update next-prompt-suggestions@sidanmor-next-prompt-suggestions
copilot plugin uninstall next-prompt-suggestions@sidanmor-next-prompt-suggestions
```

Reload/restart existing sessions afterward. Uninstalling does not remove
separately stored CLI inference data. Direct repository installation may also
be supported by your CLI, but marketplace installation is recommended.

## Development

```sh
npm test
npm run check
copilot --plugin-dir . plugin list --json
```

Tests cover completion gating, cancellation, long-history paging, exact and
edited sends, stale revisions, duplicate clicks, More ideas deduplication/cap,
HTTP authentication, and portable worker runtime discovery. No SDK installation
is needed for these tests.

`scripts/demo-server.mjs` runs the real controller and renderer with synthetic
completed answers and a simulated send handler. It never joins Copilot or reads
real history. See [the demo guide](docs/demo.md) for recording instructions.

The root `plugin.json` intentionally uses Copilot's legacy plugin manifest so
`extensions` names executable extension directories. There is no lazy
`extension.json`: the completion observer must start eagerly.

Licensed under [MIT](LICENSE).
