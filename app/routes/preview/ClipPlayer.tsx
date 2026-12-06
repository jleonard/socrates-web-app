import { useEffect, useState } from "react";
import type { ClipAudio } from "./clip.spike";

/**
 * Clip spike: what the visitor sees while a recorded clip plays and no
 * ElevenLabs session is open. Title, progress and a stop button; the main
 * button also stops it (handled in the view). If the browser refused to
 * start the clip on its own, a Play button starts it with a tap.
 */
export function ClipPlayer({
  title,
  stopLabel,
  playLabel,
  needsTap,
  audio,
  onPlay,
  onStop,
}: {
  title: string;
  stopLabel: string;
  playLabel: string;
  needsTap: boolean;
  audio: ClipAudio | null;
  onPlay: () => void;
  onStop: () => void;
}) {
  const [progress, setProgress] = useState(0);

  // Web Audio has no timeupdate event: poll
  useEffect(() => {
    if (!audio) return;
    const timer = setInterval(
      () =>
        setProgress(
          audio.duration ? Math.min(1, audio.currentTime / audio.duration) : 0,
        ),
      250,
    );
    return () => clearInterval(timer);
  }, [audio]);

  return (
    <div className="fixed left-1/2 -translate-x-1/2 bottom-[calc(12rem_+_env(safe-area-inset-bottom))] z-40 w-[min(22rem,calc(100vw-2rem))] rounded-2xl bg-white text-black shadow-lg px-5 py-4 flex flex-col gap-3">
      <p className="font-bold text-center text-balance">{title}</p>
      <div
        className="h-1.5 w-full rounded-full bg-black/10 overflow-hidden"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
      >
        <div
          className="h-full bg-black transition-[width] duration-200"
          style={{ width: `${progress * 100}%` }}
        />
      </div>
      <div className="flex justify-center gap-2">
        {needsTap && (
          <button
            type="button"
            onClick={onPlay}
            className="rounded-full bg-black text-white px-5 py-1.5 text-sm font-bold"
          >
            {playLabel}
          </button>
        )}
        <button
          type="button"
          onClick={onStop}
          className="rounded-full border border-black/20 px-5 py-1.5 text-sm font-bold"
        >
          {stopLabel}
        </button>
      </div>
    </div>
  );
}
