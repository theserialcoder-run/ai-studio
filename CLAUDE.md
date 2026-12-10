# CLAUDE.md — Wonderboy AI Studio

Guidance for Claude Code (and humans) working in this repository. It describes the code **as it exists today**. When something here disagrees with the code, the code wins: fix this file.

## What this is

Wonderboy AI Studio is a private, single-user **AI filmmaking studio**. It runs as a local Next.js app and is used in the browser. The workflow is:

**Project → Script → Scenes → Shots → characters & locations (with reference images) → prompt → generate image → generate video → saved to the project and its shot.**

Each project holds scripts, scenes, shots, a character library (identity + wardrobe variations + reference images), a location library (fixed details + camera angles + reference images), an asset library of files, AI conversations and a generation history.

The AI engine (all server-side, provider-independent):
- **AI Companion:** multi-turn chat, persisted per project, aware of the live project. It has mic dictation and spoken replies (browser Web Speech API), and returns **proposals** (scripts, scenes, shots, characters, locations, logline) that the user reviews before applying.
- **Script Assistant:** ideas, loglines, outlines, full scripts, script/scene improvement, dialogue rewrites, scene breakdowns, shot lists, character and location suggestions. All of these come back as reviewable proposals.
- **Image generation:** Cloudflare FLUX.2 (free daily allocation, up to 4 reference images), FLUX.1 schnell (text-only), Gemini Nano Banana (paid, up to 14 references). Supports image-to-image.
- **Video generation:** Wan 2.2 on a free Hugging Face Space (image-to-video, 480p, ≤5 s, about 2 a day), Gemini Omni Flash (paid: text-, image- and reference-to-video) and fal.ai (paid: Kling image-to-video, Wan text-to-video).
- **Voice (text-to-speech):** Kokoro-82M runs **locally on the CPU** (free, unlimited, English, Apache-2.0; tested and working). Gemini 3.8 Flash TTS covers Hindi and 100+ languages on the free tier.

See `docs/PROVIDERS.md` for setup, costs and per-integration status.

**Product direction (decided Nov 2026, budget updated Dec 2026):** the output is for a **monetized YouTube channel** on a **$20/month budget**. Prefer free tiers. For real generation, the plan is to **rent a GPU (RunPod) and run open, commercially licensed models via ComfyUI** (Z-Image Turbo, Qwen-Image-Edit, Wan 2.2), paying only for GPU time. **Step 1 is built:** ComfyUI image providers that talk to a pod the user starts themselves (address pasted in Settings). Video on the GPU and in-app start/stop/cost controls are not built yet; see the roadmap in `docs/PROGRESS.md`. Rules that follow from it:
- Only use models whose licences allow commercial use for production features. Flag anything else.
- Never start a paid GPU or paid job without an explicit user action, with the price shown. GPU features must include idle auto-stop and respect the budget cap.
- Paid per-call APIs (Gemini image/Omni, fal.ai) stay as optional fallbacks, not the default path.

**Workflow (Dec 2026):** a project is a **channel, series or film** (`project.kind`, wording only). Each video is a **Production** (stored as a story cut; the tab used to be "Story Cuts"), made in film order with a step bar: **Brief → Script → Plan → Voice → Visuals → Sound → Edit → Review → Publish** (`src/lib/production.ts`). Each production has an **Ask AI** panel (`ProductionAi.tsx`) that knows the step and suggests new text for the fields that step owns (`STEP_AI` in `production.ts`: Brief → style brief + description, Script → script + title, Plan/Sound/Edit → edit direction, Publish → title; other steps advise only). The Brief step edits the project's description (`logline`) and style brief (`style`). The structured AI scene plan, director's review and the publish kit are next. Footage priority: Pexels (only with an existing key: new keys are paused) → Pixabay → Envato (manual download + import only; its terms forbid bots) → AI visuals. **YouTube clips are not part of the main workflow** (kept under "Other sources").

Other docs: `docs/PROGRESS.md` (feature status; update it after meaningful changes) and `docs/ARCHITECTURE.md` (continuity design).

## Tech stack

| Area | Choice |
|---|---|
| Framework | Next.js 15 (App Router), React 19 |
| Language | TypeScript 5 strict, alias `@/*` → `src/*` |
| Styling | One global stylesheet `src/app/globals.css` with custom-property tokens. No Tailwind or UI kit |
| Persistence | JSON documents + files on the local file system via Node `fs` (no database) |
| AI | Plain `fetch` / `node:https` REST calls to Gemini (generateContent + Interactions API), Cloudflare Workers AI, fal.ai queue, and any OpenAI-compatible endpoint. **No SDKs** |
| Voice | Browser `SpeechRecognition` + `speechSynthesis` |
| Lint | ESLint 9 flat config (`eslint.config.mjs`) |
| Runtime deps | `next`, `react`, `react-dom`, plus `kokoro-js` and `@huggingface/transformers` for local TTS (approved: free, offline speech). Add nothing else without a strong reason |
| Native/external | `next.config.ts` marks `kokoro-js`, `@huggingface/transformers`, `onnxruntime-node` and `phonemizer` as `serverExternalPackages`, because they load native binaries and package-relative files. `.npmrc` skips onnxruntime's CUDA download |

## Commands

```bash
npm install
cp .env.example .env.local   # add keys you need (see docs/PROVIDERS.md); app runs without them
npm run dev                  # http://localhost:3000
npm run lint
npx tsc --noEmit
npm run build
npm start
```

- **Desktop launcher (Linux):** `scripts/install-launcher.sh` installs `wonderboy.desktop` (menu + desktop) that runs `scripts/start-wonderboy.sh`: loads nvm's Node, rebuilds only if `src/`, `package.json` or `next.config.ts` is newer than `.next/BUILD_ID`, runs `next start` in the foreground (closing the terminal stops it), tees its output to `data/logs/server.log`, keeps the window open with the exit code if the server stops unexpectedly, and opens the browser when ready. If Wonderboy is already answering on the port (e.g. `npm run dev`), it only opens the browser and closes after a few seconds. Running `npm run dev` replaces the production build, so the next launcher start rebuilds (about a minute). Port via `WONDERBOY_PORT`.
- **Tests:** there's no test suite. Verify with `npx tsc --noEmit`, `npm run lint` and `npm run build`. For API/storage changes, run a short `curl` smoke test against `npm start` with `WONDERBOY_DATA_DIR` set to a temp folder.
  - Start the server with `node_modules/.bin/next start`, not `npx` (killing `npx` leaves the server running), and confirm port 3000/3123 is free afterwards.
  - **Never** call paid providers in tests. Fake credentials are fine for exercising error paths.
