// The votes: what a submission may contain, the draft kept while the person
// is still deciding, and the result the agent gets.

export const MAX_NOTE = 2000;

export class VoteError extends Error {
  name = "VoteError";
}

function cleanNote(note) {
  if (note === undefined || note === null) return null;
  if (typeof note !== "string") throw new VoteError("a note must be text");
  const s = note.replace(/\r\n?/g, "\n").trim();
  if (s.length > MAX_NOTE) throw new VoteError(`a note is over ${MAX_NOTE} characters`);
  return s || null;
}

/** { [id]: { vote, note } } and the overall answer, checked against the gallery. */
export function checkBallot(gallery, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new VoteError("not a ballot");
  const known = new Set(gallery.groups.flatMap((g) => g.items.map((i) => i.id)));
  const votes = new Map();
  if (!Array.isArray(body.votes ?? [])) throw new VoteError("votes must be a list");
  for (const v of body.votes ?? []) {
    if (!v || typeof v !== "object" || !known.has(v.id)) throw new VoteError("a vote for something that isn't in this gallery");
    if (votes.has(v.id)) throw new VoteError("two votes for the same item");
    if (v.vote !== "up" && v.vote !== "down" && v.vote !== null) throw new VoteError("a vote is up, down or null");
    votes.set(v.id, { vote: v.vote, note: cleanNote(v.note) });
  }
  let overall = null;
  if (body.overall !== undefined && body.overall !== null) {
    if (!gallery.question) throw new VoteError("this gallery has no overall question");
    const { answer = null, note } = body.overall;
    if (answer !== null && !gallery.question.options.includes(answer)) throw new VoteError("an answer this question doesn't have");
    overall = { answer, note: cleanNote(note) };
  }
  return { votes, overall };
}

/** The draft: in-progress votes, only for showing them again after a reload. */
export class Draft {
  #votes = new Map();
  #overall = null;
  #seen = new Map();

  /**
   * Merges a partial ballot. Each page load numbers its saves, so one that
   * arrives late (a flush while the page unloads) can't undo a newer one.
   */
  save({ votes, overall }, { page, seq }) {
    if (typeof page !== "string" || !/^[0-9a-z-]{1,64}$/i.test(page) || !Number.isSafeInteger(seq)) throw new VoteError("a save needs its page and number");
    const newer = (key) => {
      const k = JSON.stringify([page, key]);
      if ((this.#seen.get(k) ?? -1) >= seq) return false;
      this.#seen.set(k, seq);
      return true;
    };
    for (const [id, v] of votes) if (newer(["item", id])) this.#votes.set(id, v);
    if (overall && newer(["overall"])) this.#overall = overall;
  }

  get voted() {
    return [...this.#votes.values()].filter((v) => v.vote).length;
  }

  toJSON() {
    return { votes: [...this.#votes].map(([id, v]) => ({ id, ...v })), overall: this.#overall };
  }
}

/** What the agent gets: every item, voted on or not, in the gallery's order. */
export function result(gallery, { votes, overall }) {
  const list = gallery.groups.flatMap((g) =>
    g.items.map(({ id }) => ({ id, ...(g.id === null ? {} : { group: g.id }), vote: votes.get(id)?.vote ?? null, note: votes.get(id)?.note ?? null })),
  );
  const count = (vote) => list.filter((v) => v.vote === vote).length;
  return {
    votes: list,
    counts: { up: count("up"), down: count("down"), unvoted: count(null) },
    overall: gallery.question && { question: gallery.question.text, answer: overall?.answer ?? null, note: overall?.note ?? null },
  };
}

/** Whether anything at all was decided or written. */
export const isEmpty = ({ votes, overall }) => ![...votes.values()].some((v) => v.vote || v.note) && !overall?.answer && !overall?.note;
