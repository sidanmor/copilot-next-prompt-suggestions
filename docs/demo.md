# Reproducing the usage video

The demo uses the production canvas renderer, HTTP server and controller with
two explicitly illustrative completed exchanges. It never imports the Copilot
SDK, reads session history, calls a model or submits a real prompt. Sending is
simulated and logged to the terminal. The token-bearing loopback URLs are
temporary; do not publish them.

To explore the canvas safely:

```sh
node scripts/demo-server.mjs
```

Open one of the printed `urls` in your browser. The cache example starts with
three cards and More ideas adds three; the login example supports Regenerate
and then an intentional empty result. Stop the process with Ctrl+C; it also
exits after ten minutes.

## Narrated recording

The optional video build uses Python 3.12 with `edge-tts`, `Pillow`,
`imageio-ffmpeg`, and `playwright`. These are **not plugin dependencies**.
Install them only in your media-build environment:

```sh
python -m pip install edge-tts Pillow imageio-ffmpeg playwright
```

The script defaults to installed Microsoft Edge for browser capture. For
Playwright's bundled browser, install Chromium and pass
`--browser-channel chromium`:

```sh
python -m playwright install chromium
python scripts/create-demo.py --work-dir ../next-prompts-media-build --browser-channel chromium
```

On Windows with Edge installed:

```powershell
python scripts\create-demo.py --work-dir ..\next-prompts-media-build
```

The narration contains only the public instructional script in the builder.
Speech synthesis sends that script to Microsoft's online speech service through
`edge-tts`. It uses **en-US-AndrewMultilingualNeural** exclusively and fails if
that voice is unavailable; there is no voice substitution.

The build launches a bounded local fixture, captures actual UI interactions,
and produces a narrated H.264/AAC MP4 with burned-in English captions, a VTT
caption file and a screenshot under `docs/`. Installation is shown as
instructions, not falsely recorded as a successful installation into the
presenter's real app. UI captures use synthetic data, sending is simulated,
and model responses are fixtures rather than live inference.

The work directory holds intermediate captures and audio. Keep it outside the
repository and delete those specific generated files when no longer needed.
The builder terminates its own Node fixture even if recording fails.