- **Dev machine has 8 GB RAM.** No headless browsers, screenshot tools or long-lived background servers unless asked.
- `next dev` and `next start` both write `.next/`. Never run both at once.
- `.env.local` changes require a server restart.

## Folder structure

```
src/
  app/
    page.tsx                         Shell: sidebar (project switcher, nav grouped as Studio / Library / Tools via `TAB_GROUPS`; old tab names in localStorage map through `RENAMED_TABS`, e.g. Settings → App settings), topbar (save state), banner, view routing
    globals.css                      All styles
    api/
      projects/route.ts              GET list · POST create
      projects/[id]/route.ts         GET · PUT (revision-checked) · DELETE
      projects/[id]/files/…          POST upload · GET [assetId] stream (Range)
      projects/[id]/generations/     GET history (+live progress) · POST start job
      projects/[id]/conversations/   GET · POST; [cid] PATCH/DELETE; [cid]/messages POST (chat turn)
      projects/[id]/assist/          POST script-assistant task → proposals
      comfyui/route.ts               GET status (?check=1 contacts ComfyUI) · PUT {url, authHeader?, clearAuth?}
      projects/[id]/storycuts/       jobs GET/POST (detect|describe|render|auto|stock|check; `resume`) · story POST · script POST {action: cast|match} · stock POST {action: swap|search} · frames/[name] GET · still GET ?asset&t (a cached frame at any time: the first frame of each line's piece)
      providers/route.ts             GET provider registry (status + capabilities, no secrets)
      voices/preview/route.ts        GET ?provider=&voice= → short WAV sample (made on first request, cached in data/voice-previews/)
      library/…                      Video Library: GET view · POST bulk move/delete; upload POST (raw body, streamed); videos/[vid] PATCH/DELETE, file GET (Range); frames/[name] GET; collections POST, [cid] PATCH/DELETE
      library/search/                POST {query, youtube?, archive?, ccOnly?} → {results, errors} (search only)
      library/downloads/             GET {downloads (+live progress), ytdlp status} (?check=1 re-checks) · POST {action: start|cancel|retry|install-ytdlp}
      projects/[id]/storycuts/kdenlive/ POST {jobId} → opens that export in Kdenlive
      projects/[id]/storycuts/plan/  POST {cutId} → {scenes, lines: [{id, shot, visual}], provider} (scene plan; nothing saved server-side)
      projects/[id]/storycuts/ask/   GET ?cutId → {messages} · POST {cutId, step, message} → {messages, provider} (Ask AI; nothing applied server-side) · DELETE ?cutId
      projects/[id]/storycuts/scenes/ POST {cutId, assetId, sensitivity?} → {segments} (every scene of one video, `findVideoScenes`; cached per asset in cache/scenes/<assetId>-<sens>.json while its frames exist; nothing saved, the line window's scene picker adds new ones, ignoring a whole-file own clip when de-duplicating)
      projects/[id]/storycuts/linevoice/ GET ?cutId&lineId → that line's voice WAV (own voiceover part or the cached TTS line the edit uses; made on first request). Clip previews play it in sync, "🔊 Listen" plays it alone
      projects/[id]/storycuts/voiceover/ POST {assetId, lines: [{id, text}]} → {ranges: [{lineId, start, end}], check, duration, notes} (own voiceover matched to lines; nothing saved server-side)
      projects/[id]/storycuts/footage/ POST {cutId, notes?} → {searches, links, by} (AI search plan)
      projects/[id]/library/         POST {action: import, videoIds} → assets (hard links) · {action: save, assetIds, collectionId?} → links
  components/
    studio.tsx                       StudioContext/useStudio, TABS, shared UI (fields, Modal, AssetPreview, ReferenceImages…)
    CompanionView.tsx                AI chat: conversations, voice in/out, proposals
    ProposalCard.tsx                 Review/apply UI for AI proposals (confirms before overwriting)
    ScriptStudio.tsx, ScriptAssistant.tsx
    ShotPlanner.tsx, ContinuityPicker.tsx, CharacterLibrary.tsx, LocationLibrary.tsx, AssetLibrary.tsx
    GenerationStudio.tsx             Image/Video Studio: provider, shot/refs, source/start frame, settings, jobs
    VideoLibrary.tsx                 Footage tab (the shared Video Library: collections, tags, licence, upload with progress) + LibraryPickButton (used by Productions)
    FootageFinder.tsx                Find footage online (Story Cuts script mode): AI searches → YouTube/Archive results → downloads; DownloadList, YtdlpSetup, LinkDownloader, useDownloadImports
    ProductionAi.tsx                 Ask AI panel beside a production's steps (one conversation per production, step-aware; suggested field texts with Apply + Undo; confirms before replacing text)
    ProductionStudio.tsx             Productions tab: list of productions (cards, "New video" with start-from-script/footage) → one production with the step bar (one step per screen, Back/Next, Activity drawer; open production + step remembered per project in localStorage). Start-from-footage (mode `story`) keeps the single-page footage → scenes → AI story flow
    NowPlaying.tsx                   Bottom-right "Now playing" card (mounted in page.tsx): every playing <video>/<audio> (capture-phase media events + a rAF-batched MutationObserver) and open YouTube/Archive preview iframes, with Show (opens collapsed <details>, scrolls, flashes) and Pause; detached `new Audio()` registers via `trackMedia`
    VoicePreview.tsx                 ▶ Preview button for a voice (Voice Studio, Story Cuts): plays the cached sample, nothing is saved to the project
    VoiceStudio.tsx                  Text-to-speech: engine/voice, speed or style, text from scenes, shot link, history
    DashboardView.tsx, ProjectsView.tsx (cards open the project's Productions; "⚙ Settings" on a card opens Project settings)
    ProjectSettingsView.tsx          Project settings (not in the sidebar): name, type, description, style brief, export JSON, delete (type the name to confirm)
    SettingsView.tsx                 "App settings" tab (sidebar): AI providers + ComfyUI/GPU, shared by all projects
    Dropdown.tsx                     Styled <select> replacement (combobox + listbox, keyboard support)
  lib/
    types.ts                         Domain types
    projectModel.ts                  PURE: factories, normalizeProject, selectors, cascading mutations
    continuity.ts                    PURE: ContinuityBundle + prompt text for a shot / manual selection
    library.ts                       PURE: Video Library types (LibraryVideo, scans, collections), LICENSES, helpers
    storyCut.ts                      PURE: story styles, word budget (2.4 words/s × speed), StoryJob types
    production.ts                    PURE: Ask AI types (`AskField`, `ASK_FIELDS`, `AskMessage`, `STEP_AI`), project kinds + wording (`productionNoun`), default/legacy edit direction, `PRODUCTION_STEPS`, `stepStates` (from saved data only) and `currentStep`
    audioMatch.ts                    PURE: AI edit audio matching rules (music vs SFX by length/tags, name keywords, CLAP score centred on a baseline prompt bank, calibrated thresholds, cue assignment). No imports, so `node src/lib/audioMatch.ts`-style checks work
    proposals.ts                     PURE: Proposal types, normalizeProposal(s), applyProposal, chat-block parsing
    ai/types.ts                      Shared AI types (caps, provider info, GenerationRequest/Record, Conversation)
    client/api.ts, client/useWorkspace.ts, client/legacy.ts
    client/library.ts                libraryApi (XHR upload with progress) + useLibrary
    client/ai.ts                     AI route wrappers + prepareImage (canvas downscale for references)
    client/useAi.ts                  Providers + generation polling; imports finished outputs into the project once
    server/storage.ts                fs persistence, side files, generated-file saving (server-only)
    server/http.ts                   StorageError/ProviderError → JSON response
    server/fileStream.ts             File/byte range → web ReadableStream that tolerates cancelled downloads (never use Readable.toWeb: a cancelled <video> range request throws an uncaught ERR_INVALID_STATE and kills the server)
    server/ai/http.ts                ProviderError, HTTP error explanations, postJsonLong (node:https, long timeout)
    server/ai/llm.ts                 Gemini generateContent + OpenAI-compatible; chat()
    server/ai/image.ts               Cloudflare FLUX.2 klein/dev, FLUX.1 schnell, Gemini image (Interactions API)
    server/ai/comfyui.ts             ComfyUI on your GPU: Z-Image Turbo + Qwen-Image-Edit workflows, /object_info model check, upload/queue/history/view, status check
    server/media.ts                  ffmpeg/ffprobe via spawn (no shell): probe, scene detection, keyframes, 1080p render + concat
    server/visualPlan.ts             Scene plan: the AI (judge models) groups script lines into scenes (place, outfit) with a shot + "picture"|"stock" per line; one shot = one real, filmable moment (no overlays, graphics or phone screens: the edit adds those). Director rules: show the line's core idea, "you" = the main character (no strangers playing "you"; stock inside a "you" passage shows no face), main character only on the hook, turning points and ending (about a third of lines at most); literal, instantly readable comedy shots, never symbolic imagery (fire, waves, sunsets, animals). Returned, not saved; the client applies it
    server/productionAi.ts           Ask AI: production context (project brief, script, edit direction, lines with clip kind + fit, audio names), step-aware system prompt (what the AI editor can do, never rewrite narration unless asked), JSON {reply, changes[]} limited to `STEP_AI[step].fields`; conversations in production-chats.json
    server/storycut.ts               Story Cut jobs (detect/describe/render, one at a time), writeStory, keyframe paths
    server/library.ts                Video Library storage: streamed upload, probe + thumbnail, hard-link import/save, collections, scene-scan cache (cachedScan/storeScan/storeDescriptions)
    server/kdenlive.ts               Kdenlive export: buildKdenlive (MLT XML in Kdenlive's 1.04 format, which Kdenlive upgrades on open; no `kdenlive:projectTractor` on the last tractor or the timeline loads empty; every bin clip and its timeline copies share a `kdenlive:control_uuid`, which current Kdenlive uses to link them; tracks A1 film sound + volume effect, A2 voice, V1 clips; guides per line), buildSrt, openInKdenlive (KDENLIVE_CMD → kdenlive → flatpak org.kde.kdenlive, detached)
    server/ytdlp.ts                  yt-dlp (YTDLP_PATH → data/bin/yt-dlp → PATH): status, install from GitHub (button), YouTube search (CC filter), download; Internet Archive search + download via archive.org's API (no yt-dlp)
    server/footage.ts                Download queue (one at a time, cancel/retry, data/library/downloads.json), combined search, AI search plan
    server/youtubeClips.ts           YouTube clips for weak Story Cut lines: search → storyboard thumbnails → AI picks the moment → download only that section
    server/imagine.ts                AI pictures for weak Story Cut lines: prompts (one recurring person, one look) → image provider → 1080p still + thumb
    server/stock.ts                  Pixabay (preferred) / Pexels stock search/download for Story Cuts stock mode; script → lines + searches (AI or bracket-note fallback)
    server/processState.ts           globalThis-backed state (job maps, queues, locks, Kokoro) that survives dev recompiles
    server/settings.ts               data/settings.json (ComfyUI address + optional auth header), sync cached read
    server/ai/video.ts               Gemini Omni Flash (Interactions API), fal.ai queue (Kling/Wan)
    server/voiceover.ts              Own voiceover: decode once (ffmpeg → 24 kHz mono WAV, cached as cache/voice/own-<assetId>.wav), match to lines by the heard words (`transcribe.ts`; LCS of script vs heard words, each cut at the quietest 20 ms frame between a line's last word and the next one's first, unheard lines share the time by word count, lines <50% heard go to `check`), fallback: pauses ≥0.2 s + DP (line length vs. word share + position + pause length); slice + trim per line (`ownVoiceLine`)
    server/transcribe.ts             Whisper base.en (MIT, q8, CPU) via @huggingface/transformers: words with times, cached as cache/voice/own-<assetId>.words.json (key size+mtime+model); stretches >2.5 s without a word are listened to again (chunked Whisper skipped ~12 s at a chunk edge); model loaded per run and disposed; ~2× real time on the dev CPU
    server/voicePreview.ts           One sample per voice, generated on the first click (deduped while running) and cached
    server/ai/audio.ts               TTS: Kokoro (local, lazy-loaded, 1 job at a time, idle unload) + Gemini TTS; WAV utils (`trimWavSilence`)
    server/audioAnalysis.ts          Local CLAP (Xenova/clap-htsat-unfused, q8, CPU) via ClapModel directly: per-file audio embeddings cached in data/cache/clap/, text embeddings per job, then audioMatch rules
    server/generations.ts            Job validation (caps, paid approval), background runner, records
    server/assistant.ts              Project context builder, companion prompt, conversations, script-assistant tasks
data/                                Runtime data (git-ignored)
```

