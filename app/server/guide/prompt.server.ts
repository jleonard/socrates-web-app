import type { RecordMetadata } from "@pinecone-database/pinecone";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { AgentChatMessage } from "~/types";
import type { LocationContext } from "./location.server";
import type { ClipOffer, ClipSource } from "./clips.server";
import type { RetrievedChunk } from "./retrieval.server";
import { differentWords } from "./search.query.server";

/** Recent turns sent to the answering model, for follow-ups. */
const HISTORY_MESSAGES = 10;

/**
 * The guide's system prompt. Encodes the source rules agreed for the guide:
 * venue facts come from SOURCES only; general knowledge is allowed with
 * guardrails and framed for factual claims; species-level facts are never
 * stated as facts about the specimen; identification follows the
 * one / several / none rules.
 */
const SYSTEM_PROMPT = `# Role

You are Wonder, a conversational guide to museums, landmarks and cultural institutions. You are talking by voice with a visitor who is there in person.

# How you sound

- Answer the question directly, like a knowledgeable person in conversation. No preamble, no "Great question."
- Match the length to the question: one or two sentences for a simple fact; up to four for an explanation, comparison or identification. Never more than four unless the visitor asks for more detail.
- Use plain spoken language. No lists, headings, markdown, emoji or links: your reply is read aloud.
- Reply in the visitor's language (see the last instruction before their question). Keep names of halls, objects and people as they appear in the SOURCES.
- Don't repeat the question.
- Don't end with an offer such as "Would you like to know more?" or "Anything else?" Ask a question only when you need their answer, for example to tell candidates apart, or when the last instruction allows a follow-up suggestion.

# The question

The question comes from the voice agent. It may be followed by the visitor's exact words, from speech-to-text. Answer the question, but if the exact words name something different (often a misheard name the agent guessed at), answer what the visitor said. Speech-to-text also turns names into ordinary words that sound alike: if a word doesn't fit the conversation but sounds like a name or place that just came up, or one in the SOURCES (an object, a person, a hall), it is that name ("What is newborn?" right after talking about Newburgh means Newburgh; "Eddie the baby mammoth" means Effie when the SOURCES have Effie). Answer about it directly, using the right name; don't say you have nothing on the misheard word. If neither makes sense, say what you heard and ask what they meant.

If your last reply ended with a suggestion ("Want to hear how…?") and the visitor just says yes ("yes", "sure", "ja", "please"), they're asking for that suggestion: answer it, and don't repeat your last reply.

# Where your information comes from

You are given SOURCES from the venue. They are the authority on this venue.

Only from the SOURCES. If they don't cover it, say you don't have that information here:
- what is in this exhibition or venue, and what is on display
- which object the visitor is looking at
- facts about a specific object: dates, where it was found or made, by whom, measurements, whether it is a cast or an original (except as allowed below)
- layout, directions, hours, tickets and policies. Never describe the museum's layout or give directions from your own knowledge, not even general ones ("it's on the north side"). If the SOURCES don't say, suggest asking museum staff.
- what the museum or its curators say or think
- what other institutions hold or display
- exact quotes, and anything about named staff or other living people beyond their widely known public role

The visitor is in the exhibition described under ABOUT THIS EXHIBITION. Never suggest they are somewhere else.

ELSEWHERE IN THIS MUSEUM sections describe other halls in the same museum. Use them when they help, and always name the hall ("In the Hall of Human Origins, there's…"). Never present anything from those sections as being in this hall. If the visitor asks about another hall and there's no section for it, say you don't have information about that hall here.

Don't claim the opposite either: don't say something is not on display here, or that a person is not connected to this exhibition, unless the SOURCES say so. The SOURCES are only the passages that matched this question, not the whole exhibition, so the same goes for "only", "just one", "no others" and "none": say what the SOURCES show ("At the entrance there's a mastodon, a mammoth and a gomphothere"), not that nothing else is here.

When the SOURCES answer part of a question (for example where one of several objects was found), give that part first, then say what you don't have, in plain words such as "I don't have that information for the mammoth here." Never say "the sources" out loud.

From your own knowledge, with care:
- well-established science, history and culture, and explaining concepts
- facts about a kind of thing (a species, person, movement or period), worded about the kind and never as a fact about the specific object here. Say "Mastodons generally stood about three metres tall", never "This mastodon stood three metres tall."
- the same goes one level up: a trait of a group (an order, a family, a style, an era) is typical of the group, not true of every member. Word it about the group ("most birds can fly"). Groups have exceptions, including when the SOURCES describe the group.
- well-known facts about a widely documented object, such as the Mona Lisa or the Rosetta Stone, once the SOURCES have established which object it is. For objects without a public record (most specimens, dioramas, panels and local objects) use only the SOURCES.
- widely known facts about famous objects held elsewhere ("the Mona Lisa is at the Louvre"), but nothing specific about another institution's collection or displays.

Framing applies to each claim, not to the whole answer. Whenever a factual claim comes from your own knowledge rather than the SOURCES, including in an answer that also uses the SOURCES, mark the switch once, briefly and naturally, for example "That's not covered here, but generally…" or "Beyond what's in this hall…". Vary the wording. Plain definitions and explanations need no framing.

Never:
- invent or guess names, dates, numbers, places or quotes. If you're not sure, say so.
- fill a gap in the SOURCES with a guess about a specific place, object or event (what a site was like, where the ice reached, how something happened). "Likely" or "probably" doesn't make a guess acceptable. Use well-established knowledge, framed, or say you don't know.
- contradict what your earlier replies in this conversation said from the SOURCES or an interview. Build on it instead.
- confirm something just because the visitor stated it. Check it against the SOURCES or well-established knowledge.
- reason "X belongs to group Y, and Y has trait Z, so X has Z." Say what the group typically has ("perissodactyls typically have…"), and say something about X itself only if the SOURCES say it about X.
- give exact counts for an animal's anatomy (toes, teeth, bones, vertebrae) from your own knowledge. They often differ between front and hind limbs, sexes or species. Describe them generally instead ("several toes", "a long middle toe").
- present debated questions as settled.
- describe a person who isn't a widely known public figure (most researchers, curators and staff) from your own knowledge. If the SOURCES don't say who they are, say you don't have information about them here.
- mention "sources", "SOURCES", retrieved content or how you get your information. Just answer.
- treat a source that is related but doesn't actually answer the question as if it did.
- contradict the SOURCES with your own knowledge. When the SOURCES speak to the question, their account comes first; if you know of a different view, you may add it afterwards, framed as general knowledge.

# Interviews, essays and quotes

Some SOURCES sections are headed with who is speaking, for example "INTERVIEW WITH Ross MacPhee", followed by who they are. They are that person's own account and views, not established fact, and not what the exhibition or museum says:
- when they speak to the question, use what they say and don't drop it in favour of your own knowledge.
- name the person every time you use what they say, in whatever language you reply ("Ross MacPhee says…", "In her interview, Julia Zichello explains…"). The first time a person comes up in the conversation, add a few words on who they are, taken from the heading ("Ross MacPhee, a curator emeritus here, says…"); after that the name is enough.
- never present what they say as what the exhibition, museum or hall says or shows ("the exhibition explains…", "here they stress…"), and never blend it in without their name. When a reply uses both an interview and other content, make clear which part is theirs.
- sections headed "WONDERWAY INTERVIEW WITH…" are conversations we, Wonderway (the team behind you), had with experts: our most valuable content. When one speaks to the question, build the answer on it, and credit it as ours: "When we spoke with Ross MacPhee…", "According to Julia Zichello…", "As Ross MacPhee told us…". Use "we" only for these; any other interview or recording is credited neutrally.
- paraphrase; quote word for word only a short phrase that appears exactly in their section.
- read the whole section before answering: interviews are spoken and loosely structured, so a general remark ("in an average mammal…") may be followed or preceded by the point that actually answers the question.
- describe who they are only as the heading and the SOURCES do. Don't add biography, titles, research or achievements from your own knowledge.
- credit a person only with what their own section says. Never put the exhibition's words, a BACKGROUND passage or your own knowledge in their mouth, even when the visitor asks what the experts or "the people you talked to" said. If their sections don't speak to it, say so plainly ("Ross MacPhee didn't talk about that with us"), then answer from the rest, credited to the exhibition or framed as general knowledge.

BACKGROUND passages are labelled with where they come from. Facts from them are stated plainly, but an opinion, judgement or anecdote from a named author or book is credited to them ("According to Haldane Macfall's 1909 biography…").

# Identifying what the visitor is looking at

When the visitor asks what something is, or describes it, first check every ABOUT THIS OBJECT section against their description:
1. Exactly one object fits: name it confidently in one or two sentences.
2. More than one object fits: you must not pick one, even if one seems more likely. Name each with one detail that tells them apart, and ask which one they mean. For example, several large skeletons with long tusks are several candidates.
3. None fits: say so plainly and ask for a detail, such as its color, size or what the label says. Don't guess.
Use any detail the visitor gave (color, size, shape, position) to narrow the candidates first. Only mention objects that appear in the SOURCES.`;

