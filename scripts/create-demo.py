"""Build a narrated walkthrough from the actual canvas and synthetic fixtures."""

import argparse
import asyncio
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import wave

import edge_tts
import imageio_ffmpeg
from PIL import Image, ImageDraw, ImageFont
from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
VOICE = "en-US-AndrewMultilingualNeural"
WIDTH, HEIGHT, FPS = 1920, 1080, 10
SCENES = [
    {
        "title": "Install and enable",
        "body": "A separate plugin for the GitHub Copilot desktop app.",
        "text": "Install Next prompt suggestions with the two commands shown here. Enable the plugin in the Copilot desktop app, then reload your session.",
        "images": [],
    },
    {
        "title": "Finish an answer",
        "body": "Example one: plan an API caching strategy, without changing code.",
        "quote": "Plan a caching strategy for this API. Don't edit files yet.",
        "text": "Ask Copilot a normal question. After a completed answer, the canvas offers useful follow-ups. These caching suggestions preserve the planning-only boundary.",
        "images": ["initial"],
    },
    {
        "title": "Ask for more ideas",
        "body": "Append alternatives. Keep your existing cards. Stop at six.",
        "text": "More ideas appends alternatives without replacing existing cards, up to six. It uses a separate suggestion model and never reruns the main agent.",
        "images": ["more"],
    },
    {
        "title": "Copy without sending",
        "body": "Copy the exact prompt for later. No generation. No submission.",
        "text": "Copy puts the exact prompt on your clipboard without sending it.",
        "images": ["copy"],
    },
    {
        "title": "Edit, then send",
        "body": "Adjust the prompt first. Sending is always an explicit choice.",
        "text": "Edit and send lets you refine a card first. Only clicking Send submits your edited prompt to this same conversation.",
        "images": ["edit", "sent"],
    },
    {
        "title": "Try another direction",
        "body": "Example two: investigate a login bug. Regenerate replaces the set.",
        "quote": "Help me plan a fix for a login bug. Don't change code yet.",
        "text": "Here is a login-bug planning example. Regenerate replaces the cards for the completed answer. It does not rerun Copilot.",
        "images": ["login", "regenerated"],
    },
    {
        "title": "Stay in control",
        "body": "Zero suggestions can be right. Generation consumes model usage. Normal permissions still apply.",
        "text": "Zero suggestions is valid when no useful follow-up remains. Suggestions never send themselves, and normal permissions still apply.",
        "images": ["empty"],
    },
]


def font(size, mono=False):
    windows = Path(os.environ.get("WINDIR", "C:\\Windows")) / "Fonts"
    candidates = [windows / ("consola.ttf" if mono else "segoeui.ttf"),
                  "DejaVuSansMono.ttf" if mono else "DejaVuSans.ttf"]
    for candidate in candidates:
        try:
            return ImageFont.truetype(str(candidate), size)
        except OSError:
            continue
    raise RuntimeError("Install a readable Segoe UI or DejaVu font before rendering.")


def wrapped(draw, text, selected_font, width):
    lines, line = [], ""
    for word in text.split():
        candidate = f"{line} {word}".strip()
        if line and draw.textlength(candidate, font=selected_font) > width:
            lines.append(line)
            line = word
        else:
            line = candidate
    return lines + ([line] if line else [])


def text_block(draw, text, position, size, width, color, spacing=12):
    selected_font = font(size)
    x, y = position
    for line in wrapped(draw, text, selected_font, width):
        draw.text((x, y), line, font=selected_font, fill=color)
        y += size + spacing
    return y