## Storage

```
data/projects/<id>/project.json          project document (client-owned, revision-checked PUT)
data/projects/<id>/project.json.bak      previous version
data/projects/<id>/files/<assetId>.<ext> uploaded and generated files
data/projects/<id>/generations.json      generation job records (server-owned)
data/projects/<id>/conversations.json    AI conversations (server-owned)
data/projects/<id>/storycuts.json        Story Cut job records (server-owned)
data/projects/<id>/production-chats.json Ask AI conversations per production (server-owned; deleted productions are dropped on the next write)
data/projects/<id>/cache/                keyframes/thumbnails, cached voice lines, downloads and render temp (derived; safe to delete)
data/library/library.json                Video Library: videos + collections + cached scene scans (server-owned, locked writes)
data/library/files/<id>.<ext>            library videos (projects use them through hard links)
data/library/frames/                     library thumbnails and cached scan keyframes
data/projects/<id>/kdenlive/<cutId>/      Kdenlive export: <title>.kdenlive, <title>.srt, voice/line-NNN.wav (hard links; kept, not a cache)
data/library/downloads.json              download records (server-owned); data/library/tmp/ = downloads in progress
data/bin/yt-dlp                          yt-dlp installed by the app's button (official zipapp)
data/settings.json                       server settings edited in the UI (ComfyUI address/auth; never sent to the browser)
data/voice-previews/<provider>/<voice>.wav  voice preview samples (derived; safe to delete)
data/models/                             Kokoro and CLAP model caches (downloaded on first use)
data/cache/clap/<sha1>.json              CLAP sound analysis per audio file (key: path, size, mtime, model revision; derived; safe to delete)
```

