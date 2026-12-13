import { ConversationProvider, useConversation } from "@elevenlabs/react";
import * as Sentry from "@sentry/react";
import { MainButton } from "components/MainButton/MainButton";
import { MainButtonModes } from "components/MainButton/MainButton.types";
import { PurchaseButton } from "components/PurchaseButton/PurchaseButton";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  useLoaderData,
  useNavigate,
  useRevalidator,
  useSubmit,
} from "react-router";
import { pickFirstMessage } from "~/utils/elevenlabs/firstMessages";
import { logAppEventFromClient } from "~/utils/events/appEvents.client";
import { DEFAULT_LOCALE } from "~/utils/i18n/config";
import {
  setAppConversation,
  setConversationTag,
  setPlaceTag,
  setVisitorScope,
  step,
} from "~/utils/observability.client";
import type { loader } from "./loader";
import { ClipPlayer } from "./ClipPlayer";
import {
  CLIP_LINES,
  CLIP_GAIN,
  takeClipOffer,
  reportClipPlayed,
  ClipAudio,
  unlockAudioContext,
  clipLanguage,
  waitForQuiet,
  holdMic,
  releaseMic,
  micState,
  type ClipLanguage,
} from "./clip.spike";

/** How a clip ended: error = it couldn't be loaded (clip spike). */
type ClipResult = "finished" | "stopped" | "error";

/** How a session after a clip starts (clip spike). */
type ClipResume = {
  clipId: string;
  conversationId?: string;
  language: ClipLanguage;
  firstMessage: string;
};

// stores
import { usePlaceStore } from "~/stores/placeStore";
import { useTranscriptStore } from "../../stores/transcriptStore";

import { AudioPlayer } from "components/AudioPlayer/AudioPlayer";
import { Circles } from "components/Circles/Circles";
import { CircleMode } from "components/Circles/Circles.types";
import { EBMMessage } from "components/EBMMessage/EBMMessage";
import { GreetingButton } from "components/GreetingButton/GreetingButton";
import LocationModal from "components/LocationModal/LocationModal";
import { MicHelp } from "components/MicHelp/MicHelp";
import { OfflineDialog } from "components/OfflineDialog/OfflineDialog";
import { useNetworkStatus } from "~/hooks/useNetworkStatus";
import { useSoundEffects } from "~/hooks/useSoundEffects";
import { useSpeechStats } from "~/hooks/useSpeechStats";
import { trackEvent } from "~/utils/googleAnalytics";

import { AvatarConnection } from "types/avatar";

import {
  getFreshLocation,
  rememberLocation,
  requestInitialLocation,
  resolvePendingPermission,
} from "~/utils/location.client";
import {
  classifyMicError,
  detectMicBrowser,
  getMicPermission,
  micGrantedBefore,
  rememberMicGranted,
  type MicBrowser,
  type MicProblem,
} from "~/utils/mic.client";

/**
 * How long the agent must stay quiet before the UI goes from "speaking" back
 * to "listening". Longer than a pause between sentences, short enough that
 * the end of a reply still feels immediate.
 */
const AGENT_PAUSE_MS = 500;

