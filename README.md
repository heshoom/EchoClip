# EchoClip

Instant replay for audio on Windows.

EchoClip keeps the last few minutes of what your PC is playing in memory. Press a shortcut and the last 30 seconds (or however long you choose) are saved as a clip. It works like Medal or ShadowPlay, but for audio only.

![The EchoClip window with the captions panel open](docs/screenshots/captions.png)

## Features

- **Clip the past.** A global shortcut (`Ctrl+Shift+F8` by default) saves the last 1 second to 15 minutes of audio, from any app or game, even while EchoClip is hidden in the tray.
- **Choose what to record.** System audio, a specific app or game, any input device (microphones, line-in, virtual cables), or a mix of several, each with its own level.
- **Six formats.** Save and export as MP3, WAV, FLAC, OGG, Opus or M4A, at 96 to 320 kbps for the compressed ones.
- **Playback.** A built-in player with a waveform you can click to seek.
- **Trim.** Cut a clip down with two handles over its waveform, then save the result as a new clip or replace the original.
- **Captions.** Turn the speech in a clip into captions with a Whisper model that runs on your PC. Follow along during playback, click a line to jump to it, and export as SRT, WebVTT or plain text. After transcription, EchoClip can rename the clip from the first caption line.
- **Library.** Search and filter by date, format or captions; pin favorites to the top; rename, export, delete (to the Recycle Bin) or reveal clips in File Explorer.
- **Exclude EchoClip from system audio.** Process-loopback capture can skip EchoClip's own playback so the player is not recorded again.
- **Gaming overlay.** A small always-on-top Clip widget so you do not have to Alt-Tab to the full window.
- **Extra shortcuts.** Optional hotkeys for last 15 / 30 / 60 seconds, or clip then open trim.
- **Update checker.** Optionally looks for a newer GitHub release when EchoClip starts.

## Download

