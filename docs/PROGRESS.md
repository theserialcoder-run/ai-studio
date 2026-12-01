# Wonderboy AI Studio — Progress

## Product direction
A private AI filmmaking workspace combining an AI creative companion, scriptwriting, shot planning, character/location continuity, image generation and video generation. Used to produce videos for a monetized YouTube channel on a small budget: free tiers where possible, otherwise pay only for rented GPU time running open, commercially licensed models.

## Implemented
- [x] Next.js + TypeScript application scaffold, ESLint flat config
- [x] Dark cinematic responsive interface: pinned sidebar, sticky topbar, only main content scrolls; mobile sticky nav strip; tokenised typography scale
- [x] **Persistent local storage:** project documents and uploaded files on disk under `data/projects/<id>/` (atomic writes, `.bak` copy, revision-based conflict detection)
- [x] One-time import of the previous browser-only (localStorage) project, converting base64 images to uploaded files
- [x] **Project management:** create, open/switch (sidebar switcher), rename, delete (with files)
- [x] **Project dashboard:** counts, progress bars computed from data (shots done / fully specified / continuity-linked, characters & locations with references), shot status breakdown, recent activity log
- [x] **Script studio:** multiple scripts per project, screenplay editor, scenes with slugline, title, description, dialogue/action, characters and location; reorder/delete scenes; create scenes from INT./EXT. sluglines
- [x] **Scene & shot planner:** shots per scene with derived numbers (e.g. 2.3), description, framing, camera angle, camera movement, lighting, mood, duration, status, notes; edit, reorder, duplicate, delete, move between scenes; unassigned shots
- [x] **Character library:** name, description, physical appearance, clothing, personality, notes; multiple identity reference images with a primary image; wardrobe/appearance variations with their own images
- [x] **Location library:** description, architecture, environment, layout, lighting, must-not-change visual details; multiple master reference images; named camera angles with their own images
- [x] **Asset library:** upload images/videos/audio/documents; search, type filter, unused filter; rename, tags, notes; "used by" list; link to characters, variations, locations, angles and shots; unlink; download; delete (file removed from disk)
- [x] **Continuity management:** shots link characters (+ wardrobe variation), location (+ camera angle) and extra reference files; persistent reference records; structured `ContinuityBundle` (src/lib/continuity.ts) used to choose and send reference images
- [x] Project JSON export

### AI engine
- [x] Provider-independent AI layer (server-side adapters with capability descriptors, `/api/providers` status)
- [x] **AI Companion:** multi-turn chat persisted per project (multiple conversations), live project context, scene focus, mic dictation and spoken replies (browser speech APIs), proposals reviewed before applying
- [x] **AI Script Assistant:** story ideas, loglines, outline, complete script, improve script, scene breakdown, rewrite dialogue, improve scene, shot list, character/location suggestions; review/apply with confirmation before any overwrite
- [x] **Text-to-image / image-to-image** with aspect ratio, size, steps, seed, guidance, count; outputs saved to the asset library and linked to the shot as takes; regenerate / iterate / use as source
- [x] **Reference-conditioned generation:** shot characters (+ wardrobe), location (+ angle) and shot references sent as real images to models that support it; text-only models clearly labelled
- [x] **Image-to-video / text-to-video** with duration, aspect ratio, resolution; start frame from generated or uploaded images; saved to project + shot
- [x] Generation jobs with status, progress, errors, retry; paid providers require explicit cost approval (enforced server-side)

- [x] **Voice Studio (text-to-speech):** narration/dialogue to WAV, load text from scenes, attach to a shot, voice + speed (Kokoro) or style direction + expressive tags (Gemini), history with players, download, retry; outputs saved to the asset library and shot takes
- [x] **Free local TTS:** Kokoro-82M on the CPU (English, unlimited, Apache-2.0), tested end to end
- [x] Hindi TTS via Gemini 3.8 Flash TTS (free tier), with automatic Hindi detection in the UI