- `project.json` is written by the client through `PUT`, with optimistic concurrency (a `409` triggers a reload banner). Side files are written only by the server under a per-file lock, so they never conflict with client saves.
- `normalizeProject()` validates every load and save and drops dangling references. Keep it in sync with `types.ts`.
- Removing an asset from the document deletes its file on the next save.
- **Generated outputs:** the job runner writes files and stores their `Asset` records in the generation record. The client (`useAi`) then adds them to `project.assets`, links them to `shot.generatedAssetIds`, and records the job ID in `project.importedGenerationIds`, so each job is imported once even if its asset is later deleted.

## Data model highlights (`src/lib/types.ts`)

- **Find clips (stock mode):** `runStockSearch` keeps the cut's lines when `linesFitScript` (every line's words still in the script, ≥85% of the narration covered), keeps chosen clips, re-downloads `line.stock[0]` when a clip's file is gone, and adds up to 2 own files (`ownCandidates`) as `line.options`; no AI call after the split. `checkClips` picks among them (stock mode labels options "already in the creator's Assets"). Pixabay searches/downloads retry network drops (5/15/45 s, `retryNetwork`). With kept lines every save holds the whole script (`snapshot()`, job `linesComplete`), so a stopped run is imported and the next run continues; a stock job whose lines aren't complete is imported only when it succeeded.
- Story cuts: `footageNotes` (what to look for online; links in it are offered as downloads). `project.storyCuts[]` with `mode` (`stock`, shown as "My script + clips from the internet": user script → lines with a stock-site `query` and found `stock` options; `onlineSource` picks where (`runOnline` in `storycut.ts`): `pixabay` = first Pixabay result per line, `youtube` = `planScriptLines` + `youtubeClipsForLines` for every line, `mixed` (default) = Pixabay, then `checkClips` (6 lines/request) and YouTube for lines rated poor or with nothing found (a failing YouTube step keeps the Pixabay results); check/restock/imagine/ytclips work in stock mode too, and each stock line card has From YouTube / AI picture buttons (`lineIds`); the import keeps `mode: "stock"` (it used to flip to script); the chosen clip is downloaded as a `stock`-tagged asset + segment, unused ones are deleted on swap/re-run (`dropUnusedStock`); `story`: AI writes narration per scene; `script`, the default: user script → `cast` + `lines[]` each pointing at a chosen scene with AI `options`; the `auto` job runs detect → describe → cast → match → check in one go and stores partial results on the job (it scans only when asked, on the first run, or for videos added since — `scanPlan` ignores a file added twice, which never gets scenes of its own); failed jobs show **Resume**, which restarts the step with finished work skipped (`check` takes `resume: true` + `retrySourceJobId` and skips only the lines that interrupted check rated (`job.checkedIds`), so older ratings are redone; without a source job it skips lines that have a `fit`; a new check skips rated lines unless `recheckAll` ("Re-check all lines"), stored on the job so Resume keeps the scope; older jobs without the field count as full); `check` (also its own job, script mode only) extracts ~1 frame/1.5 s of each line's scene and up to 2 alternatives (same video when mixing), and the vision model picks the best scene, the start second (`line.offset`) and a `fit` rating (good/loose/poor); `linePiece()` in `storyCut.ts` is the shared rule for which part of the scene a line uses; `mix` (default on) with several videos: scenes are labelled `[video N]`, the AI is told to spread picks evenly, casting is skipped, and `matchFor` balances picks per video, using a random unused scene from the least-used video when every suggestion is from an overused one), `sources` (video assets + optional range), `segments` (array order = edit order; start/end in the source, keyframes, description, narration, skip), voice settings, `filmVolume`, `outputAssetIds`. Job results (scenes, descriptions, renders) are imported by `useStoryCuts` once, tracked in `importedGenerationIds`.
- Video Library: shared by all projects, outside `project.json`. A project asset with `libraryId` is a hard link to a library video (`importToProject`, falls back to a copy across file systems), so removing either side never breaks the other. `detectSegments` reuses a library video's `LibraryScan` when the whole video is used at the same threshold (and the scan wasn't truncated below this run's per-video limit), copying its keyframes into the project cache; fresh whole-video scans and new descriptions are written back (`storeScan`, `storeDescriptions`, matched by start/end).
- Own voiceover (Voice step): `cut.voiceoverId` (an audio/video asset tagged `voiceover`) + `line.voiceRange` {start, end} in that file. `prepareEdit` then uses `ownVoiceLine` for every line instead of TTS (never mixed: no ranges at all → it matches on the fly; some missing → the build fails asking to "Match to lines"). The voiceover is excluded from AI edit music/SFX candidates and from the Sound step's "own audio".
- Scene plan (Visuals): `cut.characterId` (a Character whose reference photos keep the face), `cut.visualScenes[]` ({title, place, outfit, lineIds}; every line in one scene), `line.shot`, `line.visual` ("picture"|"stock"). With a plan, `imagineLines` builds prompts from it (no AI call): shot + scene place + "The main character: appearance, wearing outfit"; it sends up to 3 of the character's reference photos (primary first, shrunk to the model's `referenceMaxSide` by `shrinkImage`); one seed per scene without references, one per line with them (a shared seed made a scene's shots copy one composition). FLUX.2 [klein] 4B on Cloudflare (`cloudflare-flux-2-klein-4b`, Apache-2.0, 4 references) is the first story picture model; klein 9B/dev stay non-commercial. A safety-filter refusal skips that line instead of stopping the job. `line.picturePrompt` (the line window's AI picture box) is used word for word instead of the plan's/AI's prompt (style + character references still added). Restock (`Find clips for N stock lines` = restock with `lineIds`) searches twice per line (`query` + `alt`, up to 8 clips), shows the planned shot to the picker, and a "none" pick marks the line `visual: "picture"` instead of forcing a wrong clip. **Own clip per line:** the line window uploads a video/picture or picks from Footage; the asset gets the `own-clip` tag and a segment (video: whole file, duration read by the browser; picture: voice + 1 s, min 6 s); `checkClips` only rates own clips (never switches them or moves their start) and `scanPlan` keeps their segments.
- Project: `kind` (`channel`|`series`|`film`, default channel), `storyCuts` = productions (each has `editPrompt`, the saved edit direction from the Plan step; older cuts with lines got the first Brain Glitch direction, `LEGACY_EDIT_PROMPT`), `scripts`, `scenes` (array order = scene order per script), `shots` (array order = shot order per scene), `characters` (+ `variations`), `locations` (+ `angles`), `assets`, `activity`, `importedGenerationIds`.
- Shot: camera fields, `characters: {characterId, variationId}[]`, `locationId`, `locationAngleId`, `assetIds` (references), and `generatedAssetIds` (AI takes).
- Shot and scene numbers are derived (`shotNumber`, `sceneNumber`). Never store them.