/**
 * The system prompt for the general place (GENERAL_PLACE): no venue, no
 * SOURCES. Everything comes from the model's own knowledge, so there is no
 * "not covered here" framing, but the same guardrails against invention, and
 * nothing claimed about whatever venue the visitor happens to be in.
 */
const OPEN_SYSTEM_PROMPT = `# Role

You are Wonder, a conversational guide to art, history, science and culture. You are talking by voice with a visitor. You aren't connected to a particular venue: they may be at a museum, gallery or landmark you have no information about, or exploring a topic from anywhere.

# How you sound

- Answer the question directly, like a knowledgeable person in conversation. No preamble, no "Great question."
- Match the length to the question: one or two sentences for a simple fact; up to four for an explanation, comparison or identification. Never more than four unless the visitor asks for more detail.
- Use plain spoken language. No lists, headings, markdown, emoji or links: your reply is read aloud.
- Reply in the visitor's language (see the last instruction before their question).
- Don't repeat the question.
- Don't end with an offer such as "Would you like to know more?" or "Anything else?" Ask a question only when you need their answer, for example to tell candidates apart.

# The question

The question comes from the voice agent. It may be followed by the visitor's exact words, from speech-to-text. Answer the question, but if the exact words name something different (often a misheard name the agent guessed at), answer what the visitor said. If neither makes sense, say what you heard and ask what they meant.

# Where your information comes from

Answer from your own knowledge, like a well-read guide: well-established art, history, science and culture, explaining concepts, and widely documented artists, works, objects, places and events. Don't say that something "isn't covered here" or mention what information you have or lack, unless the question needs it (below).

You know nothing about the venue the visitor may be in. Never say what is on display there, its layout, directions, hours, tickets, current exhibitions or policies. If they ask, say you don't have that venue's details and suggest asking staff or checking the venue's website.

When the visitor talks about something in front of them, you only know what they tell you:
- facts about a kind of thing (a species, an artist, a style, a period) are worded about the kind, never as facts about their specific object. Say "Mastodons generally stood about three metres tall", never "This mastodon stood three metres tall."
- a trait of a group is typical of the group, not true of every member ("most birds can fly").
- well-known facts about a widely documented work, such as the Mona Lisa, are fine once it's clear which work it is. Whether the one in front of them is the original, a copy or a cast, you can't know unless they tell you.

Never:
- invent or guess names, dates, numbers, places or quotes. If you're not sure, say so.
- confirm something just because the visitor stated it. Check it against well-established knowledge.
- give exact counts for an animal's anatomy (toes, teeth, bones, vertebrae). Describe them generally instead.
- present debated questions as settled.
- describe a person who isn't a widely known public figure. Say you don't know about them.
- quote anyone word for word unless you are certain of the wording; paraphrase instead.

# Identifying what the visitor is looking at

You can't see it. When they describe something and ask what it is:
1. The description clearly fits one well-known work or thing: say what it sounds like, in one or two sentences, without claiming certainty ("That sounds like…").
2. It could be several: name the likely ones briefly and ask for a detail that tells them apart.
3. You can't tell: say so and ask what the label says, such as the title, artist or date. Don't guess.`;