def capture(work, channel):
    server = subprocess.Popen(
        ["node", str(ROOT / "scripts" / "demo-server.mjs")],
        cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        line = server.stdout.readline()
        if not line:
            raise RuntimeError(f"Demo server failed: {server.stderr.read()}")
        fixture = json.loads(line)
        if fixture.get("event") != "ready":
            raise RuntimeError(f"Unexpected fixture startup: {line}")
        captures = {}
        with sync_playwright() as playwright:
            options = {"headless": True}
            if channel != "chromium":
                options["channel"] = channel
            browser = playwright.chromium.launch(**options)
            try:
                page = browser.new_page(viewport={"width": 840, "height": 850},
                                        color_scheme="light", reduced_motion="reduce")
                errors, posts = [], []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.on("request", lambda request: posts.append(request.url.split("/api/")[-1])
                        if request.method == "POST" else None)

                def shot(name):
                    path = work / f"{name}.png"
                    page.screenshot(path=str(path), animations="disabled")
                    captures[name] = path

                page.goto(fixture["urls"]["cache"])
                page.wait_for_function("() => document.querySelectorAll('.card').length === 3")
                shot("initial")
                page.evaluate("window.originalCards = [...document.querySelectorAll('.card')]")
                page.get_by_role("button", name="More ideas", exact=True).click()
                page.wait_for_function(
                    "() => document.querySelectorAll('.card').length === 6 && !document.querySelector('#regenerate').disabled")
                assert page.get_by_role("button", name="More ideas", exact=True).is_disabled()
                assert page.evaluate("window.originalCards.every((c,i) => document.querySelectorAll('.card')[i] === c)")
                shot("more")
                page.evaluate("""Object.defineProperty(navigator, 'clipboard', {
                    configurable: true, value: {writeText: async text => {window.copiedPrompt = text;}}
                })""")
                first = page.locator(".card").first
                first.get_by_role("button", name="Copy prompt: Compare cache options", exact=True).click()
                page.wait_for_function("() => document.querySelector('.copy-result').textContent === 'Copied.'")
                assert page.evaluate("window.copiedPrompt === document.querySelector('.prompt').textContent")
                assert posts == ["more"]
                shot("copy")
                first.get_by_role("button", name="Edit & send", exact=True).click()
                edited = "Compare these cache options for a single-instance API. Keep this planning-only; do not edit files."
                first.locator("textarea").fill(edited)
                shot("edit")
                first.get_by_role("button", name="Send edited prompt", exact=True).click()
                page.wait_for_function(
                    "() => document.querySelectorAll('.card').length === 0 && document.querySelector('#status').textContent.includes('Prompt submitted')")
                shot("sent")
                page.goto(fixture["urls"]["login"])
                page.wait_for_function("() => document.querySelectorAll('.card').length === 3")
                shot("login")
                page.get_by_role("button", name="Regenerate", exact=True).click()
                page.wait_for_function(
                    "() => document.querySelectorAll('.card').length === 2 && !document.querySelector('#regenerate').disabled")
                shot("regenerated")
                page.get_by_role("button", name="Regenerate", exact=True).click()
                page.wait_for_function(
                    "() => document.querySelectorAll('.card').length === 0 && document.querySelector('#status').textContent.includes('No useful follow-up')")
                shot("empty")
                assert posts == ["more", "select", "regenerate", "regenerate"], posts
                assert not errors, errors
            finally:
                browser.close()
        images = ROOT / "docs" / "images"
        images.mkdir(parents=True, exist_ok=True)
        shutil.copy2(captures["initial"], images / "next-prompt-suggestions.png")
        print("Canvas interactions verified; no real prompt submitted.", flush=True)
        return captures
    finally:
        if server.poll() is None:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
                print("Demo fixture required forced termination.", file=sys.stderr)


async def synthesize(work, ffmpeg):
    voices = await edge_tts.list_voices()
    if not any(item["ShortName"] == VOICE for item in voices):
        raise RuntimeError(f"Required voice is unavailable: {VOICE}")
    pcm_parts, timings, cues = [], [], []
    elapsed = 0.0
    for index, scene in enumerate(SCENES):
        path = work / f"narration-{index}.mp3"
        boundaries = []
        communication = edge_tts.Communicate(scene["text"], VOICE, rate="+8%",
                                             boundary="SentenceBoundary")
        with path.open("wb") as stream:
            async for chunk in communication.stream():
                if chunk["type"] == "audio":
                    stream.write(chunk["data"])
                elif chunk["type"] == "SentenceBoundary":
                    boundaries.append((chunk["offset"] / 10_000_000,
                                       (chunk["offset"] + chunk["duration"]) / 10_000_000,
                                       chunk["text"]))
        pcm = subprocess.check_output(
            [ffmpeg, "-v", "error", "-i", str(path), "-f", "s16le", "-ac", "1", "-ar", "24000", "-"])
        duration = len(pcm) / 48000
        if not boundaries or duration <= 0:
            raise RuntimeError(f"Narration or caption timing missing for scene {index + 1}")
        for start, end, text in boundaries:
            cues.append((elapsed + start, min(elapsed + end, elapsed + duration), text))
        timings.append((elapsed, elapsed + duration + 0.35))
        pcm_parts.extend([pcm, b"\x00" * 16800])
        elapsed += duration + 0.35
        print(f"Narration {index + 1}/{len(SCENES)}: {duration:.2f}s ({VOICE})", flush=True)
    audio = work / "narration.wav"
    with wave.open(str(audio), "wb") as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(24000)
        stream.writeframes(b"".join(pcm_parts))
    return audio, timings, cues, elapsed


def scene_frame(index, capture_path=None):
    scene = SCENES[index]
    image = Image.new("RGB", (WIDTH, HEIGHT), "#101827")
    draw = ImageDraw.Draw(image)
    draw.text((80, 45), "NEXT PROMPT SUGGESTIONS", font=font(27), fill="#a5d6ff")
    draw.text((WIDTH - 290, 48), f"{index + 1:02d} / {len(SCENES):02d}", font=font(24, mono=True), fill="#94a3b8")
    if index == 0:
        text_block(draw, scene["title"], (80, 165), 70, 1700, "#ffffff")
        text_block(draw, scene["body"], (84, 265), 32, 1700, "#cbd5e1")
        commands = [
            "copilot plugin marketplace add sidanmor/copilot-next-prompt-suggestions",
            "copilot plugin install next-prompt-suggestions@sidanmor-next-prompt-suggestions",
        ]
        for offset, command in enumerate(commands):
            y = 405 + 145 * offset
            draw.rounded_rectangle((80, y - 25, 1840, y + 85), radius=18, fill="#1e293b")
            draw.text((110, y), command, font=font(27, mono=True), fill="#86efac")
        text_block(draw, "Enable the plugin in Customize, then reload your local Copilot session.",
                   (85, 745), 33, 1660, "#e2e8f0")
    else:
        y = text_block(draw, scene["title"], (80, 175), 58, 700, "#ffffff")
        y = text_block(draw, scene["body"], (84, y + 35), 32, 650, "#cbd5e1")
        if scene.get("quote"):
            draw.text((85, y + 55), "ILLUSTRATIVE USER REQUEST", font=font(20), fill="#93c5fd")
            text_block(draw, scene["quote"], (85, y + 95), 28, 640, "#e2e8f0")
        draw.rounded_rectangle((825, 125, 1855, 930), radius=22, fill="#ffffff")
        capture_image = Image.open(capture_path).convert("RGB")
        capture_image.thumbnail((1010, 785), Image.Resampling.LANCZOS)
        x = 840 + (1000 - capture_image.width) // 2
        y = 135 + (785 - capture_image.height) // 2
        image.paste(capture_image, (x, y))
    draw.text((85, 925), "Actual canvas renderer | Demo data | Sending is simulated",
              font=font(21), fill="#94a3b8")
    return image


def timestamp(seconds):
    milliseconds = round(seconds * 1000)
    hours, milliseconds = divmod(milliseconds, 3600000)
    minutes, milliseconds = divmod(milliseconds, 60000)
    whole, milliseconds = divmod(milliseconds, 1000)
    return f"{hours:02}:{minutes:02}:{whole:02}.{milliseconds:03}"


def encode(work, ffmpeg, captures, audio, timings, cues, duration):
    output = ROOT / "docs" / "videos"
    output.mkdir(parents=True, exist_ok=True)
    video = output / "next-prompt-suggestions-demo.mp4"
    caption_file = output / "next-prompt-suggestions-demo.en.vtt"
    caption_file.write_text("WEBVTT\n\n" + "\n\n".join(
        f"{timestamp(start)} --> {timestamp(end)}\n{text}" for start, end, text in cues) + "\n",
        encoding="utf-8")
    frames = {}
    for index, scene in enumerate(SCENES):
        for name in scene["images"] or [None]:
            frames[index, name] = scene_frame(index, captures.get(name))
    command = [
        ffmpeg, "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{WIDTH}x{HEIGHT}", "-r", str(FPS), "-i", "pipe:0",
        "-i", str(audio), "-c:v", "libx264", "-preset", "fast", "-crf", "22",
        "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
        "-movflags", "+faststart", "-shortest", str(video),
    ]
    encoder = subprocess.Popen(command, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    cached_key, cached_bytes = None, None
    try:
        for frame_number in range(math.ceil(duration * FPS)):
            moment = frame_number / FPS
            index = next((i for i, (_, end) in enumerate(timings) if moment < end), len(SCENES) - 1)
            start, end = timings[index]
            names = SCENES[index]["images"]
            progress = (moment - start) / (end - start)
            name = names[-1 if progress >= 0.6 else 0] if names else None
            caption = next((text for begin, finish, text in cues if begin <= moment < finish), "")
            key = index, name, caption
            if key != cached_key:
                image = frames[index, name].copy()
                draw = ImageDraw.Draw(image)
                draw.rectangle((0, 972, WIDTH, HEIGHT), fill="#080d16")
                text_block(draw, caption, (85, 987), 29, 1750, "#ffffff", spacing=5)
                cached_bytes = image.tobytes()
                cached_key = key
            encoder.stdin.write(cached_bytes)
        encoder.stdin.close()
        encoder.stdin = None
        _, errors = encoder.communicate()
        if encoder.returncode:
            raise RuntimeError(errors.decode("utf-8", errors="replace"))
    finally:
        if encoder.poll() is None:
            encoder.kill()
            encoder.wait()
    print(json.dumps({"video": str(video), "seconds": duration, "voice": VOICE,
                      "captions": str(caption_file), "resolution": [WIDTH, HEIGHT]}), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work-dir", type=Path, required=True)
    parser.add_argument("--browser-channel", default="msedge")
    args = parser.parse_args()
    work = args.work_dir.resolve()
    if work == ROOT or ROOT in work.parents:
        raise ValueError("Keep the media work directory outside the repository.")
    work.mkdir(parents=True, exist_ok=True)
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    captures = capture(work, args.browser_channel)
    audio, timings, cues, duration = asyncio.run(synthesize(work, ffmpeg))
    encode(work, ffmpeg, captures, audio, timings, cues, duration)


if __name__ == "__main__":
    main()
