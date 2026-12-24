/** Every Aniwaffle workspace has these voices: https://aniwaffle.com/docs/voices */
export const BUILT_IN_VOICES = [
  { voiceId: 'builtin_voice_039', name: 'Ellis', language: 'en' },
  { voiceId: 'builtin_voice_040', name: 'Naoto', language: 'ja' },
  { voiceId: 'builtin_voice_041', name: 'Yuma', language: 'ja' },
  { voiceId: 'builtin_voice_046', name: 'Itsuki', language: 'ja' },
  { voiceId: 'builtin_voice_048', name: 'Ritsuka', language: 'ja' },
  { voiceId: 'builtin_voice_051', name: 'Maki', language: 'ja' },
  { voiceId: 'builtin_voice_052', name: 'Kosei', language: 'ja' },
  { voiceId: 'builtin_voice_053', name: 'Poppy', language: 'en' },
  { voiceId: 'builtin_voice_054', name: 'Gaku', language: 'ja' },
  { voiceId: 'builtin_voice_056', name: 'Daigo', language: 'ja' },
  { voiceId: 'builtin_voice_057', name: 'Julian', language: 'en' },
  { voiceId: 'builtin_voice_058', name: 'Reiji', language: 'ja' },
  { voiceId: 'builtin_voice_059', name: 'Sosuke', language: 'ja' },
  { voiceId: 'builtin_voice_061', name: 'Kenta', language: 'ja' },
  { voiceId: 'builtin_voice_062', name: 'Nagi', language: 'ja' },
  { voiceId: 'builtin_voice_063', name: 'Indie', language: 'en' },
  { voiceId: 'builtin_voice_065', name: 'Yukino', language: 'ja' },
  { voiceId: 'builtin_voice_066', name: 'Reika', language: 'ja' },
  { voiceId: 'builtin_voice_067', name: 'Miharu', language: 'ja' },
  { voiceId: 'builtin_voice_068', name: 'Kohana', language: 'ja' },
  { voiceId: 'builtin_voice_069', name: 'Shiho', language: 'ja' },
  { voiceId: 'builtin_voice_070', name: 'Chinatsu', language: 'ja' },
] as const;

type BuiltInVoice = (typeof BUILT_IN_VOICES)[number];

/** The name of a built-in voice, or the ID of any voice in the workspace. */
export type AniwaffleSpeaker = BuiltInVoice['name'] | (string & {});

export function toVoiceId(speaker: string): string {
  return BUILT_IN_VOICES.find(voice => voice.name === speaker)?.voiceId ?? speaker;
}

export function builtInLanguage(voiceId: string): BuiltInVoice['language'] | undefined {
  return BUILT_IN_VOICES.find(voice => voice.voiceId === voiceId)?.language;
}
