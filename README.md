# Stremio SyncSubs

A lightweight, local companion for the **Stremio desktop app** (Windows) that automatically synchronizes external subtitles you select in the player.

You keep choosing subtitles inside Stremio as usual. SyncSubs reads the subtitle you selected, measures its timing offset locally against the active video stream using [ffsubsync](https://github.com/smacke/ffsubsync) + FFmpeg, and applies the calculated delay directly to the player — without installing any addon, creating accounts, or modifying Stremio's files.

> **Disclaimer:** Stremio SyncSubs is a source-agnostic accessibility and subtitle-timing utility for the official Stremio desktop player. It does not bundle, search for, download, or promote any media content or third-party catalog services.

---

## Features

- **Works with any subtitle language** by default (or filter specific languages such as `pt-BR` / `en` / `es` in `companion.json`).
- **Source-agnostic media handling:** works with any HTTP(S) media stream or local file played in Stremio.
- **Fast re-syncing via speech caching (`.npz`):** switching between subtitle tracks on the same video aligns in **< 1 second** without re-decoding audio.
- **Fast progressive streaming alignment:** streams audio sequentially (`-seekable 0`) with stall detection and early-stop so even multi-GB 4K streams never hang waiting for full downloads.
- **Statistical confidence gating (Z-score + peak ratio):** zero-mean, overlap-normalized FFT cross-correlation evaluates alignment quality fairly across short episodes and long movies.
- **FPS drift detection:** checks standard framerate ratios (23.976 / 24 / 25 fps) at zero extra audio-decoding cost and alerts you in the player if the subtitle has a framerate mismatch.
- **Non-destructive & respectful of manual control:** never overwrites manual `+`/`-` delay adjustments made during analysis, cancels stale jobs on media/audio/subtitle changes, and leaves timing untouched when confidence is low.
- **Zero npm dependencies** and **100% local processing** (loopback-only debugging & lock ports).

---

## Requirements (Windows)

- **Stremio Desktop** (WebView2 shell / Stremio 5 or Stremio 4)
- **Node.js** `>= 22`
- **Python** `3.10+` (for the local `ffsubsync` virtual environment)
- **FFmpeg** (`ffmpeg` and `ffprobe` in `PATH`, or configured via `ffmpegDir` in `companion.json`)

---

## Quick Start

1. Clone this repository:
   ```powershell
   git clone https://github.com/klvnblst/stremio-syncsubs.git
   cd stremio-syncsubs
   ```

2. Run the setup script (creates a local Python `venv` in `tools/venv`, installs `ffsubsync`, detects FFmpeg & Stremio, writes `companion.json`, and creates a **Stremio SyncSubs** Desktop shortcut):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup.ps1
   ```
   *(Pass `-SkipShortcut` if you prefer launching via `npm start`.)*

3. Close any already-open Stremio window completely (including the system tray icon, if present).

4. Launch Stremio using the **Stremio SyncSubs** Desktop shortcut (or run `npm start`).

5. Play any video and choose an external subtitle track in the player. Wait for the on-screen toast:
   `SyncSubs: subtitle synced (-2.40 s) ✓`

Your original Stremio shortcut is untouched and continues launching Stremio without SyncSubs.

---

## Configuration

`scripts/setup.ps1` generates a local `companion.json` (ignored by Git) from [`companion.example.json`](companion.example.json):

```json
{
  "port": 11452,
  "lockPort": 11454,
  "stremio": "",
  "ffmpegDir": "",
  "python": "",
  "languages": [],
  "maxOffsetSeconds": 120,
  "sampleDurationSeconds": 600,
  "preferEmbeddedSubsForLocalFiles": false,
  "minZScore": 4.2,
  "minPeakRatio": 1.55,
  "minScore": 400,
  "minSpeechSeconds": 10,
  "wallBudgetSeconds": 22,
  "stallTimeoutSeconds": 3.5,
  "speechCacheMaxEntries": 25
}
```

| Option | Default | Description |
| --- | --- | --- |
| `port` | `11452` | Loopback Chrome DevTools Protocol (CDP) port used to attach to Stremio's WebView2 instance. |
| `lockPort` | `11454` | Loopback TCP port used as a single-instance lock. |
| `stremio` | `""` | Optional explicit path to the Stremio executable (auto-detected if empty). |
| `ffmpegDir` | `""` | Optional directory containing `ffmpeg` and `ffprobe` (uses system `PATH` if empty). |
| `python` | `""` | Optional path to Python with `ffsubsync` installed (auto-detects `tools/venv` if empty). |
| `languages` | `[]` | Empty array syncs **all** external subtitles. Restrict by listing language codes, e.g. `["pt", "por", "pob"]` or `["en", "eng"]`. |
| `maxOffsetSeconds` | `120` | Maximum allowed constant delay adjustment (`±seconds`). |
| `sampleDurationSeconds` | `600` | Maximum audio duration (seconds) streamed per alignment pass; stops early as soon as a high-confidence match is locked. |
| `preferEmbeddedSubsForLocalFiles` | `false` | Optional: for local files, extract embedded text subtitles instead of streaming audio VAD. Disabled by default so huge containers never trigger full-file scans. |
| `minZScore` | `4.2` | Minimum overlap-normalized correlation peak Z-score required to apply an offset. |
| `minPeakRatio` | `1.55` | Minimum ratio between the best correlation peak and the strongest runner-up peak outside `±2.5s`. |
| `minScore` | `400` | Minimum zero-mean correlation score floor. |
| `minSpeechSeconds` | `10` | Minimum detected reference speech (seconds) before trusting an alignment. |
| `wallBudgetSeconds` | `22` | Hard wall-clock limit (seconds) per alignment pass so buffering streams never hang. |
| `stallTimeoutSeconds` | `3.5` | Seconds to wait at the edge of a buffering HTTP stream before evaluating what is already buffered. |
| `speechCacheMaxEntries` | `25` | Maximum cached `.npz` speech vectors kept in `data/auto/speech/`. |

---

## How It Works

1. `src/companion.mjs` launches Stremio (when started with `--launch`) with `--remote-debugging-port=11452 --remote-debugging-address=127.0.0.1` scoped strictly to that process.
2. `src/cdp-client.mjs` connects over loopback CDP only to an authentic `web.stremio.com` / `app.stremio.com` page.
3. `src/player-bridge.mjs` injects a lightweight observer into the WebView to watch the active player's subtitle, audio track, and manual delay state (without patching Stremio files).
4. When you select an external subtitle, `src/sync-core.mjs` normalizes it to SRT, strips obvious non-dialogue tags/credits on a temporary copy, and invokes `src/aligner.py`.
5. `src/aligner.py` extracts or loads the cached speech activity vector, runs FFT cross-correlation to compute the offset, peak Z-score, and framerate-drift check, and returns structured JSON.
6. If the match is confident and you have not changed the track or adjusted the delay manually in the meantime, SyncSubs applies `extraSubtitlesDelay` directly in the player.

---

## Limitations

- **Constant offset only:** Stremio's native `extraSubtitlesDelay` shifts all cues by a fixed number of milliseconds. It cannot fix mid-video scene edits, ad-break cuts, or framerate mismatches (when FPS drift is detected, SyncSubs warns you to pick another subtitle variant).
- **WebView integration:** SyncSubs reads Stremio's player state through its WebView runtime; future Stremio UI updates may require bridge updates. If it cannot attach, it leaves your installation untouched.
- **Platform:** Setup scripts and launcher currently target Windows (the core Node + Python modules are cross-platform).

---

## Privacy & Security

- All audio analysis runs locally on your CPU.
- No telemetry, no external servers, no API keys, and no account credentials are used.
- Both the WebView debugging port (`127.0.0.1:11452`) and single-instance lock (`127.0.0.1:11454`) bind exclusively to loopback.
- Runtime state and caches live inside `data/auto/` (`status.json`, `offsets.json`, `speech/*.npz`), all excluded from Git.

---

## Development & Tests

```powershell
# Fast unit test suite
npm test

# Full suite including Python/ffsubsync aligner integration test
$env:SYNCSUBS_TEST_PYTHON = ".\tools\venv\Scripts\python.exe"
npm test
```

---

## Resumo em Português (PT-BR)

O **Stremio SyncSubs** é um utilitário local (licença MIT) para o **Stremio Desktop no Windows** que sincroniza automaticamente as legendas externas que você escolhe no player — sem addons, sem contas, sem chaves de API e sem alterar os arquivos do Stremio.

- **Instalação rápida:** rode `powershell -ExecutionPolicy Bypass -File scripts/setup.ps1`, feche o Stremio por completo e abra pelo atalho **Stremio SyncSubs** criado na Área de Trabalho.
- **Idiomas:** funciona com qualquer legenda externa por padrão. Para sincronizar apenas legendas em português, adicione `"languages": ["pt", "por", "pob"]` no seu `companion.json`.
- **Melhorias incluídas:** cache local de fala (`.npz`) para trocas de legenda em < 1s, streaming progressivo com parada antecipada (não trava em filmes 4K grandes), suporte a qualquer mídia reproduzida pelo Stremio (streams HTTP/HTTPS ou arquivos locais), filtro estatístico por Z-score + razão de pico e aviso automático quando há drift de FPS (ex.: 23.976 vs 25 fps).

---

## License

[MIT](LICENSE)
