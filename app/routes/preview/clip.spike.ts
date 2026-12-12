/**
 * Recorded clips on /preview (docs/plans/recorded-clips.md): the guide
 * offers a clip, the agent calls play_clip, the page takes the offer
 * (GET /api/clip/offer), ends the ElevenLabs session, plays the mp3 and
 * starts a new session with the same conversation_id. Moves into /app once
 * clips are on for everyone.
 */

export type ClipLanguage = "en" | "es";

/** What /api/clip/offer returns. */
export type ClipOfferResponse = {
  clip_id: string;
  kind: string;
  title: string;
  url: string;
  duration_s: number;
  language: string;
};

/** The guide's offer in this conversation, taken; null if there is none. */
export async function takeClipOffer(
  conversationId: string,
): Promise<ClipOfferResponse | null> {
  const response = await fetch(
    `/api/clip/offer?conversation_id=${encodeURIComponent(conversationId)}`,
  );
  if (!response.ok) throw new Error(`clip offer ${response.status}`);
  const body = (await response.json()) as { offer: ClipOfferResponse | null };
  return body.offer;
}

/** Tells the guide the clip was heard (best effort). */
export function reportClipPlayed(body: {
  conversation_id: string;
  clip_id: string;
  language: string;
  result: "finished" | "stopped";
  listened_s: number;
}) {
  void fetch("/api/clip/played", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});
}

/** Spoken and shown around a clip, per language. */
export const CLIP_LINES = {
  /** first message of the resumed session */
  resumeLine: {
    en: "Any questions about that story?",
    es: "¿Tienes alguna pregunta sobre la historia?",
  },
  /** first message of the resumed session when the clip couldn't play */
  failedLine: {
    en: "Sorry, the recording didn't play. Shall I tell you the story myself?",
    es: "Lo siento, la grabación no se reprodujo. ¿Te cuento la historia yo?",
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
 * How much louder the clip plays than the mp3 (3 = about +9.5 dB). The page
 * holds the mic during the clip (no second mic prompt on iOS), which keeps
 * iOS in voice-call mode, and that mode plays anything that isn't the call
 * much quieter. A limiter after the gain keeps peaks from distorting.
 * `?clipgain=` on /preview overrides it while we tune.
 */
export const CLIP_GAIN = 3;

/**
 * Inside the visitor's tap: an AudioContext that is allowed to play later
 * without one (iOS needs a tap to start it, then a sound played on it).
 */
export function unlockAudioContext(ctx: AudioContext | null): AudioContext {
  const context = ctx ?? new AudioContext();
  void context.resume();
  const blip = context.createBufferSource();
  blip.buffer = context.createBuffer(1, 1, context.sampleRate);
  blip.connect(context.destination);
  blip.start();
  return context;
}

/**
 * Plays a clip through Web Audio (gain + limiter), not an <audio> element:
 * only Web Audio can make it louder. The mp3 must be readable by the page
 * (same origin, or CloudFront sending Access-Control-Allow-Origin), else the
 * fetch fails.
 */
export class ClipAudio {
  onended: (() => void) | null = null;
  private buffer: AudioBuffer | null = null;
  private source: AudioBufferSourceNode | null = null;
  private startedAt = 0;
  private ctx: AudioContext;

  constructor(ctx: AudioContext) {
    this.ctx = ctx;
  }

  async load(url: string) {
    // `?cors=1`: a URL the browser hasn't cached, so it can't reuse a copy
    // saved before CloudFront sent the CORS header. Not cache: "reload":
    // CloudFront drops the CORS header when the request says no-cache.
    const response = await fetch(`${url}?cors=1`);
    if (!response.ok) throw new Error(`fetch ${response.status}`);
    this.buffer = await this.ctx.decodeAudioData(await response.arrayBuffer());
  }

  /** Throws if the context can't run (no tap yet) or nothing is loaded. */
  async play(gain: number) {
    if (!this.buffer) throw new Error("clip not loaded");
    if (this.ctx.state !== "running") {
      // can stay pending forever without a tap
      await Promise.race([
        this.ctx.resume(),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    }
    if (this.ctx.state !== "running") {
      throw new Error(`AudioContext ${this.ctx.state}`);
    }
    const source = this.ctx.createBufferSource();
    source.buffer = this.buffer;
    const amp = this.ctx.createGain();
    amp.gain.value = gain;
    const limiter = this.ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.1;
    source.connect(amp).connect(limiter).connect(this.ctx.destination);
    source.onended = () => {
      // not after stop(): that clears `source` first
      if (this.source !== source) return;
      this.source = null;
      this.onended?.();
    };
    source.start();
    this.source = source;
    this.startedAt = this.ctx.currentTime;
  }

  stop() {
    const source = this.source;
    this.source = null;
    source?.stop();
  }

  get duration() {
    return this.buffer?.duration ?? 0;
  }

  get currentTime() {
    return this.source ? this.ctx.currentTime - this.startedAt : 0;
  }
}

/**
 * A mic stream the page keeps open across the clip. iOS Safari asks for the
 * mic again when capture restarts after it has been fully off, so the app
 * opens this while the ElevenLabs session still has the mic (no prompt),
 * keeps it through the clip, and closes it once the resumed session has the
 * mic. Kept live: on the iPhone a live hold resumed in 1.3 s with no prompt,
 * and disabling the track didn't make the clip louder anyway. Null if the
 * browser refused.
 */
export async function holdMic(): Promise<MediaStream | null> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: true });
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