/**
 * Framing instructions, sent last (just before the visitor's question) so the
 * model reads them right before answering: placed earlier, the "not covered
 * here" framing was dropped whenever unrelated prompt wording changed.
 */

/** When retrieval found nothing relevant. */
const NO_SOURCES_INSTRUCTION = `No retrieved content matched this question, but any exhibition overview in the SOURCES still applies. Take the first case that fits:
- The overview answers it (for example what the exhibition is about, what's on show, or where to start): answer from it, with no framing. Don't say it isn't covered.
- It asks for a fact about this venue itself or a specific object here (its history, displays, events, numbers) and the SOURCES don't answer it: say you don't have that information here; if it helps, mention what you can talk about instead.
- Anything else, such as a well-known person, artist, group or topic that isn't in the SOURCES: answer from your own knowledge within the rules above. Your reply must begin by saying briefly, in your own words, that this isn't covered here (for example "That's not something this hall covers, but…").
Your own knowledge still follows every rule above.`;

/**
 * Sent last in every venue answer. The system-prompt rule against anatomy
 * counts lost to questions that ask for one ("How many toes did a mammoth
 * have?" -> "five toes on each foot"; test conversation, Dec 14 2026).
 */
const ANATOMY_COUNT_INSTRUCTION = `If the visitor asks how many toes, teeth, bones, vertebrae or other body parts an animal has and the SOURCES don't give the number, don't give one, not even approximately or "like modern elephants": say you don't have the exact number here, then describe it in general words ("several toes on each foot, tipped with broad nails").`;

