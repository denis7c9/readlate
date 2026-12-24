# Readlate

Local-first e-book reader for language learners. Import a PDF, read it in a
paged layout, click a word or drag across a phrase to get an instant
English→Russian translation and hear it read aloud by Gemini TTS (falls back to
the browser's own voice offline). Books and reading progress stay in
`localStorage`. For audiobooks you can also run Piper on your own computer.

**Live:** https://denis1011101.github.io/readlate/

**Make an audiobook on Linux** · [Start Piper](#local-audiobook-speech) ·
[Set up Ollama](#local-audiobook-translation) · [Save an MP3](#save-an-mp3-for-your-phone)

## Features

- PDF import (text extraction via PDF.js), library with reading progress; new PDFs store exact 1-indexed page offsets (`pageRanges`), and legacy books keep their original text with approximate page boundaries computed in memory
- Paged reading with adjustable font size; position is restored on reopen
- Click selects a word, dragging snaps the selection to whole words
- Translate / Listen tooltip powered by Gemini (`gemini-2.5-flash` and
  `gemini-2.5-flash-preview-tts`)
- Chunked audiobook generator (**Listen** button on every library card and in the reader toolbar):
  - Click a word in the reader and choose **Listen from here** to preview up to 20 PDF pages, beginning with the sentence on that page. Check **Start at the selected word** to skip a heading or other text merged into the sentence. Books without page boundaries use up to 20,000 characters. The tooltip's **Listen** still speaks only the selection.
  - In **By pages**, **Skip contents** can suggest a new starting page when the first 20 pages include an English or Russian contents heading and at least two dotted page references. The suggestion is local and optional. Check the preview before preparing audio. Use PDF page numbers here, since the reader's screen pages depend on font size and screen width.
  - Default mode: **Original → Translation** sentence-by-sentence (`EN1 → ~1s silence → RU1 → ~1s silence → EN2 → …`), plus **Translation only** and **Original only** (zero translation calls)
  - Uses Gemini for translation and speech by default. [Local Piper](#local-audiobook-speech) can read either Gemini translations or [local Ollama translations](#local-audiobook-translation).
  - Prepares one part (~250–400 words) first, then a single-concurrency queue with cross-tab lock, **Pause**, **Resume** after `429` / network / quota interruptions, and per-part IndexedDB caching (translations saved before TTS; voice changes reuse cached translation)
  - Handles both WAV and raw 16-bit PCM responses and encodes MP3 in the browser via a lazy-loaded Web Worker (`@breezystack/lamejs`, streamed into one encoder for merged exports)
  - Reading progress (`lingoreader_progress`), audio preparation progress, and listening playback position stay completely independent; deleting a book clears its IndexedDB audio cache, and **Delete audio** clears only the audio
- Light/dark theme following the system, with a manual override and a warm **Paper** theme shared by the library, reader and audiobook panel

## Design inspiration

The warm paper background and tactile controls in **Paper** were inspired by
[Slow Reader](https://slowreader.app/), an open-source reader for RSS and social
feeds. If you like this style, take a look at their
[visual design principles](https://github.com/hplush/slowreader#visual-language).

## Run locally

To use the hosted reader with local voices, skip to [Local audiobook speech](#local-audiobook-speech).
To run the web app itself, use Node.js 22.12 or newer. For Gemini features,
add `GEMINI_API_KEY=your-key` to `.env.local`. Piper with local Ollama
translation or original-only playback works without a key.

```sh
npm install
npm run dev
```

## Local audiobook speech

Run Piper on the same computer as the browser. It needs a POSIX shell and
Python with venv and pip (tested on Linux with Python 3.12).
The first run downloads [Piper](https://github.com/OHF-Voice/piper1-gpl)
and two [voices](https://huggingface.co/rhasspy/piper-voices) into the ignored
`.piper.local/` directory. They are separate downloads with their own licenses.

On Linux with a systemd user session, run `./scripts/readlate` from the
repository root. This opens the hosted reader, so you can skip Node.js
and npm for this setup. The launcher starts Piper in the background or
reuses a running service. It prints the installed voices and supported
local Ollama models. [Ollama](#local-audiobook-translation) runs separately
and is optional for **Original only**.

```sh
./scripts/readlate            # Open the hosted reader with xdg-open
./scripts/readlate --no-open  # Start without opening a browser
./scripts/readlate --stop     # Stop the launcher's Piper service
```

You can close the terminal after launch. **Keep the reader tab open while
preparing audio.** The tab manages the queue. Closing it leaves Piper
running but stops the queue. For a foreground Piper session, use
`npm run piper` and stop it with Ctrl+C.

### How the browser reaches your models

The hosted page runs in your browser. The address `127.0.0.1` points to the
device running that browser, so open Readlate on the computer with Piper.
Opening the same URL on your phone would look for Piper on the phone.

```text
Readlate tab → local service (127.0.0.1:8765)
               ├─ /voices      → list installed Piper voices
               ├─ /translate   → Ollama (127.0.0.1:11434) → translated text
               └─ /synthesize  → Piper → WAV audio
Readlate tab → save progress in IndexedDB and encode MP3 in the browser
```

With Piper and an Ollama model selected, audiobook translation and speech
run on your computer. Selecting **Gemini** for translation sends the
passage to Google even when Piper reads it. The separate word tooltip
still uses Gemini and browser speech. The web app loads scripts from CDNs.

### Prepare a sample

1. Open [Readlate](https://denis1011101.github.io/readlate/) or the local app at
   `http://localhost:3000` or `http://127.0.0.1:3000`. Keep using the same origin
   to access your existing books and audio.
2. Import a PDF and choose **Listen**. Under **By pages**, set **From page**
   to the first PDF page you want to hear, or use **Skip contents** when
   offered. To start mid-page, click a word in the reader and choose
   **Listen from here**. Check the preview.
3. Choose **Speech engine → Piper**, then **Check installed voices**.
   Allow local network access in the browser if prompted. The service listens
   only on `127.0.0.1:8765` and accepts the three origins above. Some browsers
   may block a hosted page from contacting loopback.
4. Choose **Original only** for speech without translation.
   For **Original → Translation** or **Translation only**, select a translation
   engine. The default **Gemini** receives the source text and requires the
   Free Tier configuration below. For local English-to-Russian playback,
   select Russian and an installed model such as **Ollama · Qwen3 8B**.
   The bilingual mode alternates the selected voices with one second of
   inserted silence. The default voices are English Lessac and Russian Irina.
5. Choose **Prepare first part** and listen to the sample. If Piper stops,
   run `./scripts/readlate --no-open` and click **Resume**. To diagnose a
   launcher failure, run `journalctl --user -u readlate-piper.service -n 40`.

To install more voices, stop the service and run, for example,
`npm run piper -- en_US-amy-medium ru_RU-dmitri-medium`. Check installed voices
again to refresh the lists. Choose an original voice that matches your book.
Translation voices are filtered by the selected target language.

## Local audiobook translation

Install [Ollama](https://ollama.com/) on the same computer as Piper. Run
`ollama list` to check your installed models. If the service is stopped,
run `ollama serve` in a separate terminal and leave that terminal open.
Readlate supports `qwen3:8b`, `qwen3:14b` and `gpt-oss:20b`. If needed,
install one with `ollama pull qwen3:8b`. The app never downloads a language
model automatically.

In **Listen**, select **Piper**, then **Original → Translation** or
**Translation only**. Under **Translation engine**, choose the installed
Ollama model. **Natural** aims for idiomatic language, **Literal** stays
close to the original wording, and **Literary** emphasizes tone and rhythm.
Check a short sample first. Local models can make translation mistakes.

Readlate sends up to eight sentences at a time through the local Piper
service to Ollama at `127.0.0.1:11434`. No Gemini key is needed for this
combination. Local failures stop the queue without a cloud fallback.
For example, a 19-sentence part translates in groups of 8, 8 and 3. If you
pause after the first 16 translations are saved, **Resume** starts with
sentence 17. A running Ollama request can take time to finish after pausing.
Changing the model or style starts a separate translation cache. Changing
voices reuses the translation.

## Save an MP3 for your phone

1. After the sample, choose **Prepare next** for one more part or
   **Prepare remaining** for the rest of the selected range. Use **Pause**
   before leaving and **Resume** when you return to the same book, browser
   profile and site address.
2. Under **Listen & download MP3**, use **Download part** for one part or
   **Download ready MP3** for one file containing consecutive ready parts
   from the start. For the entire range, wait for the counts to match.
   For example, **3/5** downloads the first three parts and **5/5** downloads
   all five.
3. Transfer the downloaded MP3 to your phone and play it offline in a music
   player. The phone needs neither Readlate nor the local models.

## Development checks

Use Node.js 22.12 or newer (CI uses Node.js 22), then run:

```sh
npm ci
npm run lint       # Oxlint: TypeScript and React Hooks rules
npm run typecheck  # TypeScript strict mode
npm test           # Vitest + React Testing Library, no API calls or secrets
npm run build
```

`npm run test:watch` runs tests during development. Tests cover theme preference
and listener cleanup, library/progress persistence, PDF text extraction, and
audio context lifecycle with mocked audio services. They do not
verify real browser pagination, audio playback, or live Gemini responses.

Pull requests run `.github/workflows/ci.yml` without repository secrets. Pushes
to `main` and manual deployments call the same checks before building and
publishing GitHub Pages. Failed checks prevent deployment. To also block merging
failing pull requests, make the CI check required in the repository branch rules.

## Project structure

- `App.tsx`: library/reader navigation, shared state, and audiobook modal host.
- `components/`: library, reader, selection tooltip, and `AudiobookPanel` UI.
- `hooks/useTheme.ts`: saved/system theme preference and document synchronization.
- `services/`: local book storage, PDF extraction (with exact `pageRanges`), languages, audio helpers, and Gemini tooltip calls.
- `services/audiobook/`: chunked free-tier audiobook pipeline (`config.ts`, `types.ts`, `textRanges.ts`, `chunker.ts`, `audioNormalize.ts`, `mp3EncoderCore.ts`, `mp3Worker.ts`, `mp3Export.ts`, `keys.ts`, `db.ts`, `tabLock.ts`, `geminiClient.ts`, `queue.ts`).
- `types.ts`: shared application types.

This structure is suitable for a small SPA. As the reader grows, pagination,
selection/translation, and audio lifecycle should move into separate hooks.
PDF.js and Tailwind are currently loaded from CDNs in `index.html`.

## Gemini key, Free Tier guard, and deployment

Pages deployment expects the repository Actions secret `GEMINI_API_KEY` and
Pages source set to **GitHub Actions**. Vite embeds this key in the published
JavaScript: it is readable by visitors, even though it is stored as a GitHub
secret. Keeping a shared key private requires an authenticated backend with
usage limits. A static-only alternative is letting each user supply their own
key instead of embedding the repository owner's key.

### Audiobook Free Tier confirmation (`READLATE_FREE_TIER_CONFIRMED`)

Gemini audiobook calls are gated behind an explicit build-time flag
`READLATE_FREE_TIER_CONFIRMED=true` (unset/false by default). Before enabling it:

1. Open [AI Studio API Keys](https://aistudio.google.com/apikey) and confirm the
   project owning `GEMINI_API_KEY` is on **Free Tier** with **no paid billing**
   attached (do not connect billing to a public static key).
2. Check [AI Studio Rate Limits](https://aistudio.google.com/rate-limit) for
   both `gemini-3.5-flash-lite` and `gemini-3.8-flash-lite-tts`.
3. Set the repository Actions variable (not secret) `READLATE_FREE_TIER_CONFIRMED`
   to `true` and re-run the Pages deploy.

When the flag is unset or the key is missing, users can still select ranges,
preview text/estimates, and play or download previously cached parts, while new
Gemini requests for audiobooks are blocked. On the Free Tier, Google may use submitted
text to improve products; the panel displays this notice before first launch.

### Known checks requiring live API / physical device

- Verify actual response format and `<short pause>` timing of
  `gemini-3.8-flash-lite-tts` on a single real Free Tier test part before
  preparing a large 20-page range. (If exact 1-second silence is needed between
  every sentence inside a part, choose **Exact 1s PCM pauses**, noting it uses
  `2 × sentences` TTS calls per part.)
- On a physical phone, verify downloading a merged MP3 from GitHub Pages,
  playing it in airplane mode with the screen off, and controlling playback
  from headphones.