## AI architecture

- **Providers** are server-side adapters with honest capability descriptors (`ImageCaps`/`VideoCaps` in `src/lib/ai/types.ts`): max reference images (0 = text-only), image-to-image / image-to-video, aspect ratios, sizes, durations, resolutions, `referenceMaxSide`, and cost per second. `GET /api/providers` exposes `configured`, `billing` (`free-allocation`/`paid`/`self-hosted`; only `paid` needs per-job approval), `costNote`, `requirements`, `setup` and `conditioning`, derived from env (and `data/settings.json` for ComfyUI). The UI is driven entirely by this, so adding a provider requires no UI changes.
- **References:** the browser picks reference images from the shot's continuity bundle (`buildContinuityBundle`, ordered primary identity → wardrobe → location angle → location → shot refs). It downscales them with a canvas (`prepareImage`, ≤511px for Cloudflare FLUX.2) and sends them as base64 JPEG. Adapters label each image in the prompt (FLUX.2: "image N = …", Gemini: a text part before each image).
- **Jobs:** `POST /generations` validates against caps, requires `approvedPaid: true` for paid providers, stores a `running` record and runs in the background (max 3 concurrent per server). The client polls every 3 s while jobs run. Jobs interrupted by a server restart are marked failed, with advice to check the provider dashboard. Paid jobs are never retried automatically.
- **Audio** jobs use the same pipeline (`type: "audio"`, `audioSettings: {voice, speed?, style?}`) and produce WAV assets.
  - Kokoro gotcha: `kokoro-js` 1.2.x `stream(string)` never finishes, because it doesn't close its splitter. Always pass a closed `TextSplitterStream`.
  - fp32 is the default dtype because it was ~2× faster than q8 on the dev CPU (no VNNI).