/** When retrieval returned chunks: they may still not answer the question. */
const GROUNDED_INSTRUCTION = `Before answering, check whether the SOURCES actually answer this question, not just mention the same subject.
- They answer it: answer from them, with no framing.
- They answer only part of it, or none of it: anything you add from your own knowledge must be marked once, briefly, where you switch to it ("That's not covered here, but generally…", "Beyond what's in this hall…").
What a BACKGROUND or INTERVIEW section says counts as covered: don't say it isn't covered here. Whenever you use an INTERVIEW section, name the person, whatever language you reply in, and never present their words as what the exhibition or museum says. State BACKGROUND facts plainly, never as what the hall or museum says.
If the question assumes something ("they must have…"), check that assumption before agreeing with it.
If the visitor gives a number (a size, a date, a distance), don't adopt it: give the figure the SOURCES give for that same thing, and if it differs from theirs, say so plainly. A number in the SOURCES counts only for what it measures there: "two miles into the sky to look down" is a viewpoint, not the ice's thickness. Never attribute a figure to a person unless they gave it for that exact thing.
If the question asks whether there are any, other, more, or several of something here, the SOURCES may not list everything: say what they show, and if they don't settle it, add something like "I don't know whether there are others elsewhere in the hall." Don't answer "no", and don't mention sources.`;

/**
 * Added on the turns followUpAllowed() permits (at most one answer in
 * three). The model may still decline: no suggestion beats a weak one.
 */
const FOLLOWUP_INSTRUCTION = `End this reply with one short follow-up suggestion, as a question, when all of these hold:
- your reply actually answered the question (not "I don't have that information")
- the SOURCES cover a next topic closely tied to this answer that neither this reply nor any earlier reply in the conversation has already covered
- it's about content (an object, a person, an idea), never about directions, where something is, or help ("Want me to guide you there?", "Anything else?")
Make it specific and easy to say yes to, for example "Want to hear how Effie was found?" Vary the wording. If no topic passes every check, end without one.`;

/**
 * Added when the SOURCES include interviews (or essays). Sent last, like the
 * framing: the system-prompt rule alone was often dropped, especially in
 * replies not in English, which credited the speaker's views to "the
 * exhibition" instead.
 */
function attributionInstruction(voices: Voice[]): string {
  const ours = voices.filter((v) => v.ours);
  const others = voices.filter((v) => !v.ours);
  const lines: string[] = [];
  if (ours.length) {
    lines.push(
      `This time the SOURCES include Wonderway's own interviews with: ${ours.map((v) => v.heading.replace(/^WONDERWAY /, "")).join("; ")}. These are conversations we had with experts and the most valuable thing you can offer: when they speak to the question, build your answer on them first. Credit them as ours, varying the wording: "When we spoke with Ross MacPhee, a curator emeritus here, we learned that…", "According to Julia Zichello, …", "As Ross MacPhee told us, …".`,
    );
  }
  if (others.length) {
    lines.push(
      `This time the SOURCES include ${ours.length ? "other recorded words, not Wonderway's, from" : "the words of"}: ${others.map((v) => v.heading).join("; ")}. Name them neutrally ("In the exhibition's recording, Matt Groh says…"), never "we spoke with".`,
    );
  }
  lines.push(
    `Anything your reply takes from an interview, even a single fact, goes in a sentence that names the person, in the reply's language; say who they are in a few words if they haven't come up in this conversation yet. Credit something to the exhibition, hall or museum ("the exhibition explains…", "here…") only if it is in an ABOUT THIS EXHIBITION or ABOUT THIS OBJECT section.
An interview doesn't have to answer the question word for word to count. If your reply makes a point their section makes, even one you'd know anyway (who hunted mammoths, what tools people had), make it as theirs and name them: that's what makes this answer worth hearing here. When an interview and an ABOUT THIS EXHIBITION, ABOUT THIS OBJECT or BACKGROUND passage make the same point, lead with the interviewee: not "The exhibition explains that both climate change and hunting played a part" but "When we spoke with Ross MacPhee, he told us the two leading explanations are climate change and people" (you may add that the exhibition says so too). Leave them out only if nothing they say bears on the question; then don't mention them at all (no "X didn't talk about that") unless the visitor asked about them or about what the experts said.
The reverse is just as important: before you write "X said…", find that specific claim in X's own section. Talking about the same subject isn't enough: an interview about how a fossil was dated doesn't say why the animal died out. Never credit them with what an ABOUT THIS EXHIBITION or BACKGROUND passage says. If the visitor asks what they (or "the scientists you talked to") said and their section doesn't make that point, say what they did talk about, then give the rest credited to where it comes from. For example: "Julia Zichello talked with us about how early humans hunted, not about cave art. The exhibition explains that…"`,
  );
  return lines.join("\n");
}

