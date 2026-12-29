# Discord

Connect a Discord bot to your Claude Code with an MCP server.

When the bot receives a message, the MCP server forwards it to Claude and provides tools to reply, react, and edit messages.

## Prerequisites

- [Bun](https://bun.sh) — the MCP server runs on Bun. Install with `curl -fsSL https://bun.sh/install | bash`.

## Quick Setup
> Default pairing flow for a single-user DM bot. See [ACCESS.md](./ACCESS.md) for groups and multi-user setups.

**1. Create a Discord application and bot.**

Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**. Give it a name.

Navigate to **Bot** in the sidebar. Give your bot a username.

Scroll down to **Privileged Gateway Intents** and enable **Message Content Intent** — without this the bot receives messages with empty content.

**2. Generate a bot token.**

Still on the **Bot** page, scroll up to **Token** and press **Reset Token**. Copy the token — it's only shown once. Hold onto it for step 5.

**3. Invite the bot to a server.**

Discord won't let you DM a bot unless you share a server with it.

Navigate to **OAuth2** → **URL Generator**. Select the `bot` scope. Under **Bot Permissions**, enable:

- View Channels
- Send Messages
- Send Messages in Threads
- Read Message History
- Attach Files
- Add Reactions

Integration type: **Guild Install**. Copy the **Generated URL**, open it, and add the bot to any server you're in.

> For DM-only use you technically need zero permissions — but enabling them now saves a trip back when you want guild channels later.

**4. Install the plugin.**

These are Claude Code commands — run `claude` to start a session first.

Install the plugin:
```
/plugin install discord@claude-plugins-official
/reload-plugins
```

**5. Give the server the token.**

```
/discord:configure MTIz...
```

Writes `DISCORD_BOT_TOKEN=...` to `~/.claude/channels/discord/.env`. You can also write that file by hand, or set the variable in your shell environment — shell takes precedence.

> To run multiple bots on one machine (different tokens, separate allowlists), point `DISCORD_STATE_DIR` at a different directory per instance.

**6. Relaunch with the channel flag.**

The server won't connect without this — exit your session and start a new one:

```sh
claude --channels plugin:discord@claude-plugins-official
```

**7. Pair.**

With Claude Code running from the previous step, DM your bot on Discord — it replies with a pairing code. If the bot doesn't respond, make sure your session is running with `--channels`. In your Claude Code session:

```
/discord:access pair <code>
```

Your next DM reaches the assistant.

**8. Lock it down.**

Pairing is for capturing IDs. Once you're in, switch to `allowlist` so strangers don't get pairing-code replies. Ask Claude to do it, or `/discord:access policy allowlist` directly.

## Access control

See **[ACCESS.md](./ACCESS.md)** for DM policies, guild channels, mention detection, delivery config, skill commands, and the `access.json` schema.

Quick reference: IDs are Discord **snowflakes** (numeric — enable Developer Mode, right-click → Copy ID). Default policy is `pairing`. Guild channels are opt-in per channel ID.

## Tools exposed to the assistant

| Tool | Purpose |
| --- | --- |
| `reply` | Send to a channel. Takes `chat_id` + `text`, optionally `reply_to` (message ID) for native threading and `files` (absolute paths) for attachments — max 10 files, 25MB each. Auto-chunks; files attach to the first chunk. Returns the sent message ID(s). |
| `react` | Add an emoji reaction to a message. Takes `chat_id`, `message_id`, `emoji`. Unicode emoji work directly; custom emoji need `<:name:id>` form. |
| `edit_message` | Edit a message the bot previously sent. Takes `chat_id`, `message_id`, `text`. Useful for interim progress updates; edits don't trigger push notifications, so send a new `reply` when a long task completes. |
| `pin_message` | Pin a message in a channel. Takes `chat_id`, `message_id`. Requires Manage Messages permission. |
| `send_voice_message` | Send a Discord voice message (with waveform UI) from an Ogg/Opus audio file. Takes `chat_id`, `file` (absolute path to `.ogg` Opus), optional `reply_to`. |
| `typing` | Show "bot is typing…" in a channel until a message is sent. Takes `chat_id`. The assistant calls this when it decides an inbound message needs a response, before doing the work. |
| `fetch_messages` | Pull recent history from a channel (oldest-first). Capped at 100 per call. Each line includes the message ID so the model can `reply_to` it; messages with attachments are marked `+Natt`. Discord's search API isn't exposed to bots, so this is the only lookback. |
| `download_attachment` | Download all attachments from a specific message by ID to `~/.claude/channels/discord/inbox/`. Optional `dest_dir` copies files to a target directory. Returns file paths + metadata. Use when `fetch_messages` shows a message has attachments. |
| `lookup` | Resolve a channel or user **name** to its snowflake ID. Takes `query` (leading `#`/`@` stripped, case-insensitive substring), optional `kind` (`channel`/`user`/`both`), `guild_id` to narrow, `limit` (default 10, max 50). Exact name matches sort first. Needs **no permissions beyond the bridge's own** — channels come from the `Guilds` intent cache (which only ever contained channels the bot can see), and users are matched against the message cache first, falling back to Discord's member-search endpoint only when that misses. Finding a channel is **not** permission to post in it; the access allowlist still decides that. |
| `get_server_spec` | Read a guild's structure as a spec object: `everyone_permissions`, roles (name/color/hoist/mentionable/permissions/position — read-only), categories with their channels (name/kind/topic/slowmode/nsfw/overwrites), plus a `bot` section (its highest role, that role's raw position, the roles out of its reach, and which admin permissions it holds). Every entry carries its snowflake `id` for `apply_server_spec`'s rename/move matching. Read-only; output is exactly what `apply_server_spec` consumes. |
| `apply_server_spec` | Apply a server spec to a guild — additive upsert (create/update only, **never deletes** by default). Entries that keep their `id` are renamed/moved in place instead of recreated. `prune: true` turns the apply into a full reconcile that deletes unclaimed entities (never `@everyone`, managed roles, or the bot's own role). **Applies immediately** — no owner approval since 0.8.6 — and returns the per-entry results plus the rendered diff. A diff that deletes anything needs `confirm_deletions` equal to its deletion count, or it is refused with the diff. `dry_run: true` returns the diff without changing anything. Role order is set relationally with `above`/`below`. See [Server admin tools](#server-admin-tools). |
| `fetch_reactions` | Each reaction on a message: emoji, count, whether the bot reacted, and optionally up to `users_limit` (≤100) users per emoji with ids. Read-only. Channel-scoped. |
| `get_member` / `list_members` | A member's (or up to `limit` ≤1000 members') username, display name, nickname, roles with ids, join date and timeout state. `list_members` with `query` is a name-prefix search; without one it needs the app's Server Members privileged intent. Read-only. Guild-scoped. |
| `create_channel` | Create a `text` / `voice` / `category` channel, optionally under `parent_id` with a `topic`. Guild-scoped. |
| `edit_channel` | Change a channel's or category's `name`, `topic`, `parent_id` (`""` = no category), `slowmode` (seconds), `nsfw`. Only the fields passed change. Channel-scoped. |
| `delete_channel` | Delete a channel, category or thread. Irreversible. Guild-scoped (a channel grant is not enough). |
| `create_thread` | Start a public thread in a text/announcement channel, from `message_id` or standalone. The thread inherits the channel's grant. Channel-scoped. |
| `delete_message` / `bulk_delete` | Delete one message (own: no permission needed; others': Manage Messages), or the latest `count` / listed `message_ids` (≤100; older than 14 days are skipped and listed). Returns every deleted id. Channel-scoped. |
| `add_role` / `remove_role` | Give or take a role. The role must sit below the bot's highest role and not be managed; one carrying dangerous permissions is flagged ⚠ in the result (informational). Guild-scoped. |
| `timeout_member` / `kick_member` / `ban_member` / `unban_member` | Moderate a member: timeout for `minutes` (≤40319, a minute under 28 days; `0` lifts), kick, ban (by id, non-members too, optional `delete_message_seconds` ≤604800), unban. Owner, self and members at or above the bot's role are refused. Guild-scoped. |
| `set_nickname` | Set a member's nickname (`""` clears). Own: Change Nickname; others': Manage Nicknames + hierarchy. Guild-scoped. |

The `typing` tool lets the assistant show a typing indicator manually —
the bot does not auto-type on every inbound message (that made it look
like it was always responding, even when it wasn't).

## Voice channels

Off unless the bot runs with **`DISCORD_VOICE=1`**. With it off nothing changes: the voice code and
`@discordjs/voice` (whose DAVE end-to-end-encryption library is a native module) are never imported, the
`GuildVoiceStates` intent is not requested, and none of the tools or commands below exist. The design, the
reviewed decisions and the Phase 0 results are in [PLAN-voice-channels.md](./PLAN-voice-channels.md).

| Tool | Purpose |
| --- | --- |
| `voice_join` | Join a voice channel (not stage). Needs voice enabled for it in `access.json` and the bot's View Channel, Connect, Speak and Send Messages there; missing ones are named. Posts the notice in the channel's text chat **before** it listens, and leaves if the notice cannot be posted. One connection per server. |
| `voice_leave` | Leave (optional `guild_id`). |
| `voice_status` | Connections, who is present, listening mode, what it is saying and playing, latencies, recent errors, minutes transcribed today. |
| `voice_speak` | Say something (Gemini TTS, streamed). `text` ≤ 2000 chars with `<sigh>`/`<long pause>`-style tags and CAPS for stress; `style` = one short phrase; `to_user_id`, `in_reply_to`, `interrupt` (drops what it is still saying). Mirrors the words into the text chat. An `in_reply_to` from a channel the bot has since left is refused, never spoken elsewhere. |
| `voice_play` | Play a file under the voice media roots, or an https URL (public address at connect time, https-only redirects, ≤ 25 MB, downloaded in full when its turn comes, 60 s deadline). `volume` 0-2, `speed` 0.5-2 (pitch kept), `effects`, capped at 10 minutes of audio. `next: true` puts it first in the queue. It plays under the bot's voice; sounds queue one after another, and `interrupt` replaces the one playing. A queued item that does not start in 15 s or stalls for 10 s is skipped. |
| `voice_adjust` | Change the `volume`, `speed` and/or `effects` of the sound playing now, from the next 20 ms on, without restarting it. Absolute values. Queued sounds keep their own. |
| `voice_stop` | Stop and clear the queue: `what` is `speech`, `sounds` or `all` (default). `sound` skips: it ends only the sound playing now. |
| `voice_ignore` | Stop hearing one person (`user_id`), and only that one, in every voice channel: nothing of theirs is transcribed or delivered and they cannot barge in. Ends by itself after `minutes` (default 60, at most 30 days); `permanent: true` lasts until `on: false`. Kept over restarts in `ignored.json` in the voice state dir; `voice_status` lists who, until when and the `reason`. Nobody else is affected and the person is not told; their own `/voice optout` is separate and stands. In the QA log their speech leaves who and how long, `dropped:ignored`, never words. |

**Effects** (`effects: {"reverb": 0.3}`, any together, 0 = off): `pitch` -12 to 12 semitones, `bass` and `treble` -1 to 1, `reverb`,
`echo`, `muffle`, `distort` and `spin` 0 to 1. A reverb or echo rings on after the sound ends (5 s at most).

**Two tracks.** What the bot says and what it plays are mixed into one stream (`voice/mixer.ts`), so it talks over a sound
and each starts, queues and stops on its own. People talking never pause a sound: whoever does not want it can turn the
bot down in Discord, or ask. Mixing costs the bot's process about 0.3 ms per 20 ms while something plays.

**Listening.** Speech is captured per speaker, cut at 1.5 s of silence, transcribed (Gemini, with the bot's names as
a hint, and up to 40 names of people who may be mentioned: who is in the channel, then people the bot knows from chat who
are in that server; never someone who opted out) and delivered to the assistant only when it names the bot (`voice.names` plus the bot's username and display
name — not its server nickname; names under 4 letters or common words are ignored; with no usable name at all the
bot joins speak-only and says why) or comes from someone it just answered aloud, from the moment that answer is heard
until 30 s after it ends (an answer still queued, or a `voice_play` sound, opens no window). Back-to-back speech from
one person is merged, but a group goes out once the fragment that named the bot is 5 s old, or at 6 fragments or 600
characters, so a question is not held while its asker keeps talking to others. Speech that is mostly the bot's own
words, heard while it speaks or within 1.5 s after, is its echo through someone's open mic and is dropped. Delivered messages carry `voice="1"` and a `v-…`
message id; `react`/`edit_message`/`pin`/delete/download refuse a `v-` id, and `reply` with `reply_to: v-…` sends
without a quote. Bots and opted-out people are never transcribed. The person being answered can stop what the bot says by talking over it (`DISCORD_VOICE_BARGE_MS`).
One speaker can use at most 40% of the daily cap. The join notice pings everyone already in the call. What a notice
promised is what happens: turning on listening, logging (`voice.qa`) or audio (`voice.qaAudio`) mid-session takes
effect only after a new notice says so, and someone told under narrower terms gets a new notice before they are
captured again; turning them off takes effect at once. Speech still open or being transcribed when the bot leaves,
or when listening is turned off, is dropped, not delivered. `dmPolicy: "disabled"` turns voice off too.
The bot leaves after 2 minutes alone and 30 minutes idle (`DISCORD_VOICE_ALONE_MINUTES` / `_IDLE_MINUTES`, 0 = stay), when voice access is removed, when its connection is stuck
for a minute, or when someone moves it to another channel, and tells the assistant.

**Who is here.** The assistant is told when a person joins or leaves the channel it is in (`voice_event`
`user_joined` / `user_left`, with who is there now). A leave is reported after 5 s, so a reconnect is not news;
someone bouncing in and out is reported at most once a minute after their first four. Bots and dunked channels are
not reported, and the QA log records only that an event happened. `DISCORD_VOICE_JOIN_EVENTS=0` turns it off.
People are listed with `(muted)` or `(deafened)`, `voice_speak` says when the person it answers is deafened, and a
message from someone who talked over the last answer carries `cut_you_off` with how much of it they had heard.
`song_ended` arrives when the last queued `voice_play` finishes and someone is there; `song_failed` when one never
played or broke off. Songs that were stopped on purpose are not reported.

**`/voice`** (registered only with `DISCORD_VOICE=1`; anyone, about themselves): `optout` (stops capture at once,
including mid-sentence and anything already transcribed but not yet delivered), `optin`, `forget` (deletes your QA
records and audio now, removes your id from other records and from the cap bookkeeping, and — if anything of yours
was there — deletes every saved report; once per 10 minutes, leaving a count-only trace), `status`. Opt-outs live in
the voice state dir (below), not the QA dir, so clearing transcripts never clears them; if `optouts.json` cannot be
read it is moved to `optouts.json.corrupt` and the bot listens to nobody until the owner restores it and deletes that
file.

**QA log.** Every utterance, transcript, decision, delivery, response and playback is written as JSON lines to
`<QA dir>/voice-qa.jsonl` (0600, kept `DISCORD_VOICE_QA_DAYS`, default 30; saved reports in `<QA dir>/reports/` are
kept as long). With `voice.qa: false` only session health and errors are written. The QA dir defaults to
`~/.local/state/claude-voice/<BOT_SESSION_NAME>/` and is **refused inside any git work tree**; so is the voice state
dir, `~/.local/state/claude-voice-state/<bot>/` (`optouts.json`, `ignored.json`, `voice.json` the rejoin marker, and `tmp/` for a
downloaded file while it plays). Report: `bun tools/voice-qa-report.ts --since 24h [--bot <name>] [--channel <id>]
[--redact] [--flagged|--addressed] [--tz America/New_York] [--out <file>]` writes a timeline (every line starts with
its record id, flagged lines are marked `⚑[n]`), totals and nine flags (missed, possible false negative, possible
false positive, unprompted, slow, hearing trouble, addressed but not delivered, answered the wrong person, never
audible / cut short) into the QA dir. `BOT_SESSION_NAME` is only set under systemd, so from a shell pass `--bot`; a
missing log is an error naming the dir. `--redact` (always, when the bot runs it) hides unaddressed speech from anyone
but the owner behind a salted hash.

| Env | Default |
| --- | --- |
| `DISCORD_VOICE` | off; `1` turns voice on |
| `DISCORD_VOICE_KEY_FILE` | none: a 0600 file with `GEMINI_API_KEY=…` (read per call, sent only as the `x-goog-api-key` header). Without it the bot can join and play files but not speak or listen. |
| `DISCORD_VOICE_QA_DIR` / `_QA_DAYS` / `_QA_AUDIO_DAYS` | `~/.local/state/claude-voice/<bot>/` / 30 / 7 |
| `DISCORD_VOICE_STATE_DIR` | `~/.local/state/claude-voice-state/<bot>/` (opt-outs, rejoin marker) |
| `DISCORD_VOICE_STT_MODEL` | `gemini-3.5-flash-lite`. `gemini-transcribe-1` hears much better (with a word list, 5.8% of words wrong against 15.6% on names, games and code; 0.4 s a sentence against 0.7) and takes the word list as a list of its own. Measured 2026-12-20, see `isTranscriber` in `voice/gemini.ts` |
| `DISCORD_VOICE_STT_FALLBACK` | `gemini-3.5-flash-lite`: asked when the first one fails (a transcriber that takes over 5 s has), if the speaker still wants to be heard. Empty for none |
| `DISCORD_VOICE_VOCAB_FILE` | `voice-vocabulary.txt` beside the bot's `.claude`: words to teach the transcriber, one a line, `#` for a comment, 5 words and 48 characters at most each. A transcriber takes 1000 in all, the bot's names and up to 40 people's first; a prompted model 300. Read again when it changes. Put a person's Discord id after their name (`Fungal Stalker @409669317299535903`) and it is left out once they opt out; without the id that works only for names like their username |
| `DISCORD_VOICE_TTS_VOLUME` | 1: the gain on what the bot says, 0-2 (0.5 = half). A played file has its own `volume` |
| `DISCORD_VOICE_TTS_SPEED` | 1: the tempo of what the bot says, 0.5-2, pitch unchanged (1.25 = a quarter faster) |
| `DISCORD_VOICE_TTS_MODEL` / `_TTS_VOICE` / `_TTS_STYLE` | `gemini-3.8-flash-lite-tts` / `Leda` / `dry deadpan, a little weary, quick` |
| `DISCORD_VOICE_DELIVER` | `addressed`; `all` hands the assistant everything said (no name needed) in every voice channel whose own entry does not set `deliver`. The notice says so, and everything said costs a turn |
| `DISCORD_VOICE_SILENCE_MS` | 1500: the silence that ends an utterance |
| `DISCORD_VOICE_BARGE_MS` | 4000: the bot stops talking once the person it is answering has talked over it for this long (400-60000; pauses under a second don't reset it) |
| `DISCORD_VOICE_MERGE_MS` | 2500: utterances from one speaker closer than this arrive as one message |
| `DISCORD_VOICE_ALONE_MINUTES` / `DISCORD_VOICE_IDLE_MINUTES` | 2 / 30: leave after this long alone, or without anyone speaking. 0 = never |
| `DISCORD_VOICE_JOIN_EVENTS` | `1`; `0` = do not tell the assistant who joins and leaves |
| `DISCORD_VOICE_DAILY_MINUTES` | 120 transcribed minutes per UTC day, then listening pauses |
| `DISCORD_VOICE_FFMPEG` | `ffmpeg` on `PATH` |
| `DISCORD_VOICE_MEDIA_ROOTS` | extra `:`-separated roots for `voice_play` paths (default: `<bot dir>/media` only); `DISCORD_VOICE_MEDIA_ROOTS_ONLY=1` drops the default |
| `DISCORD_VOICE_DIGEST` / `_DIGEST_DAYS` | off / 14: a daily counts-only QA digest DM to `DISCORD_OWNER_ID` (no transcript text) |

Turn records in the QA log come from the presence file the hooks already write, so they need
`DISCORD_PRESENCE_ACTIVITY=1` or `DISCORD_PRESENCE_TYPING=1`; without them the report cannot tell "not processed"
from "processed, no answer". `voice/spike/phase0.ts` is the Phase 0 spike against a separate test application; it
requires `--expect-bot-id` and writes its results to `~/.local/state/claude-voice/spike/` (never into the repo).

**Turning voice off (teardown).** Retention runs inside the voice runtime, so once `DISCORD_VOICE` is unset nothing
prunes the QA dir any more. Either keep pruning it without the flag — `bun <plugin dir>/tools/voice-qa-report.ts
--prune --bot <name>` (or `--dir <qa dir>`), e.g. from a daily `systemd --user` timer; it honours
`DISCORD_VOICE_QA_DAYS` / `_QA_AUDIO_DAYS` or `--days` / `--audio-days` — or delete everything at once:
`rm -r ~/.local/state/claude-voice/<bot>` removes every transcript, saved report and recording. The state dir
`~/.local/state/claude-voice-state/<bot>` holds only user ids (opt-outs) and the rejoin marker; keep it if voice may
come back, so opt-outs still hold, or delete it too. Bots without the flag never touch either dir.

## Attachments

Attachments are **not** auto-downloaded. The `<channel>` notification lists
each attachment's name, type, and size — the assistant calls
`download_attachment(chat_id, message_id)` when it actually wants the file.
Downloads land in `~/.claude/channels/discord/inbox/`.

Same path for attachments on historical messages found via `fetch_messages`
(messages with attachments are marked `+Natt`).

## Opt-in gate (`VOX_PLUGINS_ENABLED`)

The plugin is inert unless `VOX_PLUGINS_ENABLED=1` is set in the environment. Without it the MCP server still answers `initialize` and `tools/list` (so Claude Code's plugin registry stays happy), but exposes **zero tools**: no `.env` load, no discord.js gateway connection, no state writes, nothing. The process sits idle until shut down.

**Why this exists.** Claude Code auto-starts every registered plugin MCP server in every session. Without the gate, running a fresh `claude` session on the same machine as the bot's long-lived systemd service would spin up a **second** discord.js gateway connection using the same `DISCORD_BOT_TOKEN` — producing duplicate bot responses, racing writes to `access.json` / `dm_users.json`, and generally corrupting state. `VOX_PLUGINS_ENABLED` ensures only the one session you actually want to run the bot (typically your systemd unit) touches Discord; every other session sees a silent no-op plugin.

**How to opt in.** Set the env var in whatever launches your "live" session — most commonly a systemd unit:

```ini
[Service]
Environment=VOX_PLUGINS_ENABLED=1
```

Any other `claude` session on the box stays inert automatically.

## Under another harness (`DISCORD_HARNESS_CMD`)

The plugin also works behind a bridge that puts a model other than Claude behind it: the bridge is the MCP client, takes
the `notifications/claude/channel` messages and calls the tools. `/usage`, `/status` and `/login` then have to talk about
that model's account, so with `DISCORD_HARNESS_CMD=/path/to/command` they run `<command> usage|status|login` and show what
it prints (45 s at most; `/login` stays owner-only and loses its `code` option). `DISCORD_HARNESS_NAME` is the name used in
the command descriptions. The watcher for Claude's own login stays off. The command does not get `DISCORD_BOT_TOKEN`.
Unset, which is the normal case, nothing changes.

## Permission prompts

Tool calls that trigger `permission_request` notifications get a Discord
DM with Allow / Deny / See more buttons, sent to everyone in the
allowlist. If no one answers within 30 s the request is auto-denied.

Set `DISCORD_AUTO_ALLOW_PERMISSIONS=1` to skip the DM entirely and
auto-approve every request. Intended for deployments where the gating
lives in the model's own rules (CLAUDE.md, persona instructions) rather
than the OS prompt layer. Default off. Every auto-allow writes
`permission_request <id> auto-allowed (DISCORD_AUTO_ALLOW_PERMISSIONS=1)
tool=<name>` to stderr for audit.

## Server admin tools

`get_server_spec` and `apply_server_spec` let the assistant read and shape a
guild's structure declaratively. There is no env gate and no guild scoping —
the tools are always present and work on any guild the bot is in — and, since
0.8.6, **no approval step**: a non-dry-run apply writes as soon as it is called.
The per-entry admin tools are in [Admin tools](#admin-tools).

**The spec.** A JSON object: `everyone_permissions` (permission-name array for
the `@everyone` role), `roles[]`, `categories[]` (each with `overwrites[]` and
`channels[]`), and top-level `channels[]` for channels outside any category.
Channel `kind` is `text` / `voice` / `announcement` / `forum` / `stage`.
Overwrite targets are `"@everyone"`, `"role:<Name>"`, or a raw snowflake with
`type: "role" | "member"`. Permission names are discord.js `PermissionFlagsBits`
keys (`ViewChannel`, `ManageMessages`, …); colors are hex or discord.js color
names.

**Role hierarchy.** Set order with `above` / `below` on a role — a name or a list
of names: `{ "name": "Owner", "above": "Moderator" }`. They refer to names as they
will be *after* this spec's creates and renames, so a spec that renames `Moderator`
to `op` must say `above: "op"`; an unresolvable or ambiguous name is an error rather
than a silent skip.

Role `position` is **read-only**. It is exported so you can see the hierarchy — and
it is the raw value Discord stores, so roles can and do tie on it. Supply it
unchanged (a round-tripped export stays a no-op) or leave it out; a *different*
value is an error pointing you at `above`/`below`. It is not a unit you could
reorder in even if it were writable: Discord treats a position in a partial write
as advisory (ask for 3, get 2 if 2 is the free slot) and renumbers the whole guild
to contiguous values on a complete one.

A reorder is **one all-or-nothing write**, applied after every other change in the
spec, and the bot can only move roles strictly below its own highest role — on both
ends of the move. `get_server_spec`'s `bot.roles_out_of_reach` lists the ones it
cannot touch.

**Additive semantics.** `apply_server_spec` diffs the spec against the live
guild and upserts: missing things are created, drifted spec-set fields are
updated, and anything the spec doesn't mention is *left untouched* — by
default the tool never deletes existing roles/channels. Fields omitted from a
spec entry aren't compared. Re-applying a matching spec yields an empty diff.

**Ids, renames, and moves.** `get_server_spec` emits each role/category/
channel's snowflake as an `id` field. Entries that keep their `id` are
matched by snowflake instead of name: change the entry's `name` and the live
entity is **renamed in place** (`setName`), move a channel under a different
category (or to top-level) and it's **moved** (`setParent`, keeping its own
permission overwrites) — never delete+create, so history, pins, and
permissions survive. The workflow: export with `get_server_spec`, edit names
and placement, apply — keep the ids. A stale or foreign id is a hint, not a
requirement: the entry falls back to name matching, then to create; unknown
ids never error. Id-less entries behave exactly as before (name matching).

**Prune (full reconcile).** `prune: true` makes the apply also **delete**
live roles/categories/channels no spec entry claims (an entity is claimed
when a spec entry carries its id, or — for id-less entries — matches its
name+location). Deletions run after all creates/updates/renames/moves, in
safe order: child channels → their now-empty categories → roles. Three
things can **never** be deleted, spec or no spec: `@everyone`, managed roles
(bot/integration/booster roles), and the bot's own role. Deletions Discord
itself blocks (e.g. a Community server's rules/updates channel) are reported
`✗` per entry without aborting the rest.

The rendered diff makes prunes loud: the header counts deletions first
(`⚠ 2 DELETIONS · 1 create · …`), each one renders as `- DELETE <entity>`,
and when deletions exceed the guard threshold (more than 5, or more than 50%
of the guild's channels) the diff carries a `⚠⚠ LARGE PRUNE` banner. The
banner is display-only: it shows in a dry run and in the applied result, and
nothing waits on it.

> **Footgun:** a partial hand-authored spec + `prune` = mass-delete of
> everything the spec omits, and since 0.8.6 nobody is asked first. Always
> start from a fresh `get_server_spec` export when pruning.

**Deletion self-check.** A real apply whose diff deletes anything must pass
`confirm_deletions` equal to the exact number of deletions the diff computes.
Without it, or with any other number, the apply is refused, nothing is
written, and the rendered diff comes back — so the count can only come from
having read a dry run (which states it: `to apply, re-call with
confirm_deletions: N`). A count that no longer matches means the spec or the
guild changed since that dry run, and is refused even when the diff now
deletes nothing. This is the model checking itself, not an approval: nobody
else is asked.

**No approval step (0.8.6).** Until 0.8.5 every mutating apply DMed the
rendered diff to `DISCORD_OWNER_ID` with Allow / Deny buttons and blocked on
the answer. The owner removed that: the apply runs at once and returns
`applied to <guild>: N/M change(s) succeeded` with a ✓/✗ line per entry,
followed by the rendered diff it applied. Dangerous grants — Administrator,
ManageGuild, ManageRoles, ManageChannels, ManageWebhooks, KickMembers,
BanMembers, MentionEveryone — are still flagged ⚠ in that diff, as
information. `dry_run: true` returns the diff without changing anything.
`DISCORD_OWNER_ID` is no longer read by `apply_server_spec`; `/access`,
`/login` and the auth-expiry DM still use it.

**`/access` slash command.** An owner-only Discord command mirroring the
grant/remove parts of the `/discord:access` skill — see
[ACCESS.md](./ACCESS.md#the-access-slash-command).

## Admin tools

`fetch_reactions`, `get_member`, `list_members`, `create_channel`,
`edit_channel`, `delete_channel`, `create_thread`, `delete_message`,
`bulk_delete`, `add_role`, `remove_role`, `timeout_member`, `kick_member`,
`ban_member`, `unban_member` and `set_nickname` (0.8.6). **None of them asks
the owner** — each call acts immediately, deletions, bans and Administrator
roles included. What stands between a call and the guild, checked in this
order before anything is written:

1. **Scope.** *Channel-scoped* tools (`fetch_reactions`, `create_thread`,
   `delete_message`, `bulk_delete`, `edit_channel`) need the target channel
   to be allowlisted exactly as `reply` does — a channel entry, its thread
   parent's, or a server grant. *Guild-scoped* tools (members, roles,
   moderation, `create_channel`, `delete_channel`) need the bot to be in the
   guild **and** the guild to have a **server grant** (`access.guilds`,
   `/access action:grant scope:server` or `/discord:access guild add <id>`).
   A granted channel inside the guild is not enough: those tools reach past
   any one channel. `delete_channel` is guild-scoped although it takes a
   channel id — a grant to talk in a channel is not a grant to remove it.
   That is the stricter of the two workable choices; with no approval step
   it is the only switch the owner has, per server.
2. **The bot's own permissions** for this call (e.g. Manage Messages to
   delete someone else's message, none for its own; Moderate Members for a
   timeout), checked against its effective permissions in that channel or
   guild. A refusal names the missing permission.
3. **Hierarchy.** Roles must sit strictly below the bot's highest role and
   not be managed; a member must rank strictly below the bot to be timed
   out, kicked, banned or renamed; the server owner and the bot itself can't
   be moderated; administrators can't be timed out. Same rule Discord
   enforces (raw position, older snowflake wins a tie), stated before the
   call instead of as a bare 50013.

Results name every target with its id (and the guild with its id), and
`bulk_delete` returns the full set of deleted message ids plus any it had to
skip for being older than 14 days. A role carrying a dangerous permission is
flagged ⚠ in the `add_role` / `remove_role` result — information, not a gate.

`list_members` without `query` uses Discord's list endpoint, which needs the
**Server Members** privileged intent enabled for the app in the developer
portal; if Discord refuses, the error says so and a prefix `query` works
without it.

## Changelog

### 0.9.15 (2026-12-29): other harnesses

`DISCORD_HARNESS_CMD` and `DISCORD_HARNESS_NAME`, see "Under another harness".

### 0.9.13 (2026-12-29): an open mic beside a keyboard

- Typing no longer goes to the transcriber. Each clip's pitch is measured here (`voice/vad.ts`): a voice has one, key clicks
  do not. Once four of somebody's clips without pitch came back without a word, those are `dropped:no_pitch`: not sent, not
  counted against the daily minutes. One is tried again every 10 minutes.
- Clips with a voice in them always go, from everybody. Whispering has no pitch either, but comes back with words, so
  somebody who whispers is never taken for a keyboard.
- The QA log has `pitched_ms` for every utterance. No audio is kept for any of this.

### 0.9.11 (2026-12-19): effects, and a queue that does not wait

- `effects` on `voice_play` and `voice_adjust` (`voice/effects.ts`), all of them live.
- The next queued sound is downloaded and started up while the current one plays, so it follows without a gap.
  `voice_status` names what is queued, `next: true` jumps the queue, `voice_stop` with `what: "sound"` skips.

### 0.9.10 (2026-12-18): volume and speed while it plays

- `voice_adjust` changes the volume or speed of the sound that is playing, without restarting it; `voice_play` takes
  `speed`. Both are applied in the mixer (`voice/pcm.ts` does the speed, pitch kept), no longer by ffmpeg.
- `voice_status` says the volume and speed of what is playing.

### 0.9.9 (2026-12-18): talking over sounds

- Speech and sounds are two tracks, mixed: `voice_speak` no longer waits for a `voice_play` to end. `voice_stop` takes
  `what` (`speech`, `sounds`, `all`), and `interrupt` replaces only its own track.
- A sound no longer pauses when the person who asked for it talks.
- Fixed: with two or more people talking at once, the level meter's Opus decoders overwrote each other's memory (a bug in
  opusscript's wrapper) and could stop working until a restart, after which every open mic counted as speech.
  `voice/opus.ts` now does that part itself.

### 0.9.5 (2026-12-18): dropped connections

- A voice connection that drops after holding for 2 minutes is mended by itself: tries after 5 s, 30 s and 2 min, with no
  event and no second notice when everyone in the channel has already been told (or it is empty). Anyone not yet told
  still gets their notice before anything they say is captured. Only giving up is reported (`left`).
- A drop within 2 minutes of joining is not mended: a moderator's Disconnect looks the same to the bot. To keep the bot
  out, disconnect it again when it comes back, or turn voice off for the channel with `/access`.
- The QA log records why a connection left `ready` (`conn:ready>disconnected`, with the close code or reason).

### 0.9.4 (2026-12-18): songs ending, restarts

- The assistant is told when the last queued song finishes (`song_ended`) or one fails (`song_failed`).
- A deliberate restart no longer uses up the one automatic rejoin per 30 minutes: a clean exit after 2 minutes
  connected lets the next start rejoin. Crash loops still meet the cooldown.

### 0.9.3 (2026-12-18): who joins and leaves

- The assistant is told when someone joins or leaves the voice channel it is in (`user_joined` / `user_left`).
- It sees who is muted or deafened, and how much of an answer someone heard before talking over it (`cut_you_off`).

### 0.9.2 (2026-12-18): silence is not speech

- **The transcriber invented sentences from silence** ("Tinyclaw, play some country music." from a mic that was probably muted).
  Each packet's level is now measured (new dependency `opusscript`, WASM, levels only): an utterance with under 100 ms
  of sound is `dropped:silence` and never sent, and the transcriber answers in a form that can say "nobody spoke".
- **Open mics:** a sentence now ends when the person stops TALKING, not when their client stops sending, and barge-in
  and pausing music need speech rather than packets.
- `DISCORD_VOICE_ALONE_MINUTES` / `DISCORD_VOICE_IDLE_MINUTES` (2 / 30; 0 = stay).

### 0.9.1 (2026-12-18): deliver everything, longer pauses

From the first real call:
- **`deliver: "all"`** (per channel, or bot-wide with `DISCORD_VOICE_DELIVER=all`): everything said reaches the
  assistant, no name needed, marked `addressed` and `people_present` so it can tell what was meant for it. The notice
  says so first, and anyone told only the narrower terms is told again before their speech is delivered.
- **Fewer cut-off messages:** an utterance ends after 1.5 s of silence (was 0.8) and one speaker's utterances up to
  2.5 s apart arrive as one message (was 1.2): `DISCORD_VOICE_SILENCE_MS`, `DISCORD_VOICE_MERGE_MS`. A bare name no
  longer forces an early delivery while the question is still being said.

### 0.9.0 (2026-12-18): voice channels
- **Voice channels, opt-in per bot with `DISCORD_VOICE=1`** (off: no import, no intent, no tools, no command). Six
  tools (`voice_join`, `voice_leave`, `voice_status`, `voice_speak`, `voice_play`, `voice_stop`), `/voice
  optout|optin|forget|status`, a `voice` object on `access.json` entries and a `voice` option on `/access`. Listening
  starts only after the notice is posted; opt-out stops capture immediately; delivery is name/follow-up only, merged,
  rate-capped and dunk-aware; TTS is streamed through the Gemini Interactions API; `voice_play` paths are root- and
  state-dir-checked and URLs are https-only with a connect-time public-address check. A QA log outside any git work
  tree, a report with nine flags, barge-in, auto-leave, a crash-safe rejoin rule, a daily cap, an echo guard, a
  standalone `--prune` for teardown, and an optional counts-only digest. New dependency `@discordjs/voice` 0.19.2 (pinned; brings `@snazzah/davey`). See
  [Voice channels](#voice-channels).
- The start command (`.mcp.json`, `npm start`) no longer refuses to start when `bun install` fails (offline, registry
  down) **if `node_modules` already exists**: it says so on stderr and starts on it. Without `node_modules` a failed
  install still stops the start.

### 0.8.6
- **Admin tools:** `fetch_reactions`, `get_member`, `list_members`, `create_channel`, `edit_channel`, `delete_channel`, `create_thread`, `delete_message`, `bulk_delete`, `add_role`, `remove_role`, `timeout_member`, `kick_member`, `ban_member`, `unban_member`, `set_nickname`. Channel-scoped tools use the same allowlist as `reply`; guild-scoped ones need a server grant. Every call checks the bot's permissions and role hierarchy first and returns a readable refusal. See [Admin tools](#admin-tools).
- **The owner-approval step is gone, at the owner's request.** `apply_server_spec` no longer DMs an Allow/Deny diff or blocks; it applies at once and returns the per-entry results with the rendered diff (⚠ flags and the LARGE PRUNE banner kept, informational). In its place on the destructive path: a diff that deletes anything needs `confirm_deletions` equal to its deletion count, else it is refused with the diff. `dry_run` is unchanged and now states that count. `get_server_spec` / `apply_server_spec` stay ungated by server grants — any guild the bot is in, as decided 2026-07-13. The new admin tools have no approval step either. The `applyspec:` buttons, their handler and the progress keepalive are removed; `DISCORD_OWNER_ID` is still used by `/access`, `/login` and the auth DM. The tool-permission relay (`perm:` buttons, `DISCORD_AUTO_ALLOW_PERMISSIONS`) is a different mechanism and is unchanged.
- The pure decisions (scope per tool, required permissions, hierarchy, argument limits, result rows) live in `lib.ts`; the discord.js side is `admin.ts`, injected like `apply.ts` so it runs under test against stub guilds.

### 0.8.5
- **Server-wide access.** New optional `guilds` map in `access.json`, keyed on guild ID with the same `{requireMention, allowFrom}` shape as a `groups` entry. A guild channel with no entry of its own (threads use their parent's) falls back to its server's entry, so new channels and threads in a granted server work with no further grants; a channel's own entry always wins. Outbound tools use the same lookup, so a guild-granted channel is answerable, not just audible. `/access` gains `scope:channel|server` (default `channel` — existing invocations are unchanged) and `list` shows server grants; the skill gains `guild add|rm`. Files without `guilds` read exactly as before, and an empty `guilds` map is not written back. `/access grant|remove` typed inside a thread now acts on the parent channel (a thread-keyed entry was never read). See [ACCESS.md](./ACCESS.md#whole-servers).
- **Typed permission replies ("yes abcde") are accepted only from the top-level `allowFrom`**, the same people the Allow/Deny buttons accept. They used to be accepted from anyone who passed the inbound gate — in a channel with an empty `allowFrom`, everyone who could post there — and server grants would have widened that to whole servers. Anyone else's reply is delivered as ordinary chat.

### 0.7.1
- `lookup` hardened after an adversarial review. `guild_id` now really narrows the USER half (it silently searched every guild via the global user cache); an invalid `kind` errors instead of returning a blank success; the REST member-search fallback is gated PER GUILD rather than on the global result set (one junk substring hit anywhere suppressed the authoritative search everywhere, and since `members.search` caches, a stray match could poison it permanently); a pasted `<#123>`/`<@123>` mention or bare snowflake now resolves directly (Discord puts that literal in message content when you type `#general`, so the likeliest real input used to miss); trim runs before the `#`/`@` strip; queries and names are NFKD-normalised so NFC and NFD agree; `limit` is floored (a fractional one reached Discord as `?limit=2.7` and came back as a bogus "unavailable"); users report every shared guild rather than the first; an empty `guild_id` errors instead of failing open into an all-guild search; and search errors print after the rows they qualify. The pure half moved to `lib.ts` with tests.
- **Reverted from 0.7.0's unreleased sort:** ranking "postable" channel types first. Voice channels *are* sendable in v14 (`BaseGuildVoiceChannel` carries the text mixin), the branch list was written against non-existent enum aliases (`ChannelType[5]` is `GuildNews`, not `GuildAnnouncement`), and the one type it did match — `GuildForum` — is the single type that cannot take a message. Ordering is by name only; every row reports its type.

### 0.7.0
- New `lookup` tool: name → ID for channels and users, so "post that in #general" can be resolved without knowing snowflakes or dumping a whole `get_server_spec`. Verified against live guilds to need **no extra permissions or privileged intents** (`members/search` and `guilds/{id}/channels` both return 200 on the bridge's existing token). Cache-first for users — whoever has spoken is matched for free — with the REST member search as a fallback that degrades to "cached results only" rather than failing the call if an app is configured without it.

### 0.4.0
- `get_server_spec` now emits each role/category/channel's snowflake as `id`; `apply_server_spec` matches id-carrying entries by snowflake, so a changed name **renames** the live entity in place and a re-parented channel **moves** (`setParent`, own overwrites kept) — no more delete+create. Stale/foreign ids fall back to name matching, never error.
- New `apply_server_spec` `prune` flag (default off): full reconcile that deletes live entities the spec doesn't claim, ordered channels → empty categories → roles. `@everyone`, managed roles, and the bot's own role are never deleted. Diff header counts deletions first, each renders as `- DELETE`, and > 5 deletions (or > 50% of the guild's channels) adds a `⚠⚠ LARGE PRUNE` banner.

### 0.3.0
- New `get_server_spec` / `apply_server_spec` tools: read a guild's structure as a declarative spec; apply one additively with an owner-approved diff (Allow/Deny DM buttons, dangerous-grant ⚠ flags, `dry_run` preview). New `DISCORD_OWNER_ID` env var (fail-closed for mutations).
- New owner-only `/access` slash command: `grant` / `remove` / `list` guild-channel access from inside Discord (merge-preserves `allowFrom`, read-only reply in static mode).

### 0.2.18
- Harden gateway lifecycle: exit on `shardDisconnect` / `invalidated` / terminal `error`, log-only for `shardError`, plus a 30s-interval watchdog that exits after 3 consecutive non-READY `client.ws.status` checks (resets on inbound messages) so systemd restarts a silently dead socket.