- [x] **Story Cuts:** narrated stories over existing footage (free stock clips, public-domain films). ffmpeg scene detection (range + sensitivity, short scenes merged, long ones split, keyframes) → AI scene descriptions from keyframes (Gemini vision, batched, partial results kept) → AI story with per-scene word budgets in 7 styles + custom direction (editable, reorder/skip scenes) → Kokoro voiceover (cached per line) + ffmpeg render to 1080p30 MP4 with film audio ducked under the voice; saved to the asset library
- [x] **Resilience + timing:** AI text calls retry when the provider is busy (5/15/40 s, then Gemini's lighter fallback model); stock mode continues from bracket notes if the AI is down; Story Cuts shows a live ⏱ elapsed time for running steps and "took m:ss · started at" on every activity card
- [x] **Story Cuts stock mode ("My script + free stock clips")**: Pixabay (preferred; 24 h search cache, fresh links by id) or Pexels. Paste a script with bracket notes like (Clips: …) / (Images: …) → lines + stock searches (AI, or straight from the notes without a key; movie references become generic shots) → best clip downloaded per line (≤1080p MP4, photos get a slow zoom), 3 alternatives + per-line search to swap, credits list for the description; tested with the real example script against a simulated Pexels
- [x] **Glow polish:** kept the dark cinematic gold design; added a cinematic teal second accent, soft glows on the active section, main buttons, progress and running jobs, brighter grey text, larger type (base 17 px, minimum 13 px) and DM Sans headings instead of the Playfair serif
- [x] **AI Companion cancel + wait timer:** Cancel stops the request on the server too (also during busy-retry waits; nothing is saved); "Thinking… N s" with a busy hint after 15 s
- [x] **Jobs survive `next dev` recompiles:** running-job maps, the Story Cut queue, file locks and the Kokoro model live in `processState` (globalThis), so a recompile no longer marks a running job "interrupted"
- [x] **Mix clips from all my videos** (Story Cuts script mode, on by default with 2+ videos): the AI sees which video each scene is from and spreads picks evenly (max 2 in a row from one video); if it still favours one video, Wonderboy swaps in random unused scenes from the least-used videos and says how many. The notes show clips per video. Scene detection gives each video a fair share of the 400-scene limit (keeping its longest scenes) instead of failing, skips a file added twice, and a failed run's error now shows under the button
- [x] **Voice previews** (Voice Studio and Story Cuts): a ▶ Preview button next to the voice picker plays a short sample of that voice without creating a voiceover. Each sample is made once on the first click (Kokoro: a few seconds, local and free; Gemini: one free-tier request) and cached in `data/voice-previews/`. Replaces Voice Studio's “Try this voice”, which ran a full job and saved a file
- [x] **Edit in Kdenlive** (Story Cuts render step; Nov 2026): builds the same edit as the MP4 render as a Kdenlive project (V1 clips, A2 voice lines, A1 film sound with a volume effect at the cut's level, a guide with the narration at every line) plus an .srt caption file, and opens it in Kdenlive (Flatpak detected automatically). Voice generation can be skipped to export clips with script-estimated timing and add audio in Kdenlive; normal mode reuses earlier voice recordings. For script cuts, **AI choose clips & open in Kdenlive** rechecks the chosen scene and up to two alternatives per line (including options from other videos) using the creator's direction, saves the new choices, and builds the timeline. Script order and voice timing stay fixed; when a source ends early, the timeline holds its last frame instead of showing black.
- [x] **Find footage online** (Story Cuts script mode, step 2; Nov 2026): footage notes (films, styles, places, links) + script → AI plans 3–8 searches (editable; works from your notes without an AI key) → YouTube (yt-dlp, optional Creative Commons filter) and Internet Archive results with thumbnail, length, channel and licence; length filter; tick → download at 720p/1080p/1440p/2160p into the Video Library (collection named after the story) → added to the story automatically, then “Find clips for my script” matches them. Search planning/results appear both in Story Cuts Activity and inline here with live progress, status and elapsed time. All Story Cuts background jobs now have Cancel controls, stopping provider requests and media subprocesses where supported; downloads run one at a time with progress, cancel and retry. A video already in the library is never downloaded twice; non-CC/public-domain picks ask first. Internet Archive downloads use archive.org's API (no yt-dlp). The Video Library tab also has “Download from links”. An “Install latest yt-dlp” button installs the official release into `data/bin` (Ubuntu's 2024 yt-dlp can search YouTube but can't download)
- [x] **Video Library** (new tab, shared by all projects; Nov 2026): upload big films straight to disk (streamed, up to 8 GB each, progress bar, same name + size = skipped as duplicate), collections (create/rename/delete; deleting keeps the videos as unsorted), tags, notes, licence (own / public domain / Creative Commons / free stock / copyrighted / not checked, with a monetization hint), source link and credit; search, licence filter, sort, multi-select to move, add to project or delete. "Add to this project" and Story Cuts' **From Video Library** button hard-link the file into the project (no extra disk space; deleting either side never breaks the other); "Add from this project" puts existing project videos into the library. Story Cuts reuses a library video's saved scene scan (scenes, keyframes, AI descriptions) in every project when the whole video is used at the same sensitivity, and saves new scans/descriptions back. Verified with curl on a synthetic clip: upload, duplicate, edits, Range, hard links, scan saved on the first detect and reused on the second, delete. Browser UI not click-tested
- [x] **Fixed: server crash while watching clips.** Seeking or switching videos cancels the browser's download; the file route's `Readable.toWeb` stream then threw an uncaught error that stopped the server (videos stuck at 0:00, launcher window closing). Replaced with `fileStream` (cancel-safe); tested with 50 cancelled range downloads and byte-exact output. Line pictures now show the first frame of the piece used (`still` route, cached); the launcher logs to `data/logs/server.log` and stays open if the server stops unexpectedly
- [x] **Resume failed Story Cut runs:** a Resume button on failed/interrupted jobs (e.g. after shutting the laptop down) continues where it stopped: scenes, descriptions, lines and checked clips are kept; describing skips described scenes, checking skips checked lines, renders reuse recorded voice lines. Fixed: a video added twice made every “Find clips” rescan all videos and redo every description
- [x] **Check clips with AI** (Story Cuts script mode; last step of “Find clips”, or its own button): the AI looks at real frames (about one per 1.5 s) of each line's chosen scene and up to 2 alternatives, keeps the one that shows the line best, pins the second where the moment starts, and rates the fit (good / loose / poor badge). The render and the preview use exactly that piece; ◀ Earlier / Later ▶ moves it by 0.5 s. Matching also now reads scene numbers the AI writes as “Scene 12” / “12 [video 3]” (before, those were dropped and every line got a random clip). Not live-tested against Gemini yet
- [x] **Prompt-driven Kdenlive edit** (script mode): compares up to three available suggestions per line and selects the best unique clip, preserving script order and narration timing. The default blueprint requests warm, playful music and subtle script-matched SFX wherever they fit naturally, without the former eight-effect default cap or an effect on every line; creators can paste exact cues or adjust the tone. Uploaded audio becomes separate editable Kdenlive tracks; text overlays are added only when requested. By default, a local CPU CLAP model compares up to three 10-second samples per audio file against cue descriptions (first use downloads about 160 MB, Apache-2.0; audio remains local); turn this off to match filenames, tags and notes only. The local model ranks sound similarity rather than producing a full transcription or guaranteed match, so review selections. Approximate karaoke highlights and short dip-to-black transitions are also available. Phrase timing is estimated from speech duration, not forced alignment; review the result in Kdenlive. A source tail is filled with its last frame, and the AI sees footage stills rather than full motion.
- [x] **Story Cut activity logs:** running jobs show a timestamped history of progress updates (including AI retries and local audio-model steps); recent job logs remain available after completion.
- [x] **AI Kdenlive retry:** failed or cancelled edits can be retried with saved progress. A line keeps its completed clip review while its text, scene and fit are unchanged since the failed attempt (a scene picked by hand since then, or an edited line, is reviewed again; offset nudges are kept), and only the remaining lines are reviewed; a validated Gemini blueprint is persisted before local audio analysis and reused when its prompt, timeline and audio candidates still match.
- [x] **Blueprint validation before audio analysis:** validate AI-generated cues before starting the slower local audio matcher. Music timings are clipped to the actual edit duration and volume/fade values to supported limits; any adjustments are included in the exported job notes.
- [x] **One-button "Find clips for my script"** (default for new story cuts): paste script → add film → one background job runs scene detection (reused unless sources changed or "scan again"), AI watching, casting (if no cast) and matching, with step progress; each step's result is kept if a later step fails
- [x] **Story Cuts script mode ("I have a script"):** paste a narration script → AI suggests a cast (script character = recurring person in the footage, editable) → AI splits the script into lines and picks up to 3 matching scenes per line (no scene used twice as first pick) → swap via suggestions or a scene picker, edit/reorder/add lines → render follows the voice (each line's scene trimmed or run on). Using one film keeps characters consistent
- [x] **Your GPU (ComfyUI) image providers:** Z-Image Turbo (fast text-to-image, up to 1920×1088) and Qwen-Image-Edit 2511 (up to 3 reference/source pictures, fast Lightning mode or full steps). No per-image cost
- [x] **Settings → ComfyUI GPU:** paste the pod address (saved in `data/settings.json`, no restart), optional auth header, connection test showing GPU, VRAM, ComfyUI version and missing model files with copyable download commands

### Integration status (see docs/PROVIDERS.md)
| Integration | Status |
|---|---|
| Gemini text (chat + assistant) | Implemented; works once `GEMINI_API_KEY` is set (free tier). Not yet run against a live key |
| OpenAI-compatible text (HF router, Groq, OpenRouter, Cloudflare) | Implemented; generic, not live-tested |
| Cloudflare FLUX.2 klein/dev (references) and FLUX.1 schnell | Implemented; error path verified with fake credentials; needs a real token to confirm success path |
| Gemini Nano Banana image (paid) | Implemented against current Interactions API docs; needs billing; not live-tested |
| Gemini Omni Flash video (paid) | Implemented against current docs; needs billing; not live-tested |
| fal.ai Kling / Wan video (paid) | Implemented against queue API docs; needs credits; not live-tested |
| Hugging Face Inference Providers (images/video) | Not implemented (no free credits for free accounts since Oct 2026); HF usable for text via OpenAI-compatible |
| Kokoro local TTS (English) | **Working** — verified end to end (12.9 s WAV in 44 s incl. model load on an i5-7200U, ~1 GB peak RAM) |
| Gemini TTS (Hindi + multilingual, free tier) | Implemented against current docs; not live-tested |
| ComfyUI on your GPU (Z-Image Turbo, Qwen-Image-Edit 2511) | Implemented against the official ComfyUI templates; tested against a simulated ComfyUI server; **not yet run on a real GPU** |
| Story Cuts (ffmpeg + Gemini vision + Kokoro), story and script modes | Detect, render (both modes, silent sources, voice cache) verified end to end on synthetic clips; describe/cast/match/story verified against a mock OpenAI-compatible model; **Gemini not live-tested** |
| Free video generation | Unavailable — no integrated provider offers it |

## Next: self-hosted GPU generation (step 1 built)
Decided Nov 2026. Goal: generate images and video with **open, commercially licensed models on a rented GPU**, paying only for GPU time instead of per-image/per-second API fees. Output is for a **monetized YouTube channel**, so licences must allow commercial use. Budget: **$50/month max** for now (may grow with channel revenue).

- [ ] **Setup (with the user, once):** RunPod account with prepaid credit ($10–20 at a time, auto-reload off), ~100 GB network volume for models, ComfyUI pod, model download script
- [x] **"Your GPU" provider (ComfyUI adapter), images:** Z-Image Turbo text-to-image + Qwen-Image-Edit 2511 reference editing, in the existing Image Studio, job system and shot takes
- [ ] First real session on RunPod: verify workflows, measure speed and cost per image
- [ ] ComfyUI video: Wan 2.2 image-to-video / text-to-video
- [ ] **Secured connection** to ComfyUI (it has no built-in auth)
- [ ] **GPU cost controls in the app:** start/stop pod with hourly price shown, live session cost meter, auto-stop after 15 idle minutes, monthly budget cap that blocks starting the GPU once reached
- [ ] **Per-character LoRA training** on the rented GPU (most reliable consistency; later phase)
- [ ] Optional later: RunPod Serverless (no idle cost) once usage is steady

Planned models (all Apache 2.0 — licences to be re-verified before download):
| Job | Model |
|---|---|
| Images | Z-Image Turbo (built), Qwen-Image |
| Consistency edits with multiple reference images | Qwen-Image-Edit |
| Image-to-video / text-to-video | Wan 2.2 |
| Free quick drafts | FLUX.1 [schnell] / Cloudflare (already integrated) |

Avoid models whose licences restrict commercial use (e.g. FLUX dev-class weights) for production work.

Budget estimate (to be replaced by real numbers after the first session): ~$7/month model storage + ~$40 GPU time (RTX 4090 ≈ $0.34–0.69/hr) ≈ 60–100 GPU hours; ≈ $3–8 per YouTube video (≈150 images + 40 five-second clips) → ≈ 5–10 videos/month. Free tiers stay in use: Gemini for chat/scripts, Cloudflare for drafts. Paid APIs (Gemini image/Omni, fal.ai) remain optional, opt-in fallbacks.

## Not yet implemented
- [ ] Live verification of each provider adapter with real credentials
- [ ] Guaranteed visual consistency (not claimed; would need identity training/LoRAs or stronger models)
- [ ] Cancel running generation jobs; durable job queue that survives server restarts
- [ ] Streaming chat responses
- [ ] Project import (JSON + files) and full backup/restore
- [ ] Orphaned upload cleanup
- [ ] Voice conversation / realtime audio
- [ ] Live test of YouTube downloads with the new yt-dlp (search is tested)
- [ ] **Full prompt-based editing.** The first step is implemented for script cuts: prompt-guided clip choice, metadata-only music matching, karaoke highlights, short fades, and Kdenlive export with order and narration timing preserved. Still planned: review/revise the edit plan with another prompt and apply it in the MP4 renderer. The AI judges footage from still frames and music metadata, so edits need review; exact word alignment, colour grading, tracking and complex animation are out of scope initially.
- [ ] Timeline editor and export pipeline
- [ ] Authentication, multi-user, cloud storage and deployment
- [ ] Automated tests

## Important limitations
This is a functional single-user local workspace, not a finished production system. Data is stored on the machine running the server (`data/`, git-ignored) and should be backed up manually. AI generation runs only with your own provider keys; paid providers ask for approval every time and no free video option exists. Saving the same project from two tabs is detected (conflict banner) but not merged. Do not put API keys in client-side code.

## Development rule
Update this file after every meaningful change. Keep provider integrations behind server-side adapters. Never trigger paid GPU inference without an explicit user action and clear cost indication.