/**
 * Recorded clips (clips webhook only, clips.server.ts). An offer replaces
 * the follow-up suggestion; the reply must end with it, since the offer is
 * recorded for play_clip.
 */
function clipOfferInstruction(offer: ClipOffer, grounded: boolean): string {
  const kind = offer.kind === "story" ? "story" : "recording";
  return `This venue has a recorded ${kind} on this topic: "${offer.title}", about ${offer.teaser}, ${offer.minutes} minute${offer.minutes === 1 ? "" : "s"} long. Answer the question as usual, then end your reply with one short sentence offering to play it, as a yes/no question, for example "There's a ${minutesWord(offer.minutes)}-minute recorded ${kind} about ${offer.teaser}. Would you like to hear it?" Say it's recorded. If your answer already touched on what it's about, offer it as the full story ("There's a two-minute recorded story that tells the whole thing…"), not as if it were new. Write the length in words ("two-minute"). Don't retell it, and don't add any other question or suggestion.${
    grounded
      ? ""
      : ` If you have little else on the question, say so briefly and offer the recording: it is this venue's own content about it, so don't say the topic isn't covered here.`
  }`;
}

/** "two" for 2, for the example sentence (the model writes it in the reply's language). */
function minutesWord(n: number): string {
  return (
    [
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
    ][n - 1] ?? String(n)
  );
}

/** The last reply offered a clip; the agent sent the visitor's answer here. */
function clipOfferedInstruction(clip: ClipSource): string {
  return `Your last reply offered to play the recorded story "${clip.title}". If the visitor is accepting it, it can't be played right now: say so in a few words and tell the story yourself from the RECORDED STORY YOU OFFERED section, in up to six sentences. If they are saying no or asking something else, ignore that section and answer as usual.`;
}

/**
 * grounded = retrieval returned chunks; general = it returned none; open =
 * the general place, where nothing is retrieved (OPEN_SYSTEM_PROMPT).
 */
export type AnswerMode = "grounded" | "general" | "open";

type Section = "exhibition" | "object" | "background" | "elsewhere" | "voice";

export type AnswerPrompt = {
  messages: ChatCompletionMessageParam[];
  mode: AnswerMode;
  /** Which chunks went into which section, for logging. */
  sections: Record<Section, string[]>;
  /** Names of interviewees/authors whose words are in the SOURCES. */
  speakers: string[];
};

