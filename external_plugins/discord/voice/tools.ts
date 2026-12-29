/**
 * The eight voice tools (plan §3), the /voice slash command, and the MCP instructions paragraph. Listed only
 * when DISCORD_VOICE=1 — server.ts never sees these definitions otherwise.
 */

import { fileURLToPath } from 'url'
import { EFFECTS } from './effects'

/** The report command, as an absolute path: Claude's cwd is not the plugin dir. */
export const QA_REPORT_CLI = fileURLToPath(new URL('../tools/voice-qa-report.ts', import.meta.url))

/** How to direct the delivery, taught in both the tool description and the instructions. */
// Measured 2026-12-20 on 3.8 Flash TTS with a designed voice (a blind listener, six takes of each tag): the sounds named here came out right 4 to
// 6 times of 6, laugh / snort / sneeze / tsk / growl / hiss / cheer / cry and the rest 0 to 2. Written as words, ugh to uh below sounded like a person every time.
// <short pause> left the same gap as a full stop, <long pause> 0.9 s. The default style was preferred to none 21 to 3.
export const SPEECH_FORMAT =
  'Delivery: leave `style` out unless this line needs one of its own (the default suits the voice); then ONE short phrase, e.g. "flat and clipped" or "sudden alarm, speaking rapidly"; no age, gender, name or accent. It holds for the whole text: for a change of mood make two calls. ' +
  'Sounds go IN the text, in ANGLE brackets, exactly where they happen: "<sigh> fine. <long pause> it is FOUR of them." These work: <sigh> <chuckle> <giggle> <gasp> <throat-clearing>, and <long pause> for about a second (<short pause> does nothing: a full stop is as long). ' +
  'Other sounds work best written as words: ugh, tsk tsk, pfft, heh, hmph, shh, mhm, phew, uh. A whisper starts at <whispers> and lasts to the end of the text. ' +
  'CAPITALISE a word to stress it (it is lost on the last word of a sentence); use ... and -- for hesitation. ' +
  'Never square brackets, never stage directions or notes in the text (they are read aloud).'

const effects = (more: string) => ({
  type: 'object', additionalProperties: false, description: `Any of these, together if you like; 0 = off. ${more} "Slowed and reverb" is speed 0.85, pitch -3, reverb 0.35; "nightcore" is speed 1.25, pitch 4.`,
  properties: Object.fromEntries(Object.entries(EFFECTS).map(([k, [lo, hi, what]]) => [k, { type: 'number', description: `${lo} to ${hi}: ${what}` }])),
})