const ParentComponent: React.FC = () => {
  const { t } = useTranslation();
  const {
    access,
    elevenLabsId,
    startLanguage,
    resumeLanguages,
    firstMessageAllowed,
    voiceId,
    shouldPlayGreeting,
    sessionId,
    user,
    user_profile,
    place,
    locale,
  } = useLoaderData<typeof loader>();

  // this is used to post to the action
  const submit = useSubmit();

  // this is used to refresh the page when we want
  // to call the loader again
  const revalidator = useRevalidator();

  const navigate = useNavigate();

  // used for errors that should be presented to the user. The id remounts
  // the message, so a repeat of the same error shows again (it hides itself
  // after 7s and used to stay hidden)
  const [error, setErrorState] = useState<{ text: string; id: number } | null>(
    null,
  );
  const setError = useCallback(
    (text: string) => setErrorState({ text, id: Date.now() }),
    [],
  );

  // mic access
  const [, setMicAllowed] = useState<boolean | null>(null);
  // why the mic couldn't be used, with steps for this browser (MicHelp)
  const [micHelp, setMicHelp] = useState<{
    problem: MicProblem;
    browser: MicBrowser;
  } | null>(null);
  // the heads-up before the browser's own mic prompt
  const [micPriming, setMicPriming] = useState(false);

  // user coordinates
  const [coords, setCoords] = useState<{ lat: number; long: number } | null>(
    null,
  );

  // used to present 'no internet' dialog to the user
  const [hasInternet, setHasInternet] = useState(true);

  // Location permission modal state. Shown from the first render (also in
  // the server HTML), so nothing else can sit on top of it before it opens.
  const [showLocationModal, setShowLocationModal] = useState(true);

  const [locationPermissionStatus, setLocationPermissionStatus] = useState<
    "pending" | "granted" | "denied"
  >("pending");

  // NEW
  const [avatarConnection, setAvatarConnection] =
    useState<AvatarConnection>("disconnected");

  const [buttonMode, setButtonMode] = useState<MainButtonModes>("disconnected");
  const [circleMode, setCircleMode] = useState<CircleMode>("idle");

  const addEntry = useTranscriptStore((state) => state.addEntry);

  /**
   * monitor network availability
   */
  const isOnline = useNetworkStatus();
  useEffect(() => {
    setHasInternet(isOnline);
  }, [isOnline]);

  /**
   * poll for exipiration changes
   */
  useEffect(() => {
    const interval = setInterval(() => {
      console.log("check expiration");
      submit({ intent: "check-expiration" }, { method: "POST" });
    }, 60_000);

    return () => clearInterval(interval);
  }, []);

  // tracks the response time from the AI
  let responseTimeComparison: Date | null = null;

  /*
   * The activePlace in storage is sent to elevenlabs
   * the 11labs tool sends to to our agenent webhook
   * it can be used to change agent behavior
   * and to change business logic in the api.agent.webhook.server
   */
  const setActivePlace = usePlaceStore((state) => state.setActivePlace);

  useEffect(() => {
    if (place) setActivePlace(place);
  }, [place]);

  const activePlace = usePlaceStore((state) => state.activePlace);

  // audio cues: connect, disconnect, error, and a loop while the agent works on a reply
  const sounds = useSoundEffects();
  // an error is usually followed by a disconnect: play error.mp3 once, not off.mp3 too
  const errorAtRef = useRef(0);
  const recentError = () => Date.now() - errorAtRef.current < 3000;
  const playSound = sounds.play;
  const playError = useCallback(() => {
    if (Date.now() - errorAtRef.current >= 3000) playSound("error");
    errorAtRef.current = Date.now();
  }, [playSound]);

  /*
   * Sentry: who and where for every event from this session, and the first
   * step breadcrumb. Tags only (no email); see observability.client.ts.
   */
  useEffect(() => {
    setVisitorScope({
      userId: user_profile?.user_id ?? user.id,
      role: user.is_anonymous ? "guest" : "user",
      place: place ?? null,
      promo: access?.promo_code ?? null,
      agentId: elevenLabsId,
      access: access?.category ?? null,
      locale,
      startLanguage: startLanguage ?? null,
    });
    step("page shown", { place, greeting: shouldPlayGreeting });
    // once per page load; place changes are tagged below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setPlaceTag(activePlace);
  }, [activePlace]);

  // when Start was pressed / the conversation connected, for step timings
  const connectStartRef = useRef<number | null>(null);
  const connectedAtRef = useRef<number | null>(null);
  const messageCountRef = useRef(0);
  // ElevenLabs conversation id of the live session, for the logged steps
  const conversationIdRef = useRef<string | null>(null);
  // pending switch back to "listening" after the agent stops speaking
  const listeningTimerRef = useRef<ReturnType<typeof setTimeout>>();
  // mic level and speech detection per session, logged on disconnect
  const speech = useSpeechStats();
  // the SDK callbacks below read the latest conversation through this
  const conversationRef = useRef<ReturnType<typeof useConversation>>();

  /*
   * Recorded clips (docs/plans/recorded-clips.md). While a clip plays
   * there is no ElevenLabs session: play_clip ends the session and the mp3
   * plays through Web Audio, boosted (the page keeps the mic so iOS doesn't
   * ask again, which keeps iOS in quiet call mode); when the clip ends (or
   * is stopped) a new session starts with the same conversation_id. These refs let the SDK callbacks tell that
   * handoff apart from the visitor hanging up and calling back.
   */
  // our conversation_id (the dynamic variable), reused by the resumed session
  const appConversationIdRef = useRef<string | null>(null);
  // the clip playing now; set before the session ends
  const clipRef = useRef<{
    clipId: string;
    kind: string;
    title: string;
    language: ClipLanguage;
    waitTimedOut: boolean;
    disconnectedAt: number | null;
    // null until the mp3 actually starts
    startedAt: number | null;
  } | null>(null);
  // the clip that just ended, until the resumed session connects
  const resumeRef = useRef<{
    clipId: string;
    kind: string;
    title: string;
    language: ClipLanguage;
    result: ClipResult;
    listenedS: number;
    endedAt: number;
  } | null>(null);
  // Web Audio for clips: the context is unlocked on the visitor's first tap
  // (iOS); one ClipAudio per clip, loading from play_clip on
  const clipCtxRef = useRef<AudioContext | null>(null);
  const clipAudioRef = useRef<ClipAudio | null>(null);
  const clipLoadRef = useRef<Promise<unknown> | null>(null);
  // our own mic stream, open from just before the session ends until the
  // resumed session has the mic, so iOS doesn't ask again
  const micHoldRef = useRef<MediaStream | null>(null);
  const [clip, setClip] = useState<{
    title: string;
    language: ClipLanguage;
    // the browser refused to start it without a tap: show a Play button
    needsTap: boolean;
  } | null>(null);
  // the latest startConversation / endClip, for handlers created earlier
  const startConversationRef = useRef<(resume?: ClipResume) => Promise<void>>();
  const endClipRef = useRef<(result: ClipResult) => void>();
  const playClipAudioRef = useRef<(source: "auto" | "tap") => Promise<void>>();

  const conversation = useConversation({
    clientTools: {
      // non-blocking client tool on the preview agent: "play the clip the
      // guide just offered"
      play_clip: async (params: Record<string, unknown> = {}) => {
        if (clipRef.current) return;
        const appConversationId = appConversationIdRef.current;
        let offer: Awaited<ReturnType<typeof takeClipOffer>> = null;
        let offerError: string | null = null;
        try {
          offer = appConversationId
            ? await takeClipOffer(appConversationId)
            : null;
        } catch (error) {
          offerError = error instanceof Error ? error.message : String(error);
        }
        step("clip requested", {
          clip_id: offer?.clip_id ?? null,
          language: offer?.language ?? null,
          language_arg: params.language ?? null,
          conversation_id: conversationIdRef.current,
          ...(offerError && { error: offerError }),
        });
        // nothing offered (or already taken): the session carries on
        if (!offer || clipRef.current) return;
        const language = clipLanguage(offer.language);
        clipCtxRef.current ??= new AudioContext();
        const audio = new ClipAudio(clipCtxRef.current);
        audio.onended = () => endClipRef.current?.("finished");
        clipAudioRef.current = audio;
        // download and decode while the agent finishes its "Here it is";
        // resolves to the error if it fails
        clipLoadRef.current = audio
          .load(offer.url)
          .then(() => null)
          .catch((error: unknown) => error);
        const waitTimedOut = await waitForQuiet(
          () => conversationRef.current?.isSpeaking ?? false,
        );
        // while the session still has the mic, so this doesn't prompt
        releaseMic(micHoldRef.current);
        micHoldRef.current = await holdMic();
        clipRef.current = {
          clipId: offer.clip_id,
          kind: offer.kind,
          title: offer.title,
          language,
          waitTimedOut,
          disconnectedAt: null,
          startedAt: null,
        };
        setClip({
          title: offer.title,
          language,
          needsTap: false,
        });
        clearTimeout(listeningTimerRef.current);
        setCircleMode("speaking");
        setButtonMode("speaking");
        // end first (no minutes, no concurrency slot); the clip starts in
        // onDisconnect
        conversationRef.current?.endSession();
      },
    },
    onConnect: ({ conversationId }) => {
      const resumed = resumeRef.current;
      resumeRef.current = null;
      // the handoff back from a clip is one conversation to the visitor
      if (!resumed) sounds.play("on");
      connectedAtRef.current = Date.now();
      messageCountRef.current = 0;
      setConversationTag(conversationId);
      conversationIdRef.current = conversationId;
      speech.start(
        () => conversationRef.current?.getInputVolume() ?? NaN,
        () => conversationRef.current?.isSpeaking ?? false,
      );
      step("conversation connected", {
        conversation_id: conversationId,
        connect_ms: connectStartRef.current
          ? Date.now() - connectStartRef.current
          : null,
      });
      // logged here, not after startSession(): with SDK 1.x it returns
      // nothing, and only sessions that actually connected should count
      logAppEventFromClient({
        event_type: "conversation_started",
        event_message: "New Conversation",
        event_details: {
          user_id: user_profile.user_id,
          ...(resumed && { resumed_after_clip: resumed.clipId }),
        },
      });
      if (resumed) {
        step("clip resumed", {
          clip_id: resumed.clipId,
          // clip end -> agent connected
          resume_connect_ms: Date.now() - resumed.endedAt,
          mic_hold: micState(micHoldRef.current),
        });
        // the session has the mic now
        releaseMic(micHoldRef.current);
        micHoldRef.current = null;
        // the new session's LLM starts empty: tell it what just happened
        // (adds context without making the agent reply)
        conversationRef.current?.sendContextualUpdate(
          resumed.result === "error"
            ? `The recorded clip "${resumed.title}" could not be played. If the visitor asks, apologize briefly and tell them about it yourself.`
            : `The visitor just listened to a recorded clip, "${resumed.title}", ` +
                (resumed.result === "finished"
                  ? "to the end."
                  : `and stopped it after ${resumed.listenedS} seconds.`) +
                " If they ask about it, answer as usual.",
        );
      }
      setButtonMode("listening");
      setCircleMode("preconnect");
      setTimeout(() => {
        setCircleMode("connected");
      }, 250); // matches preconnect transition duration
    },
    onDisconnect: (details) => {
      // ended by play_clip: the clip is playing, keep its sound and UI
      const forClip = clipRef.current !== null;
      if (recentError()) sounds.stopProcessing();
      else if (!forClip) sounds.play("off");
      step(
        "conversation disconnected",
        {
          // user = the visitor (or the app) ended it; agent = ElevenLabs
          // closed it; error = the connection failed
          reason: details.reason,
          ...(forClip && { for_clip: clipRef.current?.clipId }),
          ...(details.reason === "error" && { message: details.message }),
          ...(details.reason === "agent" && {
            close_code: details.context?.code,
          }),
          conversation_id: conversationIdRef.current,
          duration_ms: connectedAtRef.current
            ? Date.now() - connectedAtRef.current
            : null,
          messages: messageCountRef.current,
          // user_transcripts, mic_*, vad_*, first_speech_ms
          ...speech.stop(),
        },
        details.reason === "error" ? "warning" : "info",
      );
      connectedAtRef.current = null;
      conversationIdRef.current = null;
      clearTimeout(listeningTimerRef.current);
      setConversationTag(null);
      if (forClip) {
        if (clipRef.current) clipRef.current.disconnectedAt = Date.now();
        void playClipAudioRef.current?.("auto");
        return;
      }
      setCircleMode("idle");
      setButtonMode("disconnected");
    },

    onMessage: (message) => {
      messageCountRef.current += 1;
      const now = new Date();
      let responseTime;
      // the transcript store and event_log keep the old "user" / "ai" names
      const speaker = message.role === "user" ? "user" : "ai";
      if (speaker === "user") {
        responseTimeComparison = now;
        sounds.startProcessing();
        speech.userTranscript();
      }
      if (speaker === "ai") {
        sounds.stopProcessing();
        // set the response time
        responseTime = responseTimeComparison
          ? now.getTime() - responseTimeComparison.getTime()
          : undefined;

        responseTimeComparison = null;
      }

      logAppEventFromClient({
        event_type: speaker === "user" ? "user_spoke" : "agent_spoke",
        event_message: message.message,
        event_details: { user_id: user_profile.user_id },
      });

      addEntry(
        {
          timestamp: new Date(),
          text: message.message,
          speaker,
          location: coords ?? undefined,
          ...(responseTime !== undefined && { response_time: responseTime }),
        },
        user?.id,
      );
    },
    onModeChange: (modeObj) => {
      clearTimeout(listeningTimerRef.current);
      if (modeObj.mode === "speaking") {
        sounds.stopProcessing();
        setCircleMode("speaking");
        setButtonMode("speaking");
        return;
      }
      // over WebRTC the SDK takes the mode from LiveKit's active speaker, so
      // it reports "listening" in every pause between sentences: only switch
      // once the agent has stayed quiet, or the button and circles flicker
      listeningTimerRef.current = setTimeout(() => {
        setCircleMode("connected");
        setButtonMode("listening");
      }, AGENT_PAUSE_MS);
    },
    // only sent when the agent lists vad_score in its client_events
    onVadScore: ({ vadScore }) => speech.vad(vadScore),
    onError: (error: string) => {
      // SDK 1.x reports a failed start here (startSession() no longer
      // throws): before the session connected, it's a start failure
      if (connectedAtRef.current === null) {
        if (resumeRef.current) {
          step("clip resume failed", { error }, "warning");
          releaseMic(micHoldRef.current);
          micHoldRef.current = null;
          // a manual retry starts a normal conversation
          resumeRef.current = null;
        }
        step("conversation start failed", { error }, "error");
        Sentry.captureMessage(`app view : start failed: ${error}`, "error");
        playError();
        setError(t("errors.start_failed"));
        return;
      }
      Sentry.captureMessage(error, "error");
      playError();
      setError(error);
    },
  });
  conversationRef.current = conversation;

  const startConversation = useCallback(
    async (resume?: ClipResume) => {
      const freshCoords = await getFreshLocation(coords);
      setCoords(freshCoords);
      rememberLocation(freshCoords);
      const user_lat = freshCoords?.lat ?? 0;
      const user_long = freshCoords?.long ?? 0;
      const user_session = `${user.id}__${sessionId}`;
      // after a clip: the same conversation, so the guide keeps its history
      const conversation_id =
        resume?.conversationId ??
        crypto.randomUUID().split("-").slice(0, 2).join("-");
      appConversationIdRef.current = conversation_id;
      setAppConversation(conversation_id);
      try {
        // without the mic the SDK would only ask again and fail again: stop
        // here, MicHelp says what to do
        if (!(await requestMicAccess())) return;

        // after a clip: in the clip's language, if the agent can start in it
        const sessionLanguage = resume
          ? resumeLanguages.find((l) => l === resume.language)
          : startLanguage;

        // spoken right after connecting, so visitors hear it's listening; in
        // the language the session starts in (the agent's default is English)
        const firstMessage = !firstMessageAllowed
          ? undefined
          : resume
            ? resume.firstMessage
            : pickFirstMessage(startLanguage);

        // Start the conversation with your agent
        step("conversation connecting", {
          agent: elevenLabsId,
          place: activePlace,
          start_language: sessionLanguage ?? null,
          first_message: firstMessage ?? null,
          voice_id: voiceId,
          ...(resume && { resumed_after_clip: resume.clipId }),
        });
        // returns right away; connection, failure and the rest arrive through
        // the callbacks above (onConnect / onError / onDisconnect)
        conversation.startSession({
          agentId: elevenLabsId,
          connectionType: "webrtc",
          dynamicVariables: {
            user_lat,
            user_long,
            user_id: user_profile?.user_id ?? user.id,
            user_session,
            conversation_id,
            place: activePlace,
          },
          // venue's language (from the loader) as the first guess; the agent
          // switches to whatever language the visitor actually speaks
          // and the venue's own voice, if it has one (PLACE_VOICES)
          ...((sessionLanguage || firstMessage || voiceId) && {
            overrides: {
              ...((sessionLanguage || firstMessage) && {
                agent: {
                  ...(sessionLanguage && { language: sessionLanguage }),
                  ...(firstMessage && { firstMessage }),
                },
              }),
              ...(voiceId && { tts: { voiceId } }),
            },
          }),
        });
      } catch (error) {
        step(
          "conversation start failed",
          { error: error instanceof Error ? error.message : String(error) },
          "error",
        );
        if (error instanceof Error) {
          Sentry.captureException(error);
        } else {
          Sentry.captureException(
            new Error(
              `app view : startConversation failed: ${JSON.stringify(error)}`,
            ),
          );
        }
        playError();
        setError(t("errors.start_failed"));
      }
    },
    [
      conversation,
      user,
      coords,
      elevenLabsId,
      startLanguage,
      resumeLanguages,
      firstMessageAllowed,
      voiceId,
      playError,
    ],
  );
  startConversationRef.current = startConversation;

  /** Clip spike: the clip ended or was stopped; log it and resume. */
  const endClip = (result: ClipResult) => {
    const playing = clipRef.current;
    if (!playing) return;
    const audio = clipAudioRef.current;
    if (audio) {
      audio.onended = null;
      audio.stop();
    }
    clipAudioRef.current = null;
    const listenedS = playing.startedAt
      ? Math.round((Date.now() - playing.startedAt) / 1000)
      : 0;
    step("clip ended", {
      clip_id: playing.clipId,
      result,
      listened_s: listenedS,
      duration_s: audio?.duration ? Math.round(audio.duration) : null,
      mic_hold: micState(micHoldRef.current),
    });
    logAppEventFromClient({
      event_type: "clip_played",
      event_message: playing.title,
      event_details: {
        user_id: user_profile.user_id,
        clip_id: playing.clipId,
        kind: playing.kind,
        language: playing.language,
        result,
        listened_s: listenedS,
        conversation_id: appConversationIdRef.current,
      },
    });
    // the guide uses its text for follow-ups and won't offer it again
    if (result !== "error" && appConversationIdRef.current) {
      reportClipPlayed({
        conversation_id: appConversationIdRef.current,
        clip_id: playing.clipId,
        language: playing.language,
        result,
        listened_s: listenedS,
      });
    }
    resumeRef.current = { ...playing, result, listenedS, endedAt: Date.now() };
    clipRef.current = null;
    setClip(null);
    setCircleMode("idle");
    setButtonMode("disconnected");
    connectStartRef.current = Date.now();
    void startConversationRef.current?.({
      clipId: playing.clipId,
      conversationId: appConversationIdRef.current ?? undefined,
      language: playing.language,
      firstMessage: (result === "error"
        ? CLIP_LINES.failedLine
        : CLIP_LINES.resumeLine)[playing.language],
    });
  };
  endClipRef.current = endClip;

  /**
   * Clip spike: start the mp3, after the session has ended ("auto") or from
   * the card's Play button when the browser refused that ("tap").
   */
  const playClipAudio = async (source: "auto" | "tap") => {
    const playing = clipRef.current;
    const audio = clipAudioRef.current;
    if (!playing || !audio || playing.startedAt) return;
    const describe = (error: unknown) =>
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error);
    const loadError = await clipLoadRef.current;
    if (clipAudioRef.current !== audio) return; // stopped while loading
    if (loadError) {
      // can't be fixed with a tap (e.g. CloudFront without CORS): go back
      // to the agent
      step(
        "clip play failed",
        { source, stage: "load", error: describe(loadError) },
        "warning",
      );
      endClip("error");
      return;
    }
    const gain =
      Number(new URLSearchParams(window.location.search).get("clipgain")) ||
      CLIP_GAIN;
    try {
      await audio.play(gain);
    } catch (error) {
      step(
        "clip play failed",
        { source, stage: "play", error: describe(error) },
        "warning",
      );
      // a tap may start audio: the card shows a Play button
      setClip((c) => c && { ...c, needsTap: true });
      return;
    }
    playing.startedAt = Date.now();
    setClip((c) => c && { ...c, needsTap: false });
    step("clip started", {
      clip_id: playing.clipId,
      language: playing.language,
      source,
      gain,
      wait_timed_out: playing.waitTimedOut,
      // session ended -> clip audible
      disconnect_to_play_ms: playing.disconnectedAt
        ? playing.startedAt - playing.disconnectedAt
        : null,
      mic_hold: micState(micHoldRef.current),
    });
  };
  playClipAudioRef.current = playClipAudio;

  /** Inside the visitor's tap: lets clips play later without one (iOS). */
  const unlockClipAudio = () => {
    clipCtxRef.current = unlockAudioContext(clipCtxRef.current);
  };

  const stopConversation = useCallback(() => {
    logAppEventFromClient({
      event_type: "conversation_ended",
      event_message: "Conversation Ended",
      event_details: { user_id: user_profile.user_id },
    });
    // SDK 1.x also ends a session that is still connecting
    conversation.endSession();
  }, [conversation]);

  const handleMainButtonPress = () => {
    // during a clip the main button is its stop button
    if (clipRef.current) {
      step("clip stop pressed", { source: "main_button" });
      endClip("stopped");
      return;
    }
    if (avatarConnection === "disconnected" || avatarConnection === "error") {
      // stop the greeting right away if it is playing
      stopGreeting();
      // unlock audio inside the tap (required on iOS) and load the files
      sounds.prepare();
      unlockClipAudio();
      // a new try: the mic help comes back if the mic is still refused
      setMicHelp(null);

      connectStartRef.current = Date.now();
      step("start pressed", { greeting_started: greetingStarted });
      startConversation();
      trackEvent({
        action: "user-conversation-started",
        category: "conversation",
        label: "press to connect",
      });
      // if the access doesn't have an expiration, set it
      if (!access?.expiration && access?.access_id) {
        const formData = new FormData();
        formData.append("intent", "set-expiration");
        formData.append("access_id", access.access_id);
        submit(formData, { method: "post" });
      }
    } else {
      trackEvent({
        action: "user-conversation-ended",
        category: "conversation",
        label: "press to disconnect",
      });
      sounds.stopProcessing();
      step("stop pressed", {
        // what the visitor saw when they tapped (connecting / listening /
        // speaking), and whether the agent's audio was actually playing
        button_mode: buttonMode,
        agent_speaking: conversation.isSpeaking,
        conversation_id: conversationIdRef.current,
        duration_ms: connectedAtRef.current
          ? Date.now() - connectedAtRef.current
          : null,
        messages: messageCountRef.current,
      });
      stopConversation();
      if (access?.expiration && new Date(access?.expiration) > new Date()) {
        console.log("expired! revalidate ", access);
        revalidator.revalidate();
      }
    }
  };

  // the mic-blocked error sound plays once per page load, not on every tap
  const micErrorPlayedRef = useRef(false);

  /** true when the mic can be used; otherwise shows MicHelp */
  const requestMicAccess = async (): Promise<boolean> => {
    const before = await getMicPermission();
    if (before === "granted") rememberMicGranted();
    // heads-up while the browser's own prompt is up: visitors who tap
    // "Don't Allow" by reflex stay blocked (iOS Safari: until a reload)
    setMicPriming(before !== "granted" && !micGrantedBefore());
    try {
      await navigator.mediaDevices.getUserMedia({ audio: true });
      setMicAllowed(true);
      rememberMicGranted();
      step("mic allowed");
      //stream.getTracks().forEach((track) => track.stop());
      return true;
    } catch (err) {
      const permission = await getMicPermission();
      const browser = detectMicBrowser();
      const problem = classifyMicError(err, permission);
      step(
        "mic denied",
        {
          error:
            err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          problem,
          browser,
          permission_before: before,
          permission,
          user_agent: navigator.userAgent,
        },
        "warning",
      );
      if (err instanceof Error) {
        Sentry.captureException(err);
      } else {
        Sentry.captureException(
          new Error(`requestMicAccess failed: ${JSON.stringify(err)}`),
        );
      }
      setMicAllowed(false);
      setMicHelp({ problem, browser });
      if (!micErrorPlayedRef.current) {
        micErrorPlayedRef.current = true;
        playError();
      }
      return false;
    } finally {
      setMicPriming(false);
    }
  };

  const requestLocationPermission = async () => {
    // the modal's tap is the user gesture browsers need before playing audio;
    // start the greeting before awaiting anything so the gesture still counts
    if (shouldPlayGreeting) startGreeting();
    const { coords, status } = await requestInitialLocation();
    // "denied" here also covers a phone that refused or timed out
    step(status === "granted" ? "location allowed" : "location denied");
    setCoords(coords);
    rememberLocation(coords);
    setLocationPermissionStatus(status);
    setShowLocationModal(false);
  };

  const handleLocationModalClose = () => {
    step("location dismissed");
    if (shouldPlayGreeting) startGreeting();
    setShowLocationModal(false);
    if (locationPermissionStatus === "pending") {
      const { coords, status } = resolvePendingPermission();
      setCoords(coords);
      setLocationPermissionStatus(status);
    }
  };

  useEffect(() => {
    setAvatarConnection(conversation.status);
  }, [conversation.status]);

  useEffect(() => {
    if (avatarConnection === "connecting") {
      // CONNECTING
      setCircleMode("processing");
      setButtonMode("connecting");
    }
    // a failed start never connects, so onDisconnect doesn't reset the UI
    if (avatarConnection === "error") {
      setCircleMode("idle");
      setButtonMode("disconnected");
    }
  }, [avatarConnection]);

  /*
   * greeting logic
   */
  type AudioPlayerHandle = {
    stop: () => void;
    play: () => void;
  };
  const audioRef = useRef<AudioPlayerHandle>(null);

  // once started (from the location modal or the tap-anywhere overlay), the
  // overlay goes away so it can't swallow the next tap (e.g. on Start)
  const [greetingStarted, setGreetingStarted] = useState(false);

  // stable, or AudioPlayer rebuilds its <audio> on every render and cuts the
  // greeting off mid-play
  const greetingSrc = `https://d18wgkub2vz70r.cloudfront.net/greetings/${activePlace}-${locale}.mp3`;
  // without the primary src or duplicates: for English visitors the
  // default-language file IS the primary, and retrying it just fails again
  const greetingFallbacks = useMemo(
    () =>
      [
        ...new Set([
          `https://d18wgkub2vz70r.cloudfront.net/greetings/${activePlace}-${DEFAULT_LOCALE}.mp3`,
          "/audio/greetings/wonderway.mp3",
        ]),
      ].filter((url) => url !== greetingSrc),
    [activePlace, greetingSrc],
  );

  const handleGreetingEnded = () => {
    step("greeting finished");
    setCircleMode("idle");
    submit({ intent: "greeted", user_id: user.id }, { method: "post" });
  };

  const startGreeting = () => {
    setGreetingStarted(true);
    audioRef.current?.play();
  };

  const stopGreeting = () => {
    audioRef.current?.stop();
  };

  const buttonLabel = shouldPlayGreeting
    ? t("global.start_btn")
    : t("global.talk_btn");

  // text feedback on the agent's state, shown at the top of the screen
  const stateText: Record<MainButtonModes, string> = {
    // names the button, since this text sits at the top of the screen;
    // "begin" when the button itself says Start ("Tap Start to begin")
    disconnected: t(
      shouldPlayGreeting ? "main_button.tap_start" : "main_button.tap_talk",
      { label: buttonLabel },
    ),
    listening: t("main_button.listening"),
    speaking: t("main_button.speaking"),
    connecting: t("main_button.connecting"),
  };
  // thinking (in step with the circles and the processing sound) shows over
  // the listening text, between the visitor's question and the reply
  const currentStateText = clip
    ? clip.title
    : micPriming
      ? t("mic.priming")
      : micHelp && buttonMode === "disconnected"
        ? t(
            micHelp.problem === "blocked"
              ? "mic.blocked_state"
              : "mic.needed_state",
          )
        : sounds.thinking && buttonMode === "listening"
          ? t("main_button.thinking")
          : stateText[buttonMode];
  const showStateText =
    access?.category !== "unused" && access?.category !== "expired";

  return (
    <>
      {/* in flow at the start of <main>, so it sits right under the nav;
          above the full-screen circles layer (z-30) */}
      {showStateText && (
        <p className="relative z-40 w-full px-6 pt-2 text-center text-balance pointer-events-none font-bold">
          {currentStateText}
        </p>
      )}

      {shouldPlayGreeting && (
        <>
          {/* tap-anywhere fallback, never on top of the location modal: it
              used to swallow the first tap on "Allow" (MIT QA, Nov 2026) */}
          {!showLocationModal && !greetingStarted && (
            <GreetingButton onPress={startGreeting}></GreetingButton>
          )}
          <AudioPlayer
            ref={audioRef}
            src={greetingSrc}
            fallbackSrc={greetingFallbacks}
            onStart={() => {
              step("greeting started", { src: greetingSrc });
              setCircleMode("speaking");
            }}
            onEnded={() => handleGreetingEnded()}
            onFailed={(lastSrc) =>
              step("greeting failed", { last_src: lastSrc }, "warning")
            }
          />
        </>
      )}
      <div className="fixed w-dvw h-dvh top-0 left-0 pointer-events-none pt-14 z-30">
        {/* thinking (in step with the processing sound) shows over the
            listening state, between the visitor's question and the reply */}
        <Circles
          key="avatar-circle"
          mode={
            sounds.thinking && circleMode === "connected"
              ? "processing"
              : circleMode
          }
        ></Circles>
      </div>

      {error && (
        <div className="mt-3 mx-4">
          <EBMMessage key={error.id} variant="error" message={error.text} />
        </div>
      )}

      {micHelp && buttonMode === "disconnected" && (
        <MicHelp
          problem={micHelp.problem}
          browser={micHelp.browser}
          // with the place, so the other browser opens the same venue (it
          // doesn't share this browser's session cookie)
          link={`${window.location.origin}/preview${
            activePlace ? `?place=${encodeURIComponent(activePlace)}` : ""
          }`}
          onClose={() => setMicHelp(null)}
        />
      )}

      {clip && (
        <ClipPlayer
          title={clip.title}
          stopLabel={CLIP_LINES.stop[clip.language]}
          playLabel={CLIP_LINES.play[clip.language]}
          needsTap={clip.needsTap}
          onPlay={() => {
            // inside the tap: lets the context start
            unlockClipAudio();
            void playClipAudio("tap");
          }}
          audio={clipAudioRef.current}
          onStop={() => {
            step("clip stop pressed", { source: "clip_player" });
            endClip("stopped");
          }}
        />
      )}

      {!hasInternet && <OfflineDialog />}

      {/* Location Permission Modal */}
      {showLocationModal && (
        <LocationModal
          onAllow={requestLocationPermission}
          onClose={handleLocationModalClose}
        />
      )}

      {access?.category === "unused" && (
        <div className="bg-black rounded-t-2xl w-[240px] h-[200px] fixed bottom-0 left-1/2 -translate-x-1/2 text-white flex flex-col gap-1 items-center justify-center">
          <p className="font-bold pt-[132px]">Welcome</p>
          <p>
            {access.hours <= 24
              ? `${access.hours} ${access.hours === 1 ? "hour" : "hours"}`
              : `${Math.ceil(access.hours / 24)} ${Math.ceil(access.hours / 24) === 1 ? "day" : "days"}`}{" "}
            access
          </p>
        </div>
      )}

      {access?.category !== "expired" ? (
        <>
          <MainButton
            className="fixed left-1/2 -translate-x-1/2 bottom-[calc(4rem_+_env(safe-area-inset-bottom))] z-30"
            onPress={handleMainButtonPress}
            mode={buttonMode}
            userAccess={access?.category ?? "none"}
            expiration={access?.expiration ?? new Date().toISOString()}
            label={buttonLabel}
          ></MainButton>
        </>
      ) : (
        <>
          <PurchaseButton
            className="fixed left-1/2 -translate-x-1/2 bottom-[calc(4rem_+_env(safe-area-inset-bottom))] z-10"
            onClick={() => navigate("/purchase")}
            cta={
              <>
                <span className="font-bold text-lg block">
                  Enjoyed WonderWay?
                </span>
                <span>Unlock more time to continue exploring</span>
              </>
            }
          >
            <span className="font-bold">Unlock</span>
          </PurchaseButton>
          <span className="fixed left-1/2 -translate-x-1/2 bottom-[calc(0.5rem_+_env(safe-area-inset-bottom))] z-10 text-center text-sm">
            <span className="font-bold">$5</span> Day Pass{"  "}
            <br />
            <span className="font-bold">$15</span> Week Pass <br /> No
            subscription
          </span>
        </>
      )}
    </>
  );
};

/*
 * SDK 1.x keeps the session in a provider. It ends the session on unmount,
 * including one still connecting (0.6 left those running).
 */
const AppView: React.FC = () => (
  <ConversationProvider>
    <ParentComponent />
  </ConversationProvider>
);

export default AppView;