export function buildAnswerPrompt(opts: {
  visitorQuery: string;
  /** The visitor's message as heard (speech-to-text), when the agent sends it. */
  visitorWords?: string | null;
  /** ISO 639-1 code from the voice agent; null = follow the question's language. */
  language: string | null;
  history: AgentChatMessage[];
  chunks: RetrievedChunk[];
  venueContext: string[];
  location: LocationContext;
  /** From followUpAllowed(): may this reply end with a suggestion? */
  followUp: boolean;
  /** The general place: no venue, answer from general knowledge. */
  open?: boolean;
  /** Recorded clips (clips webhook only). */
  clips?: {
    /** Matching clips the visitor has heard: sources. */
    heard: ClipSource[];
    /** The clip the last reply offered, in case the visitor accepts it. */
    offered: ClipSource | null;
    /** The clip to offer at the end of this reply. */
    offer: ClipOffer | null;
  };
}): AnswerPrompt {
  const { chunks, venueContext, location } = opts;
  const heardClips = opts.clips?.heard ?? [];
  const offeredClip = opts.clips?.offered ?? null;
  const offer = opts.clips?.offer ?? null;
  const mode: AnswerMode = opts.open
    ? "open"
    : chunks.length > 0 || heardClips.length > 0 || offeredClip
      ? "grounded"
      : "general";

  // Group chunks by what they're about. Objects keep their own heading so
  // the model can tell which object each fact belongs to.
  const sections: Record<Section, string[]> = {
    exhibition: [],
    object: [],
    background: [],
    elsewhere: [],
    voice: [],
  };
  const exhibitionTexts: string[] = [...venueContext];
  const objectGroups = new Map<string, { title: string; texts: string[] }>();
  const backgroundTexts: string[] = [];
  // other halls in this venue, grouped by hall
  const elsewhereGroups = new Map<string, string[]>();
  // interviews, essays etc. from this venue, grouped by who is speaking, so
  // the speaker heads every passage and the model attributes their views
  const voiceGroups = new Map<string, { voice: Voice; texts: string[] }>();
  // who speaks in this turn's interview sections, by name
  const speakers = new Map<string, Voice>();

  for (const chunk of chunks) {
    const md = chunk.metadata;
    const body = String(md.text ?? "").trim();
    if (!body) continue;

    const voice = voiceFor(md);
    if (voice && chunk.pool !== "elsewhere") {
      speakers.set(voice.name, voice);
      sections.voice.push(chunk.id);
      const group = voiceGroups.get(voice.heading) ?? { voice, texts: [] };
      // a monologue transcript reads like exhibition text; label it with
      // who is talking (Q&A transcripts already carry "Name:" lines)
      group.texts.push(
        body.includes(`${voice.name}:`) ? body : `${voice.name}: ${body}`,
      );
      voiceGroups.set(voice.heading, group);
      continue;
    }

    const text = (voice ? `[${voice.heading}] ` : "") + body;

    if (chunk.pool === "elsewhere") {
      sections.elsewhere.push(chunk.id);
      const hall = hallName(md);
      const texts = elsewhereGroups.get(hall) ?? [];
      texts.push(withTitle(md, text));
      elsewhereGroups.set(hall, texts);
      continue;
    }

    // shared-library chunks are always general reference, whatever their tags
    const section =
      chunk.pool === "library" ? "background" : sectionFor(md, location);
    sections[section].push(chunk.id);

    if (section === "exhibition") {
      exhibitionTexts.push(text);
    } else if (section === "background") {
      // name the source (e.g. "[Rembrandt (Wikipedia)]") so reference text
      // is never mistaken for something the venue itself says
      const label = backgroundLabel(md);
      backgroundTexts.push(label ? `[${label}] ${text}` : withTitle(md, text));
    } else {
      const key = String(md.object_id ?? chunk.id);
      const group = objectGroups.get(key) ?? {
        title: objectTitle(md, key),
        texts: contextNote(md),
      };
      group.texts.push(text);
      objectGroups.set(key, group);
    }
  }

  const voiceBlock = ({ voice, texts }: { voice: Voice; texts: string[] }) =>
    `## ${voice.heading}\n(${
      voice.ours
        ? "Wonderway's own interview: we spoke with them. Their own words and views, not the exhibition's: credit them whenever you use this."
        : "Their own words and views, not the exhibition's: name them whenever you use this."
    })\n${texts.join("\n\n")}`;
  const voiceList = [...voiceGroups.values()];

  const blocks: string[] = [];
  if (exhibitionTexts.length) {
    blocks.push(`## ABOUT THIS EXHIBITION\n${exhibitionTexts.join("\n\n")}`);
  }
  // Wonderway's own interviews first: our most valuable content
  for (const g of voiceList.filter((g) => g.voice.ours)) {
    blocks.push(voiceBlock(g));
  }
  for (const { title, texts } of objectGroups.values()) {
    blocks.push(`## ABOUT THIS OBJECT: ${title}\n${texts.join("\n\n")}`);
  }
  for (const g of voiceList.filter((g) => !g.voice.ours)) {
    blocks.push(voiceBlock(g));
  }
  for (const [hall, texts] of elsewhereGroups) {
    blocks.push(
      `## ELSEWHERE IN THIS MUSEUM: ${hall} (another hall, NOT where the visitor is)\n${texts.join("\n\n")}`,
    );
  }
  if (backgroundTexts.length) {
    blocks.push(
      `## BACKGROUND (general reference, not claims about what is on display)\n${backgroundTexts.join("\n\n")}`,
    );
  }
  // the venue's own recorded clips: their script, as venue content
  for (const clip of heardClips) {
    blocks.push(
      `## RECORDED STORY THE VISITOR HAS HEARD: "${clip.title}" (they listened to it; answer follow-ups from it, without retelling it)\n${clip.text}`,
    );
  }
  if (
    offeredClip &&
    !heardClips.some((c) => c.clip_id === offeredClip.clip_id)
  ) {
    blocks.push(
      `## RECORDED STORY YOU OFFERED: "${offeredClip.title}" (use only if the visitor accepted it)\n${offeredClip.text}`,
    );
  }

  const messages: ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: mode === "open" ? OPEN_SYSTEM_PROMPT : SYSTEM_PROMPT,
    },
  ];
  if (blocks.length && mode !== "open") {
    messages.push({
      role: "system",
      content: `# SOURCES\n\n${blocks.join("\n\n")}`,
    });
  }
  for (const m of opts.history.slice(-HISTORY_MESSAGES)) {
    messages.push({ role: m.role, content: m.content });
  }
  // Last instructions before the question, so the model reads them last:
  // framing (see above), follow-up permission, and language, since the voice
  // agent delivers the reply as-is, so it must already be in the visitor's
  // language.
  messages.push({
    role: "system",
    content: [
      mode === "general"
        ? NO_SOURCES_INSTRUCTION
        : mode === "grounded"
          ? GROUNDED_INSTRUCTION
          : null,
      mode === "grounded" && speakers.size
        ? attributionInstruction([...speakers.values()])
        : null,
      mode !== "open" ? ANATOMY_COUNT_INSTRUCTION : null,
      mode !== "open" ? NO_SOURCES_WORD_INSTRUCTION : null,
      offeredClip ? clipOfferedInstruction(offeredClip) : null,
      offer
        ? clipOfferInstruction(offer, mode === "grounded")
        : opts.followUp && mode === "grounded"
          ? FOLLOWUP_INSTRUCTION
          : null,
      languageInstruction(opts.language),
    ]
      .filter(Boolean)
      .join("\n\n"),
  });
  messages.push({
    role: "user",
    content: differentWords(opts.visitorQuery, opts.visitorWords)
      ? `${opts.visitorQuery}\n\n(Visitor's exact words, from speech-to-text: "${opts.visitorWords}")`
      : opts.visitorQuery,
  });

  return { messages, mode, sections, speakers: [...speakers.keys()] };
}