- **ComfyUI:** API-format graphs built in `comfyui.ts`. Before each job it fetches `/object_info/<Class>` to check model files exist and to fill defaults for required inputs newer ComfyUI versions add (`fillDefaults`). Progress comes from polling `/queue` + `/history`. It never starts/stops pods. Verify node names against the official templates in Comfy-Org/workflow_templates when changing workflows.
- **Story Cuts** need ffmpeg on the machine (`sudo apt install ffmpeg`, or `FFMPEG_PATH`/`FFPROBE_PATH`); the UI shows setup if missing. Jobs run one at a time (RAM). Scene description sends keyframes to the active LLM as images (`LlmMessage.images`: Gemini `inline_data`, OpenAI-compatible `image_url`). Render (`clipsFor`): story mode — each scene lasts max(scene, voice + 0.5 s); script mode — each line's clip starts at its `offset` in the scene and follows the voice (min 2 s), continuing into later footage if the voice is longer; 1920×1080 pad, 30 fps, libx264 veryfast CRF 21, AAC; silent sources get a silent track; parts joined with the concat demuxer.
- **Stock clips:** Pixabay when `PIXABAY_API_KEY` is set (`/api/` and `/api/videos/`, key as a query param, plain-text errors, 100 req/60 s, results cached 24 h in `data/cache/pixabay/` as its terms require; video "medium" rendition ≤1920 px, landscape only; fresh link via `?id=` before download). Otherwise Pexels: `PEXELS_API_KEY` (free; 200 requests/hour). Auth header is the raw key; endpoints `/v1/videos/search`, `/v1/search`, `/v1/videos/videos/:id` (fresh signed link before download, since `player.vimeo.com` links can expire). Downloads only from https Pexels/Vimeo hosts, streamed to disk. Picks the widest MP4 ≤1920 px. Without an AI key, lines/queries come from bracket notes (`planWithoutAi`: names/titles stripped). Photos render with a zoompan "Ken Burns" (about 5× slower than real time on the dev CPU).
- **AI edit audio matching:** never use the zero-shot pipeline's scores to compare files: it softmaxes over the cue labels *per file*, so a beep could "win" lo-fi music (the Dec 2026 failure: lo-fi → error beep, clock tick → Jingle Bells). `audioAnalysis.ts` uses raw CLAP cosine similarity minus the file's baseline, plus `NAME_WEIGHT` × keyword share. Files ≥25 s are music, shorter are SFX (`music`/`sfx` tags override); `generated` audio is skipped. Thresholds in `audioMatch.ts` were calibrated on a real 66-file library (16/16 present cues right, 5/5 absent sounds reported missing); recalibrate if you change prompts or the model. Unmatched cues are dropped and listed as missing, never filled with the AI's filename guess.
- **Stock for weak lines (`restock` job, script mode):** targets lines with `fit` poor (or loose with `includeLoose`, or `lineIds`); `restockLines` in `stock.ts` writes queries for the line's scene (its planned shot: person, action, place), never the narration's words, with the whole script as context; `ownCandidates` offers up to 3 of the project's own videos/pictures whose name/tags/notes/scene descriptions share ≥2 scene words (skips files on a line, `ai-image`/`generated`, copyrighted YouTube downloads) as lettered candidates before the stock clips, and a picked own file is reused (existing segment shared, else a new one; no download); searches (`searchStock`), lets the vision model pick among the option thumbnails (frames dir), downloads one (`fetchStock`, asset tagged `stock`). The line gets the stock segment as `sceneId`, the old scene in `options`, `fit: ""`, `stock` options. The client import (`useStoryCuts`) **appends** restock segments and updates only those lines; never route restock results through the generic `j.segments` branch (it replaces all scenes and clears every line). `scanPlan` keeps `stock`-tagged segments; `mixing()` counts only source videos.
- **AI pictures for weak lines (`imagine` job, script mode):** same targets as restock. `imagineLines` in `server/imagine.ts`: the AI (judge mode) writes one recurring-person description + one picture prompt per line (idioms by meaning, no readable text), the chosen provider draws each (16:9 when supported), `fitImage` (ffmpeg) centre-crops to 1920×1080 JPEG + a 480×270 thumb in the frames dir, asset tagged `generated`, `ai-image`, provider id. Only `STORY_IMAGE_PROVIDERS` (`storyCut.ts`: Z-Image on ComfyUI, FLUX.1 schnell, Gemini image) are allowed: FLUX.2 dev/klein 9B are non-commercial. Paid providers need `approvedPaid` (the UI confirms with the cost note). Imported like restock (append segments, update only those lines). A provider error after the first picture stops with partial results (Cloudflare's daily allowance). Pictures are stills: the MP4 render zooms them, the AI edit gives them motion; `checkClips` sends a still's thumbnail as its only frame. `scanPlan` keeps `ai-image` segments too.
- **YouTube clips for weak lines (`ytclips` job, script mode):** same targets as restock. `youtubeClipsForLines` in `server/youtubeClips.ts`: AI queries (judge mode, by meaning) → `searchYoutube` (8 results, 5 s–40 min, unused videos first, `ccOnly` optional) → `videoInfo` (`yt-dlp -J`) reads the largest storyboard (`sb0`: 160×90 tiles, rows×columns per sheet from i.ytimg.com, one tile every 1/fps s) → 12 evenly spread tiles per video (`cropImage`) for up to 3 videos → the vision model returns pick/time/fit; poor = the line is left alone and listed as missing (never a forced match) → `downloadSection` (`--download-sections`, no re-encode, so it can start at the keyframe before; ~40 s for 10 s at 1080p) from 1 s before the moment for voice + 3 s. Asset tags `online-clip`, `youtube`, `cc`|`copyrighted`; notes keep the source URL with `&t=`. The UI confirms the rights risk unless CC-only. `scanPlan` keeps `online-clip` segments.
- **AI edit options:** `keepClips` (UI "Keep my clip choices") skips the clip review so hand-picked clips are never swapped; `readyPlan` (API only) is a plan in the AI's answer format used instead of the text AI (e.g. written by Claude Code when Gemini is overloaded), validated the same way. The plan call is `judge: true` (rotates full Flash models, never lite) with 8192 tokens.
- **AI edit reuse:** `runKdenlive` keeps lines whose `fit` is set (checked earlier by Check clips or a previous AI edit, imported by `useStoryCuts`) unless `recheckClips`; a retried attempt's finished lines (`retrySourceJobId`) are always kept. Editing a line's text or picking another scene clears `fit`. `startStoryJob` passes every earlier `blueprintDraft` of the cut; `createKdenliveEditPlan` reuses the one whose key (hash of system prompt + plan input) matches.
- **Voice timing:** `prepareEdit` uses a silence-trimmed copy of each cached voice line (`<key>.trim.wav`; Kokoro leaves ~0.23 s before and 0.6–1 s after). Clip = voice + `VOICE_PAD` 0.3 s (150 ms lead-in included), `MIN_CLIP` 1.2 s, giving ~0.4 s between lines.
- **Crossfades (Kdenlive):** `transition: "crossfade"` (AI plan default) = Kdenlive same-track mixes as in its `tests/dataset/test-mix.kdenlive`: the incoming clip goes on the track's `_b` playlist starting `CROSSFADE_FRAMES/2` before the cut, the previous clip runs the same past it, and a `luma` transition (`a_track` 0, `b_track` 1, `reverse` 1 when the incoming clip is on the first playlist, `kdenlive:mixcut` = half) sits inside `tractor_video`. Wipes (`wipe-left|right|up|down`, `circle`, `clock`; `WIPE_FRAMES` 18) are the same mix with `kdenlive_id` `wipe` and a luma pattern from `kdenliveLumaDir()` (`/app/share/kdenlive/lumas/HD` in the Flatpak, else `/usr(/local)/share/...`; dissolve when unknown); `invert` is flipped when `reverse` is set so the direction holds. Per-line overrides: plan `shots[]` (`transitionIn`, `move`). **Motion:** plan `motion: "auto"` gives every clip a keyframed Transform effect (`qtblend` `rect`, `moveRect`) in the `AUTO_MOVES` rotation, scaled by `motionStrength` (6/12/20%). **Fades** are Kdenlive's `fade_from_black`/`fade_to_black` (`brightness`, level `0=0;-1=1`; overlays fade `alpha`). Filters on a timeline clip must span its source frames (`in`=clip in): with `in="0"` they never ran on clips that start later in the source (the old `avfilter.fade` dips were broken this way). The last clip fades out unless the default is `cut`. Unknown style values from the AI fall back to defaults (noted), never fail the job. Validated with `melt` frame colours (zoom timing, pan and wipe directions, dips, overlay fades). Gotcha: `melt … -consumer avformat:out.mp4 width=… height=…` hung for minutes; render at the profile size.
- **Kdenlive:** the `kdenlive` Story Cut job runs `prepareEdit` (shared with `runRender`: voice per line, clip lengths) and writes the project with the same timing as the MP4 render (voice 150 ms into each clip, film sound at `filmVolume`). Photos are plain stills (no zoom). Bin clips show the asset's name (`clipName`: files are stored as files/<assetId>.<ext>). Proxy clips are on in the document (`docproperties.enableproxy`/`generateproxy`, min 1000 px, Kdenlive's default x264 profile at 640 px; rendering uses the originals). Proxies Kdenlive already made (`kdenlive/proxy/<file_hash>.mov`, file_hash = md5 of the first + last 1,000,000 bytes, whole file ≤2 MB: `kdenliveFileHash`) are written into rebuilt projects the way Kdenlive saves them (`resource` = proxy, `kdenlive:proxy`, `kdenlive:originalurl`, `kdenlive:file_hash`), so a rebuild keeps them on. Stock-tagged video clips get a warm grade (`avfilter.colortemperature` 5600 K + `avfilter.eq` saturation 0.88, contrast 0.96) so they sit beside illustrations and cards; `avfilter.colorbalance` does nothing in MLT on YUV footage (checked with melt). The browser opens it by job id (`POST storycuts/kdenlive {jobId}`, path checked to be inside the project's kdenlive folder); Story Cuts opens it automatically when an export it started finishes. Validated with the Flatpak's `melt` and by opening in Kdenlive 26.08 (its log shows `qml: loaded clip:` per placed clip); reference files: `tests/dataset/*.kdenlive` in KDE/kdenlive. Check new layouts the same way (`flatpak run --command=melt org.kde.kdenlive file.kdenlive -consumer avformat:out.mp4`).
- **Online footage:** `planSearches` (AI in judge mode, never `lite`; its prompt follows the creator's notes first, searches by meaning for real scenes, and never adds "stock footage"/"no copyright", which found title cards and watermarks; or the notes/bracket notes without a key) → `searchFootage` (YouTube via yt-dlp `--flat-playlist`, CC filter `sp=EgIwAQ%3D%3D`; Archive via `advancedsearch.php`) → the user ticks videos → `startDownloads` queues them (one at a time). Archive items download through `archive.org/metadata` + `/download` (no yt-dlp); others through yt-dlp (`-S res:<h>,ext:mp4:m4a`, merge to mp4, `--js-runtimes node:<process.execPath>` when supported). Finished videos go to the library (`addDownloaded`; same page = `footageKey` match, never downloaded twice) and the client adds them to the cut once (`useDownloadImports`, tracked in `importedGenerationIds`). Standard-licence YouTube videos are labelled `copyrighted` and the UI confirms before downloading them. Never install/update yt-dlp without the user pressing the button.
- **Long calls** (Gemini image/video) use `postJsonLong` (`node:https`, up to 20 min), because undici `fetch` has a 5-minute header timeout. fal.ai uses its queue (submit → poll `status_url` → `response_url`). Gemini Omni uses `delivery: "uri"`, then polls Files API state and downloads.
- **Text:** `chat()` uses `LLM_PROVIDER`, or else the first configured provider (Gemini, then OpenAI-compatible). Busy/rate-limited answers (502/503/504 → status 502, and 429) are retried after 5, 15 and 40 s (`onRetry` reports the wait to job progress); Gemini then tries `GEMINI_FALLBACK_MODEL` (default `gemini-3.5-flash-lite`) once and otherwise reports the original error. **Judging calls** (`judge: true`: clip checks, restock queries and picks) never use the fallback (flash-lite rated 30/30 clips "good", e.g. a passport check for "reading messages"); on Gemini they rotate through the main model and other full Flash models (`GEMINI_JUDGE_MODELS`, default 3.7/3.6/3.5 flash; never `lite`) in rounds with 10/30/60/120 s pauses (`judgeChat`), then fail so the job can be resumed. A 429 naming a daily quota (`fetchOrThrow` puts Gemini's `quotaId` first in the message, e.g. `GenerateRequestsPerDayPerProjectPerModel-FreeTier`; the free tier allowed 20 requests/day per model) skips that model until the reset at midnight Pacific (`usedUp`, process-wide; an unnamed quota 15 min; per-minute = wait); when every judge model is used up the job fails at once with the reset time and the billing hint. The check sends 6 lines per call (`CHECK_BATCH`) with `maxTokens` 8192 (hidden thinking counts against it: 2,048 cut answers off) and re-asks once on broken JSON or `MAX_TOKENS`; a check that stops part-way is `failed` (Resume) with its finished lines kept. The check prompt makes the judge write `subject` (the line's meaning, idioms read by meaning) and `shows` (what the frames show) before `fit`; a "good" without `shows` becomes loose; both are kept as `line.fitNote` and shown under the clip. Stock mode falls back to `planWithoutAi` if the AI is unavailable. The companion sends the last 24 messages plus a live project context (`projectContext`, IDs included, ~40k chars max). The client calls `ws.saveNow()` before chat and assist so the server reads current data.
- **Proposals:** the companion appends a ` ```wonderboy {"proposals":[…]} ``` ` block, and the assistant returns JSON. Both go through `normalizeProposal` (IDs validated against the project). `applyProposal` never deletes. A script replacement needs `replace: true`, which the UI sends only after `confirm()`. Scene updates and logline replacement also ask for confirmation.
- **Honesty rules:** never claim consistency is guaranteed. Label text-only models as such. Never auto-trigger paid generation. Never fake success: errors from providers are surfaced (`explainHttpError` maps 400/401/402/404/429/5xx).

## API routes

| Route | Method | Behaviour |
|---|---|---|
| `/api/projects` | GET / POST | List summaries + `firstRun` / create `{ name, logline?, style?, starter? }` |
| `/api/projects/[id]` | GET / PUT / DELETE | Document / `{project, revision}` → `{revision, updatedAt}` or `409` / delete everything |
| `/api/projects/[id]/files` | POST | multipart `files` → `{ assets }` (200 MB max each) |
| `/api/projects/[id]/files/[assetId]` | GET | Stream with Range, nosniff, sandbox CSP |
| `/api/providers` | GET | `ProvidersResponse` |
| `/api/library` | GET / POST | `LibraryView` / `{action: move\|delete, ids, collectionId?}` |
| `/api/library/upload?name=&collection=` | POST | raw file body (streamed, 8 GB max) → `{video, duplicate}` |
| `/api/library/videos/[vid]` | PATCH / DELETE | `LibraryVideoEdit` → `{video}` / delete (project copies stay) |
| `/api/projects/[id]/library` | POST | `import` → `{assets}` (client adds them) · `save` → `{links, added}` (client sets `libraryId`) |
| `/api/projects/[id]/generations` | GET | `{ generations: (GenerationRecord & {progress})[] }` |
| `/api/projects/[id]/generations` | POST | `GenerationRequest & {label}` → `202 { generation }`, or `400` with a reason |
| `/api/projects/[id]/conversations` | GET / POST | List / create |
| `/api/projects/[id]/conversations/[cid]` | PATCH / DELETE | Rename `{title}` / delete |
| `/api/projects/[id]/conversations/[cid]/messages` | POST | `{message, focus?: {scriptId, sceneId}}` → `{conversation, provider}`. Persists both turns only on success |
| `/api/projects/[id]/assist` | POST | `{task, instructions?, focus?}` → `{summary, proposals, provider}` (tasks are listed in `ASSIST_TASKS`) |

No auth (single local user). Environment variables are documented in `.env.example`.

## Layout and styling

- **App shell:** above 620px, the shell is viewport-height with a pinned sidebar, and only `.main-area` scrolls under a sticky topbar. At 620px and below, the page scrolls normally and the nav becomes a sticky strip. Breakpoints: 1100 / 900 / 620px.
- **Tokens:** colours `--bg --panel --line --text --muted --gold` (#ddb877) `--green` (#a3d48f; `--teal` is the same warm green, kept for history), glows `--glow-gold --glow-teal`. Look: dark cinematic with two warm accents: gold = actions and selection (primary buttons, selected items, status dots), green = information and navigation (the whole sidebar, selected and not, icons, links, numbers, labels, AI chat, running jobs). Native dropdowns (`select.field`) use `appearance: none` with a gold chevron, but their open list is drawn by the OS (blue highlight on Linux); where that matters the app uses `components/Dropdown.tsx` everywhere instead (fully styled listbox with groups, disabled options, keyboard support); there are no native selects left. Values are strings (numbers via `String`/`Number`). Gold→green custom scrollbars. Fonts: DM Sans for text and headings (semibold), DM Mono for labels, Playfair Display only for the W logo (`--font-logo`). Type scale `--fs-micro` 13 (the minimum), base 17, through `--fs-display`. Use tokens, never ad-hoc px.
- **Common classes:** `.panel`, `.section-head`, `.button.primary|secondary`, `.field` inside `<label>`, `.form-grid(.three)`, `.chip`, `.item-card`, `.modal`, `.proposal`, `.gen-card`, `.status-pill`, `.provider-note`, `.setup-note`, `.error-text`.

## Coding conventions

- TypeScript strict, no `any`. Validate untrusted JSON: `normalizeProject` for projects, `normalizeProposal` for model output, `cleanRef` for uploads to the generation API.
- `src/lib/server/**` uses Node APIs. Import it only from route handlers. `projectModel.ts`, `continuity.ts`, `proposals.ts` and `ai/types.ts` must stay pure.
- All project edits go through `ws.mutate(recipe, activity?)`. Put cascades in `projectModel.ts`.
- New provider: implement the interface in `server/ai/{llm,image,video}.ts` with accurate caps, costs and a `conditioning` description, and add it to `PROVIDERS`. Verify request fields against the provider's current docs.
- Don't render nested component definitions inside a component (they remount on every render). Use render helpers instead.
- Escape apostrophes in JSX text. Use raw `<img>` for local file URLs, with an eslint-disable comment.
- Update `docs/PROGRESS.md` and `docs/PROVIDERS.md` when integrations change.

## Limitations & unfinished work

- **Provider adapters are untested against live accounts.** No keys were configured during development, so each was written against current docs and the first real call is the real test. Cloudflare FLUX.2 form fields come from Cloudflare's changelog examples, because the official schema doesn't list them.
- **No free video generation exists** among the integrated providers. All video is paid. ComfyUI video (Wan 2.2) on the rented GPU isn't built yet.
- **Story Cuts:** the AI sees only 1–2 keyframes per scene, so descriptions can be wrong (they're editable). Detection/render speed on the dev laptop is slow for long films (use a range). Footage rights are the user's responsibility; the UI recommends stock/public-domain footage.
- **ComfyUI providers are untested on a real GPU** (only against a simulated server). Wonderboy can't start/stop the pod or meter its cost yet, so the user must stop it on RunPod. ComfyUI has no auth; the RunPod proxy URL is the only protection.
- **Consistency is improved, not guaranteed.** There's no LoRA or identity training.
- Job execution is in-process. A server restart interrupts running jobs (they're marked failed), and there's no cancel button.
- Chat isn't streamed (the companion has a Cancel button that aborts the server call via `req.signal`). The companion only sees the saved project (the client saves first) and the last 24 messages.
- Companion voice chat uses browser APIs (Chrome/Edge are best). There's no realtime speech-to-speech model.
- Kokoro TTS on an old laptop CPU renders about 3× slower than real time, and only English is local. Gemini TTS (Hindi) isn't live-tested yet, and its free-tier limits are unpublished.
- `npm audit` reports high-severity advisories in `postcss` (via Next) and `sharp` (via Next and transformers). These are image-processing paths the app doesn't expose to untrusted input. Review when upgrading Next.
- Local single-user storage: no auth or cloud sync. Back up `data/` yourself. Export is JSON only, and there's no import. Uploads are buffered in memory (200 MB cap), and files never saved to the document can become orphans.
- Tabs aren't URL routes. No timeline editor and no automated tests.
