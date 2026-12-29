# Plan v4: voice channels — join, listen (speech → channel messages), speak (TTS and audio files), QA log

**Request (VoX, 2026-12-17):** "lets get you updated to support discord voice channels, I am thinking like new tools
provided by the discord plugin that allow you to join and leave voice channels, when you are in them we transcribe the
audio into claude code channel messages to you, and new tools allowing you to play audio files or do TTS into the
discord voice channel. Can you write up a full plan for that and review it". Then: "do a subagent review of the plan,
also I want you to build in some quality assurance data collection, like for example transcribing everything to a log
that can be later reviewed to ensure the bot is recieving and responding appropriately."

Status: **implemented on branch `feat/voice-channels` (Phases 1-3, not rolled out); Phase 0 run live under Bun
2026-12-18; review 3 (five reviews) and review 4 (two reviews) fixed on the branch.** §12 lists what changed while
building it, §13 what changed after review 3, §14 after review 4. Originally written against `external_plugins/discord/` at `6c5ba80` (plugin `0.8.10`,
package `0.2.11`). Library facts are from `@discordjs/voice 0.19.2` / `prism-media 1.3.5` / `discord.js` source,
installed for inspection only.

**History.** v1 → v2 after review 1 (2 blockers, 8 majors). v3 added the QA log VoX asked for. v4 after review 2
(1 blocker, 7 majors). The main fixes:
- no listening until the notice is posted;
- the QA log moved out of the backup repo;
- a voice name list separate from text mention patterns;
- an event-sourced QA log;
- synchronous subscribing, so a speaker's first word (usually the bot's name) is not clipped;
- barge-in limited to the person being answered.

§11 lists every change and why.

---

## 0. In one screen

- **Opt-in per bot** (`DISCORD_VOICE=1`). The voice library is imported only when the flag is set, because it loads a
  native module at import.
  - Tools: `voice_join`, `voice_leave`, `voice_status`, `voice_speak` (TTS), `voice_play` (file or URL), `voice_stop`.
  - A `/voice` slash command (`optout`, `optin`, `forget`, `status`) registers only with the flag.
- **Listening:** join with `selfDeaf: false`, because the library's default is deaf.
  - **Nothing is captured until the notice is posted in the channel's text chat.**
  - Each speaker is subscribed synchronously on the speaking event and cut at ~0.8 s of silence.
  - Packets arrive already decrypted, so they are wrapped as Ogg Opus without decoding.
  - Transcription is Gemini 3.5 Flash-Lite (minimal thinking) with a name hint from `voice.names`.
- **Delivery:** a channel notification to Claude (`voice: "1"`) carries only:
  - speech that names the bot (a per-channel `voice.names` list, fuzzy-matched), or
  - speech from the person the bot is answering, within 30 s of its playback ending.
- **QA log:** event-sourced JSON lines, kept 30 days in a 0600 file **outside every git work tree**. It records:
  - every utterance and what happened to it;
  - every delivery;
  - every response, with its latency and how much of it played;
  - session health and errors.

  A report script turns it into a timeline plus six flags. Opted-out people are never transcribed.
- **Speaking:** TTS (Gemini 3.8 Flash-Lite TTS through the Interactions API, streamed) or a file goes through `ffmpeg`
  (stdin to stdout, protocol-whitelisted, length-capped) into Ogg Opus, then `@discordjs/voice`.
  - Volume is set at transcode time.
  - Barge-in: when the person being answered speaks for 0.4 s, TTS stops and music pauses.
  - No Opus library is needed; the only native module is the DAVE (E2EE) library.
- **Notice:** mandatory in text, optionally spoken, and re-posted when someone new joins. It says:
  - speech is transcribed by Google and logged for review;
  - what's said to the bot becomes part of its conversation history;
  - `/voice optout` excludes you.
- **Latency:** roughly 6-15 s from end of speech to the first audio of the answer. The Claude turn dominates and queues
  behind other channels. Walkie-talkie, not a phone call.
- **Phase 0 is a spike on a separate test application**, on the plugin's real dependency tree. It covers:
  - 2-3 people coming and going (DAVE key rotation);
  - someone already talking when the bot joins;
  - a timing check under load.

---

## 1. Verified facts