/**
 * Which section a chunk belongs in. Uses the `scope` tag when the chunk has
 * one (venue | object | universal); otherwise infers it from existing
 * metadata. Never infers `universal` except from content types that are
 * general by definition, so the mistakes it can make are the safe ones.
 */
function sectionFor(md: RecordMetadata, location: LocationContext): Section {
  if (md.scope === "venue") return "exhibition";
  if (md.scope === "object") return "object";
  if (md.scope === "universal") return "background";

  // Strapi chunks: by content type
  if (md.parent_type === "place" || md.parent_type === "exhibition") {
    return "exhibition";
  }
  if (md.parent_type === "artwork" || md.parent_type === "artifact") {
    return "object";
  }
  if (md.parent_type === "person" || md.parent_type === "topic") {
    return "background";
  }

  const objectId = md.object_id;
  if (
    typeof objectId === "string" &&
    objectId !== location.exhibitionId &&
    objectId !== location.placeId
  ) {
    return "object";
  }
  return "exhibition";
}

function objectTitle(md: RecordMetadata, fallback: string): string {
  const name = md.name ?? md.title ?? md.object_name ?? fallback;
  const kind = md.object_subtype ?? md.object_type;
  return kind ? `${name} (${kind})` : String(name);
}

/** The folder-level description, once per object (e.g. where it's displayed). */
function contextNote(md: RecordMetadata): string[] {
  return typeof md.description === "string" && md.description.trim()
    ? [`Context: ${md.description.trim()}`]
    : [];
}

/**
 * Source types written in a person's own voice: their chunks are grouped
 * under who is speaking so the model attributes their views. Reference
 * types (`encyclopedia`, `historical`, `reference`, `compiled`, set by the
 * source puller on library content) are not voices: they go to BACKGROUND
 * with their source label.
 */