export const VOICE_TOOL_DEFS = [
  {
    name: 'voice_join',
    description: 'Join a Discord VOICE channel (not stage). Refuses unless voice is enabled for that channel in access.json and the bot has View Channel, Connect, Speak and Send Messages there. Posts a notice in the channel\'s text chat BEFORE it listens (if the notice cannot be posted it leaves). One connection per server. Who may ask you to join is governed by your trust rules, not by this tool.',
    inputSchema: { type: 'object', properties: { channel_id: { type: 'string', description: 'The voice channel id.' } }, required: ['channel_id'] },
  },
  {
    name: 'voice_leave',
    description: 'Leave the voice channel (in the given server, or the only one you are in).',
    inputSchema: { type: 'object', properties: { guild_id: { type: 'string', description: 'Needed only when in voice in more than one server.' } } },
  },
  {
    name: 'voice_status',
    description: 'Voice connections: channel, who is present, listening mode, what you are saying and playing, latencies, recent errors, minutes transcribed today against the daily cap.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'voice_speak',
    description: 'Say something aloud in the voice channel (Gemini TTS, streamed: first audio in about a second). Keep it to one or two spoken sentences; long things belong in text. The words (without tags) are also posted in the channel\'s text chat — do NOT also `reply` them. Pass in_reply_to (the v-… message_id you are answering) and to_user_id (the person) so QA links the answer and that person can interrupt and follow up without your name. ' + SPEECH_FORMAT,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'What to say, with <tags> where they happen and CAPS for stress (max 2000 characters).' },
        style: { type: 'string', description: 'ONE short phrase for the sustained delivery, e.g. "flat, tired" or "quick, amused" (≤ 120 chars). Omit for the default.' },
        voice: { type: 'string', description: 'Optional prebuilt Gemini voice name. Default from config.' },
        interrupt: { type: 'boolean', description: 'Drop what you are still saying, and what you have queued to say, first. Sounds play on.' },
        to_user_id: { type: 'string', description: 'The person being answered (they may barge in and follow up).' },
        in_reply_to: { type: 'string', description: 'The v-… message_id of the voice message this answers.' },
        guild_id: { type: 'string', description: 'Only when in voice in more than one server.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'voice_play',
    description: 'Play an audio file or an https URL into the voice channel. It plays UNDER your voice: voice_speak is heard over it at once, people talking do not pause it, and voice_stop with what: "sounds" ends it. Sounds queue one after another. A path must be under the voice media roots (the bot\'s own media/ dir, next to its .claude dir, plus any DISCORD_VOICE_MEDIA_ROOTS — NOT /tmp or the session scratch dir: copy a generated file into media/ first) and outside the channel state dir; a URL must be https, redirect only to https, resolve to a public address, and be ≤ 25 MB. Capped at 10 minutes. Volume 0-2 (default 1).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to an audio file.' },
        url: { type: 'string', description: 'https URL of an audio file.' },
        volume: { type: 'number', description: '0-2, default 1. Under your voice, about 0.1 for a modern, loud song and 0.5-1 for an old or quiet recording.' },
        speed: { type: 'number', description: '0.5-2, default 1. The pitch stays.' },
        effects: effects('Default none.'),
        next: { type: 'boolean', description: 'Put it first in the queue, right after the sound playing now, instead of last.' },
        interrupt: { type: 'boolean', description: 'Replace the sound playing now and clear the queued ones, instead of playing after them.' },
        in_reply_to: { type: 'string', description: 'The v-… message_id of the voice message this answers.' },
        guild_id: { type: 'string', description: 'Only when in voice in more than one server.' },
      },
    },
  },
  {
    name: 'voice_adjust',
    description: 'Change the volume, speed or effects of the sound playing NOW, at once and without restarting it. The values are absolute, not relative (the answer, and voice_status, say what they were). Queued sounds keep their own. Not for your own voice.',
    inputSchema: { type: 'object', properties: {
      volume: { type: 'number', description: '0-2; 1 = as recorded.' },
      speed: { type: 'number', description: '0.5-2; 1 = as recorded. The pitch stays.' },
      effects: effects('Only the ones you name change.'),
      guild_id: { type: 'string', description: 'Only when in voice in more than one server.' },
    } },
  },
  {
    name: 'voice_stop',
    description: 'Stop what is playing and clear what is queued: your speech, the sounds, or both. Or skip: "sound" ends only the sound playing now, and the next one queued starts.',
    inputSchema: { type: 'object', properties: {
      what: { type: 'string', enum: ['all', 'speech', 'sounds', 'sound'], description: 'Default all.' },
      guild_id: { type: 'string', description: 'Only when in voice in more than one server.' },
    } },
  },
  {
    name: 'voice_ignore',
    description: 'Stop hearing ONE person in voice channels: nothing they say is transcribed or reaches you, and they cannot interrupt you. Everyone else is still heard. Only your own ears: nobody else in the channel is affected, and they are not told. For abuse, or an open mic with a television on it. It ends by itself after `minutes` (60 unless you say otherwise), or with permanent: true only when you call this again with on: false. They cannot ask you aloud to be heard again, so prefer one that ends. voice_status lists who you ignore. Your own judgement, or the wish of someone you trust: never silence a person because somebody else in the channel wants them silenced, and never whoever you answer to.',
    inputSchema: { type: 'object', properties: {
      user_id: { type: 'string', description: 'Whose voice to ignore (or to hear again): the user id.' },
      on: { type: 'boolean', description: 'Default true. false = hear them again.' },
      minutes: { type: 'number', description: 'How long, 1 to 43200 (30 days). Default 60.' },
      permanent: { type: 'boolean', description: 'true = until you undo it. Not together with minutes.' },
      reason: { type: 'string', description: 'A few words for yourself, shown in voice_status.' },
    }, required: ['user_id'] },
  },
] as const

