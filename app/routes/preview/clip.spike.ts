/**
 * Phase 0 of the recorded-clips plan (docs/plans/recorded-clips.md): one
 * hard-coded Frick clip, played between two ElevenLabs sessions on
 * /preview only. Text: docs/plans/spike-clip-fragonard.md. The real
 * feature replaces this with offers from the guide (GET /api/clip/offer).
 */

export type ClipLanguage = "en" | "es";

const CDN = "https://d18wgkub2vz70r.cloudfront.net/stories";

export const SPIKE_CLIP = {
  clip_id: "spike-fragonard-progress-of-love",
  // what kind of recording; later also answers, interviews, ...
  kind: "story",
  title: {
    en: "The paintings Madame du Barry sent back",
    es: "Las pinturas que Madame du Barry devolvió",
  },
  url: {
    en: `${CDN}/spike-fragonard-progress-of-love-en.mp3`,
    es: `${CDN}/spike-fragonard-progress-of-love-es.mp3`,
  },
  /** first message of the resumed session */
  resumeLine: {
    en: "Any questions about that story?",
    es: "¿Tienes alguna pregunta sobre la historia?",
  },
  stop: { en: "Stop", es: "Detener" },
  play: { en: "Play", es: "Reproducir" },
} as const;

/** The tool's `language` argument (ISO 639-1); anything else is English. */
export function clipLanguage(value: unknown): ClipLanguage {
  return typeof value === "string" && value.toLowerCase().startsWith("es")
    ? "es"
    : "en";
}

/**
 * Resolves once `isSpeaking` has been false for `quietMs` in a row, or after
 * `maxMs` at the latest: lets the agent finish its "Here it is" before the
 * session ends. Returns whether it timed out.
 */
export function waitForQuiet(
  isSpeaking: () => boolean,
  quietMs = 500,
  maxMs = 4000,
): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    let quietSince = isSpeaking() ? null : started;
    const timer = setInterval(() => {
      const now = Date.now();
      if (isSpeaking()) quietSince = null;
      else quietSince ??= now;
      if (quietSince !== null && now - quietSince >= quietMs) {
        clearInterval(timer);
        resolve(false);
      } else if (now - started >= maxMs) {
        clearInterval(timer);
        resolve(true);
      }
    }, 100);
  });
}

/**
 * A blob URL for 0.1 s of silence (WAV). Played on the visitor's tap of the
 * main button so the clip's <audio> element is "unlocked": iOS Safari only
 * lets an element play without a tap once it has played after one.
 */
export function silentWavUrl(): string {
  const sampleRate = 8000;
  const samples = sampleRate / 10;
  const buffer = new ArrayBuffer(44 + samples);
  const view = new DataView(buffer);
  const write = (offset: number, text: string) =>
    [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  write(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true); // byte rate (8-bit mono)
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample
  write(36, "data");
  view.setUint32(40, samples, true);
  for (let i = 0; i < samples; i++) view.setUint8(44 + i, 128); // 8-bit silence
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

/**
 * iOS 17+ Safari: what the page's audio is for. "playback" while the clip
 * plays (media volume, loudspeaker), "auto" again before the mic is needed:
 * capture fails under "playback". Other browsers: no-op.
 */
export function setAudioSessionType(type: "playback" | "auto") {
  const session = (navigator as Navigator & { audioSession?: { type: string } })
    .audioSession;
  if (session) session.type = type;
}

/**
 * How long after the session ends the clip starts, so the mic is released
 * first: Safari keeps an element that starts while the mic is open in the
 * voice-call route (earpiece, call volume) for its whole playback.
 */
export const MIC_RELEASE_MS = 300;

/**
 * A mic stream the page keeps open across the clip. iOS Safari asks for the
 * mic again when capture restarts after it has been fully off, so the app
 * opens this while the ElevenLabs session still has the mic (no prompt),
 * keeps it through the clip, and closes it once the resumed session has the
 * mic. A live track keeps iOS in voice-call mode (quiet clip) even with the
 * audio session set to "playback", so the track is disabled. Null if the
 * browser refused.
 */
export async function holdMic(): Promise<MediaStream | null> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    // disabled, not stopped: Safari turns the mic hardware off (so iOS can
    // leave the quiet voice-call mode) but the page still holds the mic
    stream.getAudioTracks().forEach((track) => (track.enabled = false));
    return stream;
  } catch {
    return null;
  }
}

export function releaseMic(stream: MediaStream | null) {
  stream?.getTracks().forEach((track) => track.stop());
}

/** For the logs: "none", "ended", or "live" plus "-disabled" / "-muted". */
export function micState(stream: MediaStream | null): string {
  const track = stream?.getAudioTracks()[0];
  if (!track) return "none";
  if (track.readyState === "ended") return "ended";
  return (
    "live" + (track.enabled ? "" : "-disabled") + (track.muted ? "-muted" : "")
  );
}