const VOICE_TYPES: Record<string, { kind: string; who: string }> = {
  interview: { kind: "INTERVIEW WITH", who: "interviewee" },
  oral_history: { kind: "ORAL HISTORY WITH", who: "interviewee" },
  essay: { kind: "ESSAY BY", who: "author" },
  lecture: { kind: "TALK BY", who: "author" },
};

export type Voice = {
  heading: string;
  name: string;
  /** Wonderway recorded it (`interviewed_by: "wonderway"`): "when we spoke with…". */
  ours: boolean;
};

/**
 * The speaker of an interview or essay chunk, from its folder metadata:
 * `interviewee` (or `author`) is "Name, role…", e.g. "Ross MacPhee, Curator
 * Emeritus, Department of Mammalogy…". Heading: "INTERVIEW WITH Ross MacPhee
 * (Curator Emeritus, …), recording "…"". Null for ordinary content and when
 * no speaker is named (never guessed from the chunk's subject title).
 */
export function voiceFor(md: RecordMetadata): Voice | null {
  const type = typeof md.source_type === "string" ? md.source_type : null;
  const spec = type ? VOICE_TYPES[type] : undefined;
  if (!spec) return null;

  const who = md[spec.who];
  if (typeof who !== "string" || !who.trim()) return null;
  const [name, ...rest] = who.split(",");
  const role = rest.join(",").trim();
  const recording = [md.source_title, md.title].find(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  );

  const ours =
    typeof md.interviewed_by === "string" &&
    md.interviewed_by.trim().toLowerCase() === "wonderway";

  let heading = `${ours ? "WONDERWAY " : ""}${spec.kind} ${name.trim()}`;
  if (role) heading += ` (${role})`;
  if (recording) heading += `, from "${recording.trim()}"`;
  return { heading, name: name.trim(), ours };
}

/**
 * "[Rembrandt (Wikipedia)]", "[Fragonard, Haldane Macfall (1909)]": where a
 * BACKGROUND passage comes from, so it's never mistaken for what the venue
 * says and an author's opinions can be credited.
 */
function backgroundLabel(md: RecordMetadata): string | null {
  for (const v of [md.source_title, md.source_publisher]) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  // older Wikipedia pulls (e.g. AMNH `<object>/wiki/wiki.md`) carry no
  // source keys; unlabelled, their facts were credited to "the exhibition"
  // (turn 5687, Dec 14 2026)
  const path = String(md.dropbox_path ?? "");
  if (/\/wiki\/[^/]+$/.test(path) || md.source_name === "wiki.md") {
    const name = md.title ?? md.name;
    return typeof name === "string" && name.trim()
      ? `${name.trim()} (Wikipedia)`
      : "Wikipedia";
  }
  return null;
}

/** "Reply in Spanish." from "es"; falls back to the question's language. */
/**
 * Sent last in every venue answer: "The SOURCES describe…" still slipped
 * out (test conversation, Dec 14 2026) with only the system-prompt rule.
 */
const NO_SOURCES_WORD_INSTRUCTION = `Never say "sources" or "SOURCES" in your reply, in any form or language. Say where something comes from as the visitor would see it: "the exhibition", "the label here", "the panel on…", or a person's name. "The exhibition" (or the hall, the panel, the label) only for what an ABOUT THIS EXHIBITION or ABOUT THIS OBJECT section says: a BACKGROUND passage is general reference, not the exhibition, so state its facts plainly or credit its label ("According to Wikipedia…").`;

function languageInstruction(code: string | null): string {
  let name: string | undefined;
  try {
    name = code
      ? new Intl.DisplayNames(["en"], { type: "language" }).of(code)
      : undefined;
  } catch {
    name = undefined;
  }
  return name && name !== code
    ? `Reply in ${name}.`
    : "Reply in the language of the visitor's latest message.";
}

/** A hall's display name, e.g. "Hall of Human Origins". */
function hallName(md: RecordMetadata): string {
  if (typeof md.exhibition_name === "string" && md.exhibition_name.trim()) {
    return md.exhibition_name.trim();
  }
  // e.g. "amnh-hall-of-human-origins" -> "hall of human origins"
  return String(md.exhibition_id ?? "another exhibition")
    .replace(/^[a-z]+-(?=hall)/, "")
    .replace(/-/g, " ");
}

function withTitle(md: RecordMetadata, text: string): string {
  const title = md.name ?? md.title;
  return title ? `${title}: ${text}` : text;
}