Get the installer from the [latest release](https://github.com/heshoom/EchoClip/releases/latest) and run it. It is for 64-bit Windows and was developed and tested on Windows 11.

Until [SignPath Foundation](https://signpath.org) approves free code signing for this project, the installer is unsigned, so Windows SmartScreen will warn about it the first time. Choose **More info**, then **Run anyway**. See the [code signing policy](CODE_SIGNING.md).

## Run from source

**You need**

- Windows.
- [Node.js](https://nodejs.org) 20 LTS.

> **Newer Node versions:** Electron 39's installer does not work on Node 26. It stops partway through without an error, and `npm start` then fails with "Electron failed to install correctly". Node 20 is the version this project was set up with; versions in between are untested.

**Run it**

```
npm install
npm start
```

`npm install` downloads Electron and an FFmpeg build, a few hundred megabytes in all.

**Build the installer**

```
npm run dist
```

This writes `dist\EchoClip Setup <version>.exe` (about 150 MB) and an unpacked copy in `dist\win-unpacked`.

## Using EchoClip

### Clipping

EchoClip starts listening as soon as it opens. Pick a clip length with the chips or type a number of seconds, then press the shortcut or the **Clip** button. The clip appears at the top of the list.

Closing the window sends EchoClip to the system tray, where it keeps listening. Right-click the tray icon to clip, pause or quit. The switch at the top right pauses listening; pausing also throws away what was in memory.

### Choosing sources

The button next to the status ("System audio") opens the sources menu.

![The sources menu](docs/screenshots/sources.png)

Switch on system audio, specific apps and games, any number of input devices, or a mix. Each source has its own level from 0 to 150%.

Apps and games appear in the list once they have audio open. EchoClip records just that program (and anything it starts, like a game launched from Steam). System audio already includes every app, so turn it off if you only want the ones you pick.

With **Exclude EchoClip playback** on (the default), system audio uses Windows process loopback that leaves EchoClip out, so playing a clip is not recorded again. Turn it off only if you need Chromium's classic loopback instead.

### Trimming

The scissors button on a clip opens the trim dialog.

![The trim dialog](docs/screenshots/trim.png)

Drag the handles, or focus one and use the arrow keys (0.1 second steps, or 1 second with `Shift`). Click inside the selection, or press `Space`, to hear it. **Save as new clip** leaves the original alone; **Replace original** sends the original to the Recycle Bin.

### Captions

The captions button on a clip opens the captions panel. **Create captions** transcribes the clip on your PC; the audio is never uploaded.

- The first time, EchoClip downloads the speech model from Hugging Face. After that, captions work offline.
- While a clip plays, the current line is shown above the player. The captions button in the player turns that on and off.
- Clicking a line in the panel plays the clip from there.
- **Export** saves the captions as `.srt`, `.vtt` or `.txt`, and **Copy text** puts them on the clipboard.

Settings has two speech models, "Fast" (about 76 MB) and "More accurate" (about 240 MB), and a choice of spoken language. The language is detected automatically unless you pick one.

### Shortcuts

| Shortcut | What it does |
| --- | --- |
| `Ctrl+Shift+F8` | Save a clip, from anywhere. Can be changed in Settings. |
| Optional extras | Last 15 / 30 / 60 seconds, or clip then open trim — assign in Settings |
| `Space` | Play or pause the current clip, or the selection in the trim dialog |
| `Esc` | Close the open dialog, menu or panel |
| Double-click a clip name | Rename it |

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Shortcut | `Ctrl+Shift+F8` | Must include `Ctrl`, `Alt` or `Win`, or be a function key |
| Extra shortcuts | Off | Optional presets and clip-then-trim |
| Keep in memory | 5 minutes | 1, 2, 5, 10 or 15 minutes. This is the longest clip that can be saved. |
| Exclude EchoClip playback | On | System audio skips this app |
| Gaming overlay | Off | Always-on-top Clip widget |
| Format | MP3 | The format new clips are saved in |
| Quality | 192 kbps | For MP3, OGG, Opus and M4A |
| Clips folder | `Music\EchoClip` | |
| Speech model | Fast | |
| Spoken language | Detect automatically | |
| Name clips from captions | On | Uses the first caption line when the name is still the default timestamp |
| Keep running when closed | On | Stay in the tray so the shortcut keeps working |
| Start with Windows | Off | Only available in the installed app |
| Check for updates | On | Looks for a newer GitHub release on startup |

## Where things are kept

| What | Where |
| --- | --- |
| Clips | `Music\EchoClip`, unless changed in Settings |
| Settings and the clip list (including captions) | `%APPDATA%\EchoClip` |
| Downloaded speech models | `%APPDATA%\EchoClip\models` |

## Limitations

- **Windows only.**
- **Apps have to be playing.** An app only shows up in the sources menu while it has an audio session open. Background processes that aren't making sound won't appear.
- **Exclude-self needs the audio helper.** Leaving EchoClip out of system audio uses the same native helper as per-app capture (Windows 10 2004 or later).
- **Trimming a compressed clip re-encodes it**, which costs a little quality. WAV and FLAC clips are unaffected.
- **Captions belong to the audio they were made from.** Replacing a clip with a trimmed version clears its captions, and a trimmed copy starts without any.
- **Captions depend on the audio.** Music, crosstalk and noisy recordings will produce worse results than clear speech.

## How it works

- **Capture.** By default, system audio uses Windows process loopback that excludes EchoClip (`capture-exclude` in the helper). Turn that off to use Chromium's `getDisplayMedia` loopback instead. Input devices come from `getUserMedia`; individual apps use process loopback include mode. Everything is mixed in a Web Audio graph that feeds an `AudioWorklet` holding a ring buffer of 16-bit stereo samples.
- **Saving.** A clip is a snapshot of the end of that buffer, streamed to a bundled FFmpeg ([ffmpeg-static](https://github.com/eugeneware/ffmpeg-static)) that encodes it. Export and trim use the same FFmpeg.
- **Captions.** [Transformers.js](https://github.com/huggingface/transformers.js) runs the `onnx-community/whisper-base` or `whisper-small` model on the CPU in a separate Electron utility process, so transcription never interrupts recording. The process shuts down after two idle minutes to free memory.

## Development

```
src/
  main/                 Electron main process
    main.js             window, tray, shortcut and IPC
    preload.js          the API exposed to the window
    settings.js         settings file
    library.js          clip list
    apps.js             per-app and exclude-self system capture
    overlay.js          gaming overlay window
    updates.js          GitHub release checker
    encoder.js          FFmpeg: encode, convert, trim, analyze
    captions.js         caption models, languages and export formats
    transcriber.js      queue for caption jobs
    transcribe-worker.js  speech recognition (utility process)
  renderer/             the window
    index.html, styles.css
    recorder-worklet.js ring buffer
    js/                 app, capture, sources, trim, captions, waveform, icons, util
  overlay/              always-on-top Clip widget
native/
  EchoClipAudio.cs      per-app and exclude-self capture (built into native/bin/)
scripts/
  build-helper.js       builds the audio helper with the Windows C# compiler
  make-icons.js         regenerates the icons in assets/
  smoke-test.js         end-to-end test
```

| Command | What it does |
| --- | --- |
| `npm start` | Build the audio helper if needed, then run the app |
| `npm run helper` | Rebuild the audio helper |
| `npm run smoke` | Run the end-to-end test |
| `npm run dist` | Build the Windows installer |
| `npm run icons` | Regenerate the app and tray icons |

### The end-to-end test

`npm run smoke` starts the real app with a throwaway profile and drives it: clipping in every format, playback, rename, export, sources, captions, trim, pause and the global shortcut. Files are checked with FFmpeg. Save dialogs, the clipboard and the Recycle Bin are stubbed, so nothing outside a temp folder is touched.

Before running it, know that it:

- plays a quiet test tone for a few seconds (this needs `ffplay` on your `PATH`; without it, the test records whatever is already playing),
- briefly switches on the first input device that doesn't look like a Bluetooth headset,
- sends `Ctrl+Alt+Shift+F11` to the system,
- downloads the "Fast" speech model into the temp folder if an installed EchoClip hasn't already downloaded it.

## Code signing policy

See [CODE_SIGNING.md](CODE_SIGNING.md). Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

## License

EchoClip is released under the [MIT License](LICENSE).

The installer also contains software under other licenses. Most notably it bundles [FFmpeg](https://ffmpeg.org) as a separate program, a static build from [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) licensed under the GPL v3; its license and source reference are installed alongside it. Electron and ONNX Runtime are MIT licensed, and Transformers.js is Apache 2.0. The Whisper speech models are downloaded from Hugging Face under their own terms.