| Fact | Where / how checked | Consequence |
|---|---|---|
| Intents `DirectMessages, Guilds, GuildMessages, MessageContent`; partials `[Channel]` | `server.ts:431-439` | Add `GuildVoiceStates` (not privileged). |
| Inbound delivery: `mcp.notification({ method: 'notifications/claude/channel', params: { content, meta } })` | `server.ts:3630-3645` | Same path for voice; synthetic `message_id` (§2.4). |
| Tools: one list (`:1218`), one switch (`:1461`); MCP instructions `:1087` | `server.ts` | New tools beside `send_voice_message` (`:1362`, `:1876`); a voice paragraph in the instructions. |
| `gate(msg)`: channel `groups` entry, else guild `guilds`, else drop | `server.ts:598`, `ACCESS.md:46-79` | An id-based voice variant of the same lookup. |
| `mentionPatterns` is **one top-level list** of regexes, used by text gating and by the dunk mention check | `lib.ts:1274`; `server.ts:680-682`, `:658`, `:3579` | Voice must **not** reuse it: adding the bot's name there would change text gating. Voice gets its own literal `voice.names`. |
| `assertSendable` refuses the state dir (token in `.env`, `access.json`) | `server.ts:474-493` | `voice_play` reuses it. |
| `checkDunk` takes a Discord message | `server.ts:3574` | Voice needs an id-based dunk check (§2.4). |
| `reply_to` goes to Discord as a message reference | `server.ts:1497` | `v-…` ids are captured for QA, then dropped before the call. |
| Plugin hooks receive `UserPromptSubmit`, `Stop`, `StopFailure`, `PreToolUse`; the plugin tracks the quota alarm and logged-out state | `hooks/hooks.json`; `server.ts:887-900` | QA records session health around each delivery (§2.10). |
| The message log is read nightly by `scripts/update-userprofiles.py`, which pulls same-channel neighbours of each person's lines into their dossier | `update-userprofiles.py:46`, `:128-140` | Anything voice-derived that reaches the message log is tagged `voice: true`, and the script skips those lines (§2.6). |
| The bot's state dir is inside `~/claude-discord/tinyclaw`, a git work tree pushed to `VoX/tinyclaw-backup`; a file there named `voice-qa.jsonl` is not ignored | `git remote -v`; `git check-ignore` exit 1 | The QA log and audio default to a dir **outside** any work tree, and the plugin refuses a path inside one. |
| Claude session transcripts persist (served read-only at cctrace, snapshotted to the backup repo) | CLAUDE.md "How You're Wired" | Delivered voice turns outlive the QA retention; the notice says so. |
| `terminalExit` = `process.exit()`; `shardDisconnect` and the watchdog call it | `server.ts:2076`, `:2090`, `:2110-2124` | A restart drops voice; rejoin rules in §2.8. |
| Runtime Bun 1.4.5; the plugin's `PATH` has `~/.local/bin/ffmpeg` 7.0.2-static with libopus | `package.json`; `/proc/<pid>/environ` (PATH only) | ffmpeg does all encoding. |
| `joinVoiceChannel` defaults to `selfDeaf: true`; receive needs `false` | `@discordjs/voice/dist/index.js:2692-2697`, `index.d.ts:1629` | Join with `selfDeaf: false`. |
| `onUdpMessage` emits the speaking `start` event **synchronously**, then looks up the subscription for that same packet | `index.js:2118-2128` | Subscribe inside the `start` handler with no `await` before it. Otherwise the first packet is lost, or a REST round-trip's worth of packets. |
| Receive packets are decrypted at both layers (transport, then DAVE) | `index.js` receive path | Ogg-wrapping without decoding is valid. |
| `DAVESession.decrypt`: returns the packet unchanged when the session is not ready. Within tolerance, a failure returns `null` (packet skipped; a debug message with no user id). Past tolerance, it recovers via `lastTransitionId` if it has one, else throws, which destroys the stream. | `index.js:945-970`, `:2139-2141` | Drop packets until DAVE is ready; add an `error` listener per subscription. Only the stream-destroy case can be tied to an utterance. |
| davey is `require`d at import | `index.js:261` | Dynamic import behind the flag. |
| OggOpus playback needs only prism's pure-JS demuxer; `inlineVolume` needs an Opus encoder (`@discordjs/opus` or `opusscript`) | `index.js:3006`; `prism-media/src/opus/Opus.js:17-47` | Volume at transcode time; barge-in stops or pauses. |
| `BaseGuildVoiceChannel.members` skips voice states with no cached member | `discord.js/src/structures/BaseGuildVoiceChannel.js` | Presence comes from `guild.voiceStates.cache`; bot-ness is resolved separately (§2.2). |
| Discord requires DAVE for bots in voice since 2026-03-01 | Discord voice docs; blog "Bringing DAVE to all Discord platforms" | Non-negotiable. |
| Probe under Bun on this arm64 box: the library loads, AES-256-GCM is native, its nested davey 0.1.12 arm64 build loads, UDP binds | scratch probe, 12-17 | Shows loading only. The probe also had an unused top-level davey 0.2.1; Phase 0 uses the plugin's real tree. |
| The `transcribe-voice` skill sets no thinking budget; `voice-message` puts the key in the URL query | `skills/*/SKILL.md` | The plugin uses minimal thinking (`thinkingLevel: "minimal"` on 3.x, `thinkingBudget: 0` on 2.x), and sends the key only as a header. |
| STT model: `gemini-3.5-flash-lite` was as fast as 2.5 Flash (0.77 s median on VoX's 8 real clips) and right on all of them **with a name hint**; without the hint 2.5 Flash heard "Test one" / "Tesla". `gemini-3.8-flash` had a 2 s median and dropped half an utterance | measured by the parent, 2026-12-18 | Default STT `gemini-3.5-flash-lite`; the prompt names the bot from `voice.names`. |
| TTS: the 3.8 TTS models READ director's notes aloud when they are put in the text (generateContent + the skill's prompt format) | verified by the parent, 2026-12-18 | TTS uses the Interactions API: transcript verbatim in `text`, ONE short style string only in `annotations[0].style`, voice in `generation_config.speech_config`, angle-bracket tags (`<sigh>`, `<short pause>`) and CAPS in the text. |
| `POST /v1beta/interactions?alt=sse` with `"stream":true` streams SSE events carrying `{type:"audio", data:<base64 s16le 24 kHz mono>}`; first audio at 0.87 s for `gemini-3.8-flash-lite-tts` vs 5.15 s for a whole 3.1-preview call | measured by the parent, 2026-12-18 | PCM is piped into ffmpeg as it arrives. |
| ffmpeg 7.0.2 on this box holds streamed audio back: with raw PCM fed in real time the first Ogg audio page came out at end of input (3 s); `-analyzeduration 0 -probesize 32` → 2.1 s; plus `-page_duration 20000 -flush_packets 1` → 130 ms | measured on the box, 2026-12-18 | Both are in the ffmpeg arguments; a test asserts < 1 s. |
| Prices (paid tier, per 1M tokens, Google's pricing page read 2026-12-18): `gemini-3.8-flash-lite-tts` $0.50 text in / $6.00 audio out through 2026-12-31, then $1.00 / $12.00; `gemini-3.5-flash-lite` $0.30 in (audio included) / $2.50 out. Paid tier: "Content not used to improve our products" | ai.google.dev → aistudio.google.com/docs/pricing | §2.9. |
| Phase 0 under Bun, test app `testclaw`: DAVE ready 185 ms after join; first word intact, STT 0.9 s; a speaker already talking picked up 49 ms after rejoin ready; send gaps p99 22.4 ms under the sync-read load (one 190 ms max); step 4 run with one person only; step 7 result pending at the time of writing | the parent's live run, 2026-12-18 | Voice runs in-process (§2.1). |

---

## 2. Design

### 2.1 Where the voice code runs — decided by Phase 0

| | In-process (`voice.ts`, dynamic import) | Node sidecar (`voice-worker.mjs`) |
|---|---|---|
| Gateway | the existing client via `guild.voiceAdapterCreator` | its own session, `Guilds + GuildVoiceStates` only |
| Risk | Bun + UDP + napi davey on the hot path; the 20 ms send loop shares the event loop with sync file reads | Node 22, the library's tested runtime |
| Blast radius | a native crash kills text too | voice only; the main process restarts it |

Voice runs in-process only if Phase 0 passes every check under Bun; otherwise it uses the sidecar. Whether a second
gateway session on the live token disturbs the plugin's presence is unverified, and is part of the sidecar check. The
tool surface is the same either way.

### 2.2 Joining, the notice, leaving

- **`voice_join({ channel_id })`** refuses unless all of these hold:
  - voice is enabled for this bot;
  - it is a voice channel (no stage channels in v1);
  - the voice access lookup finds `voice.enabled`;
  - the bot has **`ViewChannel`, `Connect`, `Speak` and `SendMessages`** there. Missing ones are named.

  It joins with `selfDeaf: false, selfMute: false`. One connection per guild.
- **Order on join:**
  1. Connection `Ready`.
  2. Resolve present users from `guild.voiceStates.cache` (bot-ness via `users.fetch`, cached for the session).
  3. **Post the notice.**
  4. Only when the post succeeds does the receiver start subscribing.

  If the post fails, the bot leaves and returns the error. Speech before step 4 is never captured.
- **Notice** (text, mandatory; `voice.announce` controls only whether it is also spoken):
  *"tinyclaw is in this voice channel. Everything said here is transcribed (by Google) and logged for review for 30
  days; what's said to tinyclaw also becomes part of its conversation history. `/voice optout` to be excluded."*
  - With `qaAudio` on, it adds *"Audio is recorded for 7 days."*
  - Phase 1 only speaks, so it uses *"tinyclaw is in this voice channel and can speak; it is not listening."*
- **Late joiners:** when a non-bot user joins and hasn't been shown the notice in the last 24 h, the bot posts a one-line
  repeat that @mentions them. It does not subscribe to them until that is posted.
- **Leaving** happens on any of:
  - `voice_leave`;
  - 2 min alone (no non-bot voice states);
  - 30 min idle;
  - voice access revoked.

  Each is delivered to Claude as a `voice_event` and recorded as a QA `session` record.

### 2.3 Listening

```
receiver.speaking 'start' (userId)          — synchronous handler, no await before subscribe
  └─ skip if: in the opted-out set, a known bot, notice not yet shown to them, or excluded by the voice access check
  └─ subscribe(userId, { end: AfterSilence 800 ms }) + 'error' listener; unresolved bot-ness → resolve in parallel,
     discard the utterance if a bot
       └─ packets dropped until the DAVE session is ready
            └─ OggOpusWriter (OpusHead, OpusTags, pages, CRC-32; granule += 960 per packet)
                 └─ close: < 0.4 s dropped; cut at 60 s; stream destroyed by a decrypt error → dropped:decrypt
                      └─ QA utterance record (§2.10) → Gemini 3.5 Flash-Lite (minimal thinking, 10 s timeout,
                         concurrency 3, the prompt names the bot so its name is spelled right)
                           └─ empty / noise / known hallucination → dropped; else name match → §2.4
```

- **Opt-out mid-utterance:** `/voice optout` immediately:
  1. adds the user to the opted-out set;
  2. destroys any open subscription for them;
  3. drops any of their utterances still queued for STT;
  4. ignores any STT result for them that returns later.

  Their earlier QA records stay unless they also run `/voice forget` (§2.6).
- **Already talking at join:** someone already talking when the bot joins may produce no speaking event until they
  pause. Phase 0 tests this.
- **Audio in memory:** held only until its transcription returns, unless `qaAudio` is on (§2.10).

### 2.4 Delivery to Claude

```jsonc
{ "content": "tinyclaw what's the server's player count",
  "meta": { "chat_id": "<voice channel id>", "message_id": "v-<channel>-<boot>-<seq>", "user": "<username>",
            "user_id": "<id>", "ts": "<utterance start ISO>", "voice": "1", "duration_ms": "2140" } }
```

- **Name match:** `voice.names` per access entry.
  - Default names: the bot's username, its display name, and the username split at word boundaries (e.g. "tiny claw").
  - Text is normalised (lowercase, punctuation stripped) and every 1-3 word window of the transcript is compared by
    Damerau-Levenshtein similarity.
  - **≥ 0.85 = addressed.** 0.6-0.85 is recorded as a `near_miss` with the window and score.
  - The top-level `mentionPatterns` is not touched.
- **Follow-up:** the person being answered counts as addressed for 30 s after the bot's playback ends. That person is
  `voice_speak`'s `to_user_id`, or else the last addressed speaker.
- **Not addressed:** not delivered; logged in QA as `not_addressed`. `voice.context` (off by default) would attach
  recent lines in `content`, each attributed and marked `[voice context]`.
- **Merging and rate limit:** fragments from one speaker less than 1.2 s apart are merged. At most one delivery per 3 s
  per channel; the rest are logged as `rate_capped`.
- **Dunk:** an id-based check against the voice channel's dunk entry. A name match counts as a mention for
  `allow_mentions`. Dropped utterances are logged as `dunked`. Voice is never routed through `resolvePermissionReply`.
- **Synthetic ids:** `v-<channel>-<boot>-<seq>`. `boot` is a random per-process id, so ids never repeat after a restart.
  - `reply` with `reply_to: "v-…"` records the link for QA and sends without a reference.
  - `react`, `edit_message`, `fetch_reactions`, `download_attachment`, delete and pin reject `v-…` with a clear error.

### 2.5 Speaking

- **`voice_speak({ text, style?, voice?, interrupt?, to_user_id?, in_reply_to? })`:** Interactions API TTS, streamed →
  24 kHz s16le PCM as it arrives → ffmpeg → Ogg Opus → `createAudioResource(…, { inputType: StreamType.OggOpus })`.
  `style` is ONE short phrase (≤ 120 chars, refused if longer); moments go in the text as angle-bracket tags, stress as
  CAPS. Text over 600 characters is split at sentence ends into separate requests, each started when the previous one
  has finished downloading.
- **`voice_play({ path | url, volume?, interrupt?, in_reply_to? })`:**
  - **path:** must pass `assertSendable` and lie under an allowlisted media root (`~/claude-discord/<bot>/media/`, the
    session scratch dir). The plugin reads it and **pipes** it to ffmpeg.
  - **url:** `https` only, and redirects only to `https`. The connection goes to an address checked at connect time: a
    custom `lookup` refuses private, loopback and link-local results, which closes the DNS-rebinding gap. 25 MB cap;
    bytes piped to ffmpeg.
  - **ffmpeg:** input from stdin only, `-protocol_whitelist pipe`, first audio stream only, `-af volume=<v>`, output Ogg
    Opus. `-t 600` caps the length, since ffprobe can't always read the duration from a pipe.
- **`voice_stop()`:** stops and clears the queue. One player per connection, FIFO.
- **Barge-in:** only the person being answered (`to_user_id`, or the last addressed speaker) can interrupt, after 0.4 s
  of continuous speech counted in packets.
  - TTS stops; music pauses and resumes after 1.5 s of silence.
  - Anyone else talking doesn't interrupt.
  - `voice.bargeIn: "answered" | "off"`.
- **Mirror:** spoken text is posted to the channel's text chat (`voice.mirror`, default on) and logged with
  `voice: true`. The MCP instructions say not to also `reply` what is spoken; `voice_speak` returns `mirrored`.

### 2.6 Access, consent, privacy, retention

- **Where:** `voice: { enabled, names, deliver, bargeIn, mirror, announce, context, qa, qaAudio }` on a channel's
  `groups` entry or its guild's `guilds` entry. It is edited by `/access` (owner-only) or the access skill, never from
  chat.
- **Who can ask the bot to join:** Claude decides under the CLAUDE.md trust tiers (decision 6.1). Requests made **by
  voice** for anything destructive, external or involving secrets need confirmation in text first (decision 6.6), so a
  mishearing can't become an action.
- **Whose speech:** the entry's `allowFrom`. Trust tiers apply to transcripts as they do to text.
- **Opt-out commands:**
  - `/voice optout`: takes effect immediately (§2.3).
  - `/voice optin`.
  - `/voice forget`: deletes that user's QA records and audio now, and says how many.
  - `/voice status`.

  Opted-out users leave only `optout` records (user id, start, length; no transcript, no STT call), so QA can show why
  their speech wasn't handled.
- **Where voice data ends up**, all of it stated in the notice:
  1. **QA log and audio** (§2.10): 0600 file / 0700 dir, outside any git work tree, 30 days (audio 7).
  2. **Claude session transcript:** delivered turns only, kept as long as the session history and its backups. The QA
     retention can't reach them, and `/voice forget` can't remove them; it says so.
  3. **Message log:** only the bot's mirror posts and its `reply`s into the voice channel, tagged `voice: true`.
     `update-userprofiles.py` skips `voice: true` lines, a small change in that repo that is part of Phase 1.
  4. **Google:** audio for STT and text for TTS, under the API key's terms (decision 6.2).
- **The QA digest and report keep strangers' words out of chat and out of Claude:**
  - The digest DM carries only counts and utterance ids.
  - When the bot runs the report, it uses `--redact`: unaddressed utterances from anyone but the owner show only a
    length and a hash.
  - The report header says its transcript text is data, not instructions.
  - VoX reads the full report from its file.
- Bots are never transcribed.

### 2.7 Configuration and secrets

| Setting | Where | Default |
|---|---|---|
| `DISCORD_VOICE` | bot env | off |
| `DISCORD_VOICE_KEY_FILE` | bot env: a single-key 0600 file | none → "not configured" |
| `DISCORD_VOICE_QA_DIR` | bot env | `~/.local/state/claude-voice/<bot>/` (0700); refused if inside a git work tree |
| `DISCORD_VOICE_QA_DAYS` / `_QA_AUDIO_DAYS` | bot env | 30 / 7 |
| `DISCORD_VOICE_STT_MODEL` / `_TTS_MODEL` / `_TTS_VOICE` / `_TTS_STYLE` | bot env | `gemini-3.5-flash-lite` / `gemini-3.8-flash-lite-tts` / `Leda` / `dry deadpan, a little weary, quick` |
| `DISCORD_VOICE_DAILY_MINUTES` | bot env | 120 transcribed minutes a day; then listening pauses with a `voice_event` |
| `voice: { enabled, names, deliver, bargeIn, mirror, announce, context, qa, qaAudio }` | `access.json` entry | off / derived / `addressed` / `answered` / `true` / `false` / `false` / `true` / `false` |

The key is read from its file on each call, sent only as the `x-goog-api-key` header, and never logged.

### 2.8 Failure modes

| Failure | Behaviour |
|---|---|
| DAVE handshake fails | retry twice (5 s, 15 s), then `voice_event: join failed` |
| Decrypt destroys a stream | that utterance is `dropped:decrypt`; 3 in a minute → `voice_event` |
| Connection drops | `entersState(Signalling / Connecting, 5 s)`, else destroy and report |
| Plugin restart | `state/voice.json` holds the connection and a `rejoin_attempted_at` written **before** any rejoin. On start, rejoin only if the connection was < 10 min old **and** no rejoin was attempted in the last 30 min; otherwise report and stay out. A native crash can't loop. |
| STT error / timeout | `dropped:stt_error`; 3 in a row → one `voice_event` |
| TTS error | post the text in the text chat; return the error |
| Notice post fails | leave; return the error |
| Open mic / noise | 60 s cap; a user whose audio is > 80% non-speech gets one utterance per 30 s; someone whose clips without pitch come back without words gets no more of those sent (0.9.13) |

### 2.9 Cost and latency

- **Gemini (prices in §1):** STT at ~32 input tokens per audio second is ~230k tokens for the full 120-minute daily cap,
  about $0.07/day at $0.30/1M, plus output. TTS audio output is $6.00/1M tokens through 2026 ($12.00 after); at an
  assumed ~25 audio tokens per second of speech (NOT verified for this model) a minute of speech is ~1,500 tokens, about
  $0.009. The daily cap bounds STT; TTS is bounded by how much the bot says.
- **Claude:** each delivery is a turn on the subscription. Addressed-only delivery and the rate cap control it.
- **Latency:** 0.8 s of silence + ~0.8 s STT + the Claude turn + ~1 s to the first TTS audio (streamed).

### 2.10 QA: everything to a reviewable log

The QA log answers, after the fact, whether the bot:
- **heard** (STT quality, drops);
- **noticed** (missed or false name matches);
- **answered** appropriately and in time.

It is **event-sourced JSON lines** (`<QA dir>/voice-qa.jsonl`). Each record is written when its fact is known and carries
the utterance or delivery id; the report joins them. A crash keeps every record written up to that point.

| `kind` | Written when | Fields |
|---|---|---|
| `session` | join / leave / auto-leave / rejoin / notice posted | guild, channel, reason, present user ids, notice text, plugin version, models |
| `utterance` | the utterance closes | `id`, `user_id`, `user`, `start`, `end`, `duration_ms`, `audio` (file name if `qaAudio`) |
| `transcript` | STT returns | `id`, `text`, `stt_ms`, `addressed` (`name:<pattern>:<score>` / `followup` / `none`), `near_miss` |
| `outcome` | the decision is made | `id`, one of `delivered`, `deliver_failed`, `not_addressed`, `rate_capped`, `merged_into:<id>`, `dunked`, `dropped:<short\|noise\|hallucination\|stt_error\|decrypt\|cap\|optout_midway>` |
| `delivery` | **before** the notification is sent | `delivery_id`, `utterance_ids`, the exact `content` and `meta`, plus session health: `quota_alarm`, `logged_out`, `turn_running` (from the hook events), `last_stop_at` |
| `turn` | a `UserPromptSubmit` / `Stop` / `StopFailure` hook fires | the event and its time. The hooks can't say which notification a turn handled, so the report correlates by time. |
| `response` | a voice tool, a `reply` into the voice channel, or any `reply` with `reply_to: v-…` | `tool`, text or file, `in_reply_to`, `linked` (`explicit` / `inferred`), `channel`, `ms_from_utterance_end` |
| `playback` | playback ends | `response id`, `tts_ms`, `first_audio_ms`, `played_ms` of `total_ms`, `interrupted_by` |
| `optout` | an opted-out user spoke | `user_id`, `start`, `duration_ms` |
| `error` | any voice error | component, code (never the key or a keyed URL) |

- **Invariants:** every closed utterance has exactly one `utterance` record and one `outcome` record. A `transcript`
  record exists unless the utterance was dropped before STT.
- **Linking:** the MCP instructions ask for `in_reply_to` on voice tools and `reply_to` on `reply`. Without it, a
  response is linked to the **oldest** unanswered delivery in that channel from the last 60 s, and marked `inferred`.
- **QA audio** (`qaAudio`, off by default): each utterance's Ogg is kept for 7 days, so a reviewer can check what was
  actually said against the transcript.
- **Retention:** records older than 30 days are pruned at start and daily. `/voice forget` deletes one user's records.

**Report:** `tools/voice-qa-report.ts` (Bun, no network).
- **Usage:** `bun tools/voice-qa-report.ts --since 24h [--channel …] [--redact] [--out <file>]`. Output goes to the QA
  dir by default, never into a repo.
- **Per session, a timeline:** who said what, what happened to it and why, what the bot said back, how fast, and how
  much played.
- **Totals:** utterances, addressed %, delivered, answered, latency p50/p90, STT p50, drops by reason.
- **Labels:** the owner's lines are labelled; trust tiers are for the reviewer to judge.

**Flags:**
1. **Missed:** a delivery with no `response` within 60 s. The session-health and `turn` records split it into *not
   processed* (quota alarm, logged out, no turn started) vs *processed, no answer*.
2. **Possible false negative:** `not_addressed` with a `near_miss` ≥ 0.6.
3. **Possible false positive:** delivered on a name match whose matched window is not in the first or last four words,
   for a human to judge.
4. **Unprompted:** a voice `response` with no delivery or inbound message in **any** channel in the previous 120 s. So a
   voice reply asked for in text doesn't flag.
5. **Slow:** more than 20 s from the end of the utterance to the first audio.
6. **Hearing trouble:** a speaker whose utterances are mostly dropped, or STT errors above 5%.

An optional daily digest goes to VoX's DM while voice is new: counts and flag counts with utterance ids, never transcript
text.

---

## 3. Tool schemas

| Tool | Input | Returns |
|---|---|---|
| `voice_join` | `channel_id` | `joined <channel>; notice posted; listening: addressed; present: …` or what's missing |
| `voice_leave` | `guild_id?` | `left <channel>` |
| `voice_status` | — | connections, present, mode, queue, latencies, recent errors, minutes used today |
| `voice_speak` | `text` (≤ 2000), `style?`, `voice?`, `interrupt?`, `to_user_id?`, `in_reply_to?` | `queued <n> chunks, ~<s> s; mirrored` |
| `voice_play` | `path?` \| `url?`, `volume?` (0-2), `interrupt?`, `in_reply_to?` | `queued <name>, <duration>` |
| `voice_stop` | — | `stopped; cleared <n>` |

---

## 4. Phases and exit criteria

**Phase 0: spike on a separate test application** (its own token), in a test guild, with 2-3 people. It uses the
plugin's real dependency tree: a branch adding `@discordjs/voice` to the plugin's `package.json`, with no top-level
davey.
1. Join with `selfDeaf: false`; the DAVE session reaches ready.
2. Play TTS; listeners hear it.
3. Receive and transcribe one person correctly, **including the first word** (say the bot's name first).
4. A second and third person join and leave mid-stream: no stuck stream, pre-ready packets dropped, errors caught.
5. Someone already talking when the bot joins: are they picked up, and how soon?
6. Timing: packet send gaps stay under 40 ms at p99 while a loop does a synchronous 50 KB `readFileSync` every 200 ms.
7. Hold 10 minutes, leave, rejoin.

Exit:
- All pass under Bun → in-process.
- Fails under Bun but passes under Node → sidecar, and check presence with two sessions.
- Fails under both → a library problem: stop and report.

**Phase 1: output.**
- Build: the intent, the dynamic import, the tools minus listening, the `voice` access object and its `/access` option,
  and the speaking-only notice.
- Also: auto-leave, the mirror with `voice: true`, the dossier-script skip, the `voice_play` rules, the MCP
  instructions, the QA `session` / `response` / `playback` / `error` records, and real TTS prices.
- Exit: from a text message, I join VoX's channel, speak, play a file, and leave both on command and when alone. The QA
  log shows each step.

**Phase 2: listening.**
- Build: §2.3, §2.4, the full notice and late-joiner notices, `/voice`, the rest of the QA records, the report and its
  flags, and the daily cap.
- Exit, all of:
  - VoX says "tinyclaw, what time is it" and I answer in voice.
  - Chatter without the name is logged as `not_addressed` and not delivered.
  - An opted-out user causes no STT call.
  - A 30-minute session's report lists every utterance once, and VoX reads it.

**Phase 3: polish.** Barge-in, TTS chunking, the rejoin rules, the digest, README and ACCESS.md, the CHANGELOG, and the
version bump through the standing rollout (edit in `~/projects/vox-plugins`, never the plugin cache).

---

## 5. Testing

- **Unit (bun test):**
  - the Ogg writer (`ffprobe` reads it; duration; CRCs);
  - the name matcher (each default name, "tiny claw", transcriber misspellings, word boundaries, the 0.85 and 0.6
    thresholds) and the follow-up window;
  - merging, ordering and the rate cap;
  - the voice access and dunk lookups;
  - `voice_play` paths (`assertSendable`, roots, `..`), URLs (http, redirect to http, a private address at connect
    time, size cap) and ffmpeg arguments;
  - `v-…` handling in every message-id tool;
  - presence with uncached members;
  - the QA log dir refused inside a git work tree.
- **Notice gating:** no subscription before the notice posts; a failed post leaves; a late joiner isn't subscribed
  before their notice.
- **Opt-out:** a mid-utterance opt-out destroys the stream, drops queued STT and ignores a late STT result.
  `/voice forget` removes exactly that user's records.
- **QA log:**
  - exactly one `utterance` and one `outcome` per closed utterance;
  - `delivery` written before the notification;
  - explicit and inferred links;
  - prune boundaries;
  - each report flag fires on a synthetic log built for it and stays quiet on a clean one;
  - `--redact` hides unaddressed text from anyone but the owner.
- **Mutation checks** on each guard. **Live:** the phase exits.

---

## 6. Decisions for VoX

1. **Who may ask the bot to join** a voice channel: full trust only, or trusted too? (Proposed: both, via a CLAUDE.md
   line.)
2. **Gemini key:** paid tier? A separate single-key file for voice?
3. **Consent model:** opt-out with the notice (proposed, for your servers), or opt-in per user?
4. **Context lines:** off (proposed)?
5. **Retention:** QA log 30 days; utterance audio for the first test weeks only?
6. **Voice persona rules** for CLAUDE.md:
   - never say secrets or anyone's PII aloud;
   - one or two spoken sentences, longer things in text;
   - destructive, external or secret-touching requests made by voice need text confirmation.
7. **Daily cap:** 120 transcribed minutes?
8. **Phase 0:** you create a test application; which guild, and who joins?
9. **Which bots:** tinyclaw only at first?
10. **Digest:** a daily counts-only DM for the first two weeks, or on request?
11. **Session transcript:** accept that delivered voice turns live in the Claude session history (and its backups)
    beyond the 30 days, as the notice says, or exclude voice from the backup?

---

## 7. Risks

| Risk | Mitigation |
|---|---|
| Logging people who didn't agree | no capture before the notice; late-joiner notices; opt-out before buffering; `/voice forget`; the notice names every place the data goes |
| DAVE key rotation breaks receive | Phase 0 step 4; pre-ready packets dropped; error listeners |
| Clipped first word → the bot misses its name | synchronous subscribe (§2.3); Phase 0 step 3 checks it |
| Bun timing jitter | Phase 0 step 6; sidecar if it fails |
| A native crash takes text down, or loops on rejoin | dynamic import; sidecar if unstable; rejoin marker written first |
| Strangers' words reaching Claude or chat by side doors | context off; digest counts only; report `--redact` when the bot runs it |
| QA data in the backup repo | QA dir outside any work tree, enforced |
| `voice_play` as a file or SSRF primitive | `assertSendable` + roots; https only, with a connect-time address check; ffmpeg reads stdin only |
| A mishearing turned into an action | text confirmation for risky requests made by voice |
| Gemini spend, model churn | daily cap; model ids in config; STT behind one function |
| davey fixes outside `^0.1.9` | pin the library exactly; an override only after testing it in Phase 0 |

---

## 8. What changed v1 → v2 (review 1)

- Deaf by default: now `selfDeaf: false`.
- "No Opus library" was false for ducking: volume is now set at transcode time, and barge-in stops or pauses.
- Unaddressed speech leaked into the dossiers.
- Context lines mixed trust levels.
- `voice_play` allowed the state dir.
- The member cache broke "alone" detection and the bot filter.
- The native module loaded for every bot.
- Phase 0 couldn't see the main risks.
- The follow-up window applied to anyone.
- Join authority and persona rules were missing.
- Minor fixes.

## 9. What changed v2 → v3 (VoX: QA data collection)

- The QA log of every utterance, delivery and response.
- `in_reply_to` on voice tools.
- Optional audio retention.
- The report and its flags.
- The notice now says everything is logged.

## 10. What review 2 found that v4 does not fix

- Recording-consent law for `qaAudio`, and Discord's Developer Policy terms (the policy page returned 403): unverified.
  `qaAudio` stays off until VoX decides.
- How long Google retains audio on the paid tier: unverified.

## 11. What changed v3 → v4 (review 2)

1. **Blocker: listening could start before anyone was told.** Now:
   - no subscription until the notice posts;
   - `SendMessages` is required, and a failed post makes the bot leave;
   - late joiners get their own notice first;
   - `announce` controls only the spoken copy;
   - the notice names Google, the session history and recorded audio.
2. **"The QA log is the only voice record" was false.** The session transcript, the backup repo and mirror posts were
   other stores. Now:
   - the QA dir is outside any work tree, enforced;
   - mirror lines are tagged and skipped by the dossier script;
   - the digest carries counts only;
   - the report is redacted when the bot runs it;
   - every store is listed in §2.6 and in the notice.
3. **Name matching had no defined input:** `mentionPatterns` is global and regex-based. Now there is `voice.names` per
   entry, with a stated similarity measure and thresholds, and STT is told the bot's name.
4. **"Written before delivery" contradicted the fields.** Now records are event-sourced and written as facts become
   known, with `dunked` and `deliver_failed` outcomes and `delivery` written before the send.
5. **"Missed" couldn't tell not-received from not-answered.** Now:
   - session-health and hook `turn` records split the two;
   - "unprompted" looks at inbound messages in every channel;
   - inferred links pick the oldest unanswered delivery;
   - `reply_to: v-…` is captured;
   - `played_ms` is recorded.
6. **The first word was clipped** by an async lookup before subscribing. Now the subscribe is synchronous and filtering
   happens after.
7. **Barge-in fired on anyone.** Now only the person being answered, after 0.4 s.
8. **Rejoin could crash-loop.** The marker is written before the attempt, with one rejoin per 30 min.
9. Minor:
   - decrypt behaviour stated exactly;
   - Phase 0 on the real dependency tree;
   - files and URLs piped to ffmpeg with `-t 600`;
   - a connect-time address check;
   - the speaking-only Phase 1 notice;
   - restart-safe synthetic ids;
   - `/voice` registered only with the flag;
   - text confirmation for risky voice requests;
   - someone already talking at join added to Phase 0.

## 12. What changed while building it (2026-12-18)

- **Models.** STT `gemini-3.5-flash-lite` with minimal thinking and a name hint; TTS `gemini-3.8-flash-lite-tts` through
  the Interactions API, streamed, with a one-phrase style in `annotations` (both measured by the parent; §1). The old
  director's-notes prompt is gone: the 3.8 models read it aloud.
- **ffmpeg latency flags** for streamed PCM (§1): without them the stream gained nothing.
- **`deliver: "off"`** is the speak-only mode (the Phase 1 notice); no listening, no STT.
- **`context: true`** is parsed but not built (decision 4: off); it logs that it is ignored.
- **Turn records** come from the presence sequence file the existing hooks write, not from new hooks, so they need
  `DISCORD_PRESENCE_ACTIVITY` or `_TYPING` = 1; without them `turn_running` is null and "missed" says "cause unknown".
- **An `inbound` QA record** (time + channel id only, only while in voice) feeds flag 4.
- **Rejoin "< 10 min old"** is read as "the connection was alive < 10 min ago" (`alive_at`, refreshed every tick).
- **Voice tools take an optional `guild_id`**, needed only when in voice in more than one server.
- **The mirror** posts the words without the performance tags.
- **`voice.names` is ADDED to the bot's own names** (username, display name, and their splits) rather than replacing
  them, and the STT name hint lists every one of them. A clip of "testclaw" under a hint naming only "tinyclaw" came
  back as "this one", worse than no hint ("Test one") — measured by the parent. (The server nickname was in this list
  until review 3; see §13.)

## 13. What changed after review 3 (five reviews, 2026-12-18)

Every blocker and major was fixed with a test that fails before the fix (`voice/review.test.ts` holds most of them,
named after the finding). In short:
- **Playback cannot wedge.** ffmpeg ends its stdin when the input dies and is killed stdin-end → SIGTERM → SIGKILL;
  a URL is downloaded in full when its turn comes (60 s deadline), never held open in the queue; a watchdog skips an
  item that does not start in 15 s or stalls 10 s (not counting a deliberate pause). The player tolerates 5 s of
  missed frames (`maxMissedFrames` 250, was the default 100 ms), so a streamed answer survives a network gap.
- **Consent is what the notice said.** Only a listening notice counts as having been told; the session snapshots
  listening / `qa` / `qaAudio` at the notice and widens any of them only after a new notice; narrowing applies at once.
  `voice.qa: false` keeps session health and errors only. Notices are refreshed before 24 h; a speaker without one is
  re-noticed and logged `dropped:no_notice`; an `allowFrom`-excluded speaker is logged `dropped:excluded`.
- **Leaving is final.** Speech open, held or in STT at a leave or revocation is `dropped:left`, never delivered;
  opt-out drops planner-held fragments too. A moderator move is caught (the bot's own voiceStateUpdate and the
  library's `joinConfig.channelId`) and the bot leaves rather than listen in an un-noticed channel. A connection stuck
  outside Ready for 60 s is given up. An `in_reply_to` whose channel is not a current session is refused.
- **Names.** The server nickname is no longer a name; every name is validated (≥ 4 letters, ≤ 3 words, not a common
  word) in the session, the matcher and the STT hint. One speaker may use at most 40% of the daily cap.
- **The follow-up window comes only from spoken answers**, and "the last person who addressed the bot" expires after 60 s.
- **QA log.** Every record about a person carries `user_id` and `channel`; `/voice forget` streams the log without
  blocking, scrubs the person's id from records that stay, and deletes saved reports; reports are pruned with the log;
  a torn last line no longer swallows the next record; a refused tool call leaves an `error` record; responses record
  `to_user_id` and whether a text reply quoted a real message (then nothing is inferred).
- **Report.** Record ids on every timeline line, `⚑[n]` marks, `--flagged` / `--addressed` / `--tz` / `--bot`, a
  missing log is an error, three new flags (addressed but not delivered, answered the wrong person, never audible / cut
  short), flag 3 can fire on short utterances, latency from the last audio packet with a per-answer breakdown, in-flight
  utterances are not invariant violations, the redaction hash is salted.
- **Gemini.** Refusals and truncation are errors, not silence; temperature dropped; transcripts capped; audio only from
  `*.delta` events; an SSE error event cancels the reader and aborts the request; our own abort is not logged as a failure.
- **TTS chunking** never alters words (decimals, versions, URLs, "e.g.", ellipses) and never cuts inside a tag.
- **Ogg** granules come from each packet's TOC (60 ms packets were counted as 20 ms).
- **Flag off.** The start command survives a failed `bun install`; the instructions are gated on the runtime having
  started; `voice/flagoff.test.ts` runs the base commit and this tree side by side with the flag off and compares tools,
  instructions, stderr, files created and modules opened. `voice.json` lives in the QA dir, outside any git work tree.
- **Spike.** Results go to `~/.local/state/claude-voice/spike/` (refused inside a git work tree); `--expect-bot-id` is
  required; step 2 plays streamed TTS through a player configured like the plugin's.

## 14. What changed after review 4 (two independent reviews, 2026-12-18)

Both reviews: no blockers, fit for a supervised trial. Every major and all but two minors fixed, with tests that fail
on the review-4 code (`voice/review2.test.ts`, named after the finding):
- **The follow-up window opens when the answer is HEARD** (first audio), not when it is queued, and there is one window
  per person, so answering B does not close A's. `voice_speak` says how much is queued ahead of it.
- **The open-mic throttle counts only empty/bracketed-noise results**, over the last 2 minutes; words ("okay",
  "thanks", a known STT hallucination) never count, and inside a follow-up window a hallucination-list word is an
  answer, not noise.
- **A TTS stream that stalls mid-answer is "starved"**: when the player runs dry on an unfinished stream the request is
  aborted, the rest of the answer dropped and the queue moves on at once (was: up to 120 s, then the stale rest). The
  watchdog also covers an item while it is preparing. A failed middle chunk ends the answer there (`tts_error`, logged
  once). Playback records carry `expected_ms`; flag 9 fires on any system-caused end, on 0 ms played, and on audio
  whose stream never finished.
- **Merging is bounded**: a group goes out once the fragment that named the bot is 5 s old, or at 6 fragments or 600
  characters. Flag 5 and the latency totals measure from the fragment that named the bot.
- **A notice counts only for what it said**: each "told" entry records the terms (logging, audio); someone told under
  narrower terms is told again before capture. A speak-only session widens qa/qaAudio silently instead of posting the
  listening notice. The join notice pings the people already present.
- **Retention without the flag**: `tools/voice-qa-report.ts --prune [--bot|--dir]`, and a README teardown section.
  Flag-off bots still never touch the filesystem for voice.
- **Echo guard**: speech heard while the bot speaks (or within 1.5 s) whose words are > 60% the bot's own is
  `dropped:echo`.
- Minors: seekable fd input for files and downloads (M4A with the index at the end now plays; 0 ms played is an
  error and flag 9); piped sources destroyed when ffmpeg exits (fd leak); ffmpeg gets PATH only; a failed late-joiner
  notice is retried at once; failing widening notices log once per 10 min; the mirror never gates playback and is cut
  to 2000 chars; a throw in `start()` leaves no session; `qa:false` session records name nobody; `/voice forget` is
  serialised with prune (and both stream), filters records written meanwhile, keeps reports when the caller had none,
  has a 10-minute cooldown, leaves a count-only tombstone and clears the caller from `usage.json`; opt-out mid-STT
  deletes that audio; turning listening off drops queued and in-flight STT; the digest reads only the last day,
  streamed; the instructions name the real media roots, an absolute report path and nine flags; a bot with no usable
  spoken name joins speak-only and says why; `dmPolicy: "disabled"` stops voice; a failed bot lookup counts as a bot;
  opt-outs live in a separate state dir and fail closed (`optouts.json.corrupt`); the start command tolerates a failed
  `bun install` only when `node_modules` exists.