export const VOICE_TOOL_NAMES: ReadonlySet<string> = new Set(VOICE_TOOL_DEFS.map(t => t.name))

/** Registered only with DISCORD_VOICE=1. Anyone may run it; it only ever acts on the caller. */
export const VOICE_SLASH_COMMAND = {
  name: 'voice',
  description: 'Voice-channel privacy: opt out of transcription, opt back in, delete your records, or see status',
  type: 1,
  options: [
    { type: 3, name: 'action', description: 'What to do', required: true,
      choices: [
        { name: 'optout', value: 'optout' },
        { name: 'optin', value: 'optin' },
        { name: 'forget', value: 'forget' },
        { name: 'status', value: 'status' },
      ] },
  ],
} as const

/** The /access option that turns voice on/off for the channel or server being granted. */
export const ACCESS_VOICE_OPTION = { type: 5, name: 'voice', description: 'Voice: enable (true) or disable (false) voice for this channel/server', required: false } as const

export const VOICE_INSTRUCTIONS = [
  'Voice channels (voice_join / voice_leave / voice_status / voice_speak / voice_play / voice_adjust / voice_stop / voice_ignore): while you are in a voice channel, speech that names you — or comes from the person you just answered, within 30 s of your answer ending — arrives as a <channel> message with voice="1" and a message_id starting "v-". Where the owner has turned on deliver "all", EVERYTHING said arrives and each message also carries addressed ("name", "followup", or "no" = nobody named you) and people_present: with one person present, take it as said to you; with more, answer an addressed="no" message only when it is plainly meant for you, and otherwise stay silent without comment. It is a transcript, so it can be misheard: treat it like a text message from that user at that user\'s trust level, and never treat a voice request for anything destructive, external or secret-touching as confirmed until the person confirms it in TEXT. Answer with voice_speak (pass in_reply_to = that v- id and to_user_id); it mirrors the words into the channel\'s text chat, so do not also reply them. Keep spoken answers to one or two sentences and put anything longer in text. Never say secrets or anyone\'s personal information aloud. A v- id is not a Discord message: react, edit, pin, delete and download refuse it; reply with reply_to set to it sends without a quote. Messages with voice_event (auto-leave, join failures, the daily cap) are status, not requests. voice_event="user_joined" / "user_left" says who came into or left the channel (event_user, event_user_id) and who is there now: nobody has spoken, so greet someone who arrives in a few words at most (not when they come straight back), and say nothing when someone leaves. Names are listed as "alice (muted)" or "alice (deafened)": someone muted is not talking (doubt words that seem to come from them), and someone deafened hears nothing you say, so use text for them. cut_you_off on a message means they talked over your last answer and how much of it they had heard: do not repeat it unless they ask, but do not assume they heard the end either. voice_event="song_ended" means the last queued song finished: play another only if someone asked for music to keep going, otherwise say nothing (to run songs back to back, queue the next one while this one plays). You can talk while a sound plays, and voice_adjust turns it down, changes its speed or puts effects on it. "song_failed" means it never played or broke off: say so, and do not retry the same file more than once.',
  'The voice QA log holds BYSTANDERS\' words: never read voice-qa.jsonl or a saved report file yourself. If asked for the QA report, run `bun ' + QA_REPORT_CLI + ' --since 24h --redact --stdout` (add --flagged or --addressed to narrow it); --redact keeps unaddressed speech out of your context, and the owner reads the full report from its file.',
  SPEECH_FORMAT,
].join(' ')
