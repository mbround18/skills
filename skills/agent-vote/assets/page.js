// The gallery in the browser. Everything the agent wrote arrives as JSON and
// goes into the page as text nodes, never as HTML. There's no message
// listener: a framed mockup has nothing here to talk to.
(() => {
  "use strict";
  const data = JSON.parse(document.getElementById("data").textContent);
  const app = document.getElementById("app");
  const SVG = "http://www.w3.org/2000/svg";
  const DEVICES = { desktop: { w: 1280, h: 800, name: "Desktop" }, phone: { w: 390, h: 844, name: "Phone" } };
  const narrow = matchMedia("(max-width: 760px)");

  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "class") el.className = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return el;
  }
  const PATHS = {
    thumb: ["M7 10.5V21H3.5V10.5Z", "M7 10.5 11 3c1.6 0 2.8 1.2 2.8 2.8V9.5h5.1c1.3 0 2.2 1.1 2 2.4l-1.2 7.2c-.2 1.1-1.1 1.9-2.2 1.9H7"],
    undo: ["M8.5 5 4 9.5 8.5 14", "M4 9.5h10a5.5 5.5 0 0 1 0 11h-4"],
    left: ["M14.5 5 7.5 12l7 7"],
    right: ["M9.5 5l7 7-7 7"],
    close: ["M6 6l12 12", "M18 6 6 18"],
    expand: ["M14 4h6v6", "M20 4l-7 7", "M10 20H4v-6", "M4 20l7-7"],
  };
  function icon(name, cls = "") {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", `icon ${cls}`);
    for (const d of PATHS[name]) {
      const p = document.createElementNS(SVG, "path");
      p.setAttribute("d", d);
      svg.append(p);
    }
    return svg;
  }

  // ---- State -------------------------------------------------------------

  const items = data.groups.flatMap((g, gi) => g.items.map((item) => ({ ...item, group: g, gi, vote: null, note: "", views: [] })));
  const overall = { answer: null, note: "" };
  for (const v of data.draft.votes) {
    const item = items.find((i) => i.id === v.id);
    if (item) Object.assign(item, { vote: v.vote, note: v.note ?? "" });
  }
  if (data.draft.overall) Object.assign(overall, { answer: data.draft.overall.answer, note: data.draft.overall.note ?? "" });

  const history = [];
  let closed = false;
  let sending = false;

  // ---- Saving the draft --------------------------------------------------

  const pageId = crypto.randomUUID();
  let seq = 0;
  let saving = false;
  let unsaved = false;
  const dirty = new Set();

  const ballotOf = (list, withOverall) => ({
    csrf: data.csrf,
    votes: list.map(({ id, vote, note }) => ({ id, vote, note })),
    ...(withOverall && data.question ? { overall: { ...overall } } : {}),
  });
  const post = (what, ballot) => {
    const body = JSON.stringify(ballot);
    // keepalive outlives a reload, but browsers cap it at 64 KiB.
    return fetch(`${data.base}/${what}`, { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: body.length < 20_000 });
  };

  async function save(leaving = false) {
    if (closed || !dirty.size || (saving && !leaving)) return;
    const batch = [...dirty];
    if (!leaving) dirty.clear();
    saving = true;
    const body = { ...ballotOf(batch.filter((x) => x !== overall), batch.includes(overall)), page: pageId, seq: ++seq };
    try {
      const res = await post("draft", body);
      if (res.status === 410) return shut();
      if (!res.ok) throw new Error(String(res.status));
      if (unsaved) {
        unsaved = false;
        refresh();
      }
    } catch {
      for (const x of batch) dirty.add(x);
      unsaved = true;
      refresh();
      if (!leaving) setTimeout(save, 3000);
      return;
    } finally {
      saving = false;
    }
    if (dirty.size && !leaving) save();
  }
  let typing;
  function changed(x, soon = true) {
    dirty.add(x);
    clearTimeout(typing);
    if (soon) save();
    else typing = setTimeout(save, 400);
  }
  addEventListener("pagehide", () => save(true));

  // ---- Voting ------------------------------------------------------------

  const WORDS = { up: "thumbs up", down: "thumbs down", null: "not voted" };
  function castVote(item, vote) {
    if (closed) return;
    const next = item.vote === vote ? null : vote;
    history.push({ item, vote: item.vote });
    item.vote = next;
    announce(`${item.title}: ${WORDS[next]}`);
    changed(item);
    refresh();
  }
  function answer(option) {
    if (closed) return;
    history.push({ item: null, answer: overall.answer });
    overall.answer = overall.answer === option ? null : option;
    changed(overall);
    refresh();
  }
  function undo() {
    const last = history.pop();
    if (!last || closed) return;
    if (last.item) {
      last.item.vote = last.vote;
      changed(last.item);
      announce(`Undone. ${last.item.title}: ${WORDS[last.vote]}`);
      if (large.open) show(last.item);
      else last.item.card.scrollIntoView({ block: "nearest" });
    } else {
      overall.answer = last.answer;
      changed(overall);
      announce(`Undone. ${data.question.text}: ${last.answer ?? "not answered"}`);
    }
    refresh();
  }
  function setNote(item, value, from) {
    item.note = value;
    for (const v of item.views) if (v !== from) v.sync();
    changed(item, false);
  }

  // ---- Media -------------------------------------------------------------

  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const problem = (words, link) =>
    h("div", { class: "problem" }, h("p", {}, words), link && h("a", { href: link, target: "_blank", rel: "noopener noreferrer" }, "Open in a new tab"));

  function picture(src, alt, attrs = {}) {
    const img = h("img", { src, alt, decoding: "async", ...attrs });
    img.addEventListener("error", () => img.replaceWith(problem("This picture can't be shown. The file may be damaged or gone.")));
    return img;
  }
  function player(m, name) {
    const video = h("video", { src: m.src, controls: true, playsinline: true, preload: "metadata", "aria-label": name });
    video.addEventListener("error", () => video.replaceWith(problem("Your browser can't play this video. Ask your agent for an MP4 (H.264) or WebM version.")));
    return video;
  }

  /** A site at its own width, scaled down to the room it gets. */
  function device(m, size, name, { live, room }) {
    const d = DEVICES[size];
    const shot = m.shots[size];
    const box = h("div", { class: `device ${size}` });
    if (m.frame) {
      const frame = h("iframe", {
        src: m.frame,
        title: `${name}, ${d.name.toLowerCase()} width`,
        sandbox: data.sandbox,
        referrerpolicy: "no-referrer",
        loading: "lazy",
        ...(live ? {} : { tabindex: "-1", inert: true }),
      });
      box.append(frame);
      const fit = () => {
        const { w, h: tall } = room ? room() : { w: box.clientWidth, h: null };
        if (!w) return;
        const scale = Math.min(1, w / d.w);
        if (room) {
          box.style.width = `${d.w * scale}px`;
          box.style.height = `${tall}px`;
        }
        frame.style.width = `${d.w}px`;
        frame.style.height = `${room ? tall / scale : d.h}px`;
        frame.style.transform = `scale(${scale})`;
      };
      if (!room) new ResizeObserver(fit).observe(box);
      box.fit = fit;
    } else if (shot) box.append(picture(shot, `${name}, ${d.name.toLowerCase()} width`));
    return box;
  }
  const sizesOf = (m) => (m.frame ? ["desktop", "phone"] : ["desktop", "phone"].filter((s) => m.shots[s]));
  const whyNot = (m) => (m.why === "refused" ? "This site doesn't allow being shown inside another page." : m.why === "unreachable" ? "This site didn't answer when the page was made." : "");

  /** What a card or the reference column shows: small, and it opens large. */
  function preview(m, name, onOpen) {
    if (m.kind === "video") {
      const video = player(m, name);
      return h("div", { class: "media video" }, video, h("button", { type: "button", class: "expand", "aria-label": `Large view: ${name}`, onclick: () => onOpen(null, video) }, icon("expand")));
    }
    const box = h("div", { class: `media ${m.kind}` });
    if (m.kind === "image") box.append(picture(m.src, name));
    else {
      const sizes = sizesOf(m);
      if (!sizes.length) {
        box.append(problem(whyNot(m), m.open));
        return box;
      }
      box.append(h("div", { class: `devices ${sizes.length === 1 ? "one" : ""}` }, sizes.map((s) => device(m, s, name, { live: false }))));
    }
    // Over the top rather than around it: a frame can't sit in a button.
    box.append(h("button", { type: "button", class: "cover", "aria-label": `Large view: ${name}`, onclick: () => onOpen(null, null) }));
    return box;
  }

  // ---- Controls shared by the cards and the large view -------------------

  function thumbs(getItem) {
    const make = (vote, words) =>
      h("button", { type: "button", class: `thumb ${vote}`, "aria-pressed": "false", onclick: () => castVote(getItem(), vote) }, icon("thumb", vote === "down" ? "flip" : ""), h("span", {}, words));
    const up = make("up", "Up");
    const down = make("down", "Down");
    return {
      el: h("div", { class: "thumbs", role: "group", "aria-label": "Your vote" }, up, down),
      sync() {
        const { vote } = getItem();
        up.setAttribute("aria-pressed", String(vote === "up"));
        down.setAttribute("aria-pressed", String(vote === "down"));
      },
    };
  }
  function noteBox(getItem) {
    const area = h("textarea", { rows: "2", maxlength: data.maxNote, "aria-label": "Note for your agent", placeholder: "Note for your agent" });
    const open = h("button", { type: "button", class: "quiet", onclick: () => reveal(true) }, "Add a note");
    const view = {
      el: h("div", { class: "note" }, open, area),
      sync() {
        if (area.value !== getItem().note) area.value = getItem().note;
        reveal(false);
      },
      open: () => reveal(true),
    };
    function reveal(focus) {
      const shown = focus || area === document.activeElement || getItem().note !== "";
      area.hidden = !shown;
      open.hidden = shown;
      if (focus) area.focus();
    }
    area.addEventListener("input", () => setNote(getItem(), area.value, view));
    area.addEventListener("blur", () => reveal(false));
    return view;
  }

  // ---- The page ----------------------------------------------------------

  const live = h("p", { class: "sr", role: "status" });
  const announce = (words) => (live.textContent = words);

  function card(item) {
    const votes = thumbs(() => item);
    const note = noteBox(() => item);
    item.openNote = note.open;
    item.views.push(note);
    item.card = h(
      "li",
      { class: `item ${item.kind}`, tabindex: "-1", "aria-label": item.title },
      preview(item, item.title, (_, video) => openLarge(item, video)),
      h("div", { class: "words" }, h("h3", {}, item.title), item.caption && h("p", { class: "plain" }, item.caption)),
      votes.el,
      note.el,
    );
    item.sync = () => {
      votes.sync();
      note.sync();
    };
    return item.card;
  }

  function section(g, gi) {
    const mine = items.filter((i) => i.gi === gi);
    const wide = g.items.some((i) => i.kind === "mockup") ? "wide" : "";
    return h(
      "section",
      { class: "group" },
      (g.title || g.description) && h("header", {}, g.title && h("h2", {}, g.title), g.description && h("p", { class: "plain" }, g.description)),
      h(
        "div",
        { class: g.reference.length ? "with-ref" : "" },
        g.reference.length > 0 &&
          h(
            "aside",
            { class: "ref", "aria-label": g.title ? `Reference for ${g.title}` : "Reference" },
            h("h3", {}, "Reference"),
            g.reference.map((r) => {
              const name = r.title ?? "Reference";
              return h("figure", {}, preview(r, name, () => openLarge(mine[0], null, true)), (r.title || r.caption) && h("figcaption", { class: "plain" }, [r.title, r.caption].filter(Boolean).join("\n")));
            }),
          ),
        h("ul", { class: `items ${wide}` }, mine.map(card)),
      ),
    );
  }

  const answers = data.question?.options.map((o) => h("button", { type: "button", class: "answer", "aria-pressed": "false", onclick: () => answer(o) }, o)) ?? [];
  const overallNote = h("textarea", { rows: "3", id: "overall-note", maxlength: data.maxNote });
  overallNote.value = overall.note;
  overallNote.addEventListener("input", () => {
    overall.note = overallNote.value;
    changed(overall, false);
    refresh();
  });

  const tally = h("p", { class: "tally" });
  const missing = h("p", { class: "missing" });
  const failure = h("p", { class: "failure", role: "alert" });
  const send = h("button", { type: "button", class: "send", onclick: submit });
  const dismiss = h("button", { type: "button", class: "quiet", onclick: sendNothing }, "Close without sending");
  const finish = h(
    "section",
    { class: "finish", id: "finish", tabindex: "-1", "aria-label": "Finish" },
    data.question && [
      h("h2", { id: "question" }, data.question.text),
      h("div", { class: "answers", role: "group", "aria-labelledby": "question" }, answers),
      h("label", { for: "overall-note" }, "Anything else to tell your agent? (optional)"),
      overallNote,
    ],
    tally,
    missing,
    failure,
    h("div", { class: "actions" }, send, dismiss),
  );

  const progress = h("p", { class: "progress" });
  const undoButton = h("button", { type: "button", onclick: undo }, icon("undo"), "Undo");
  const nextButton = h("button", { type: "button", onclick: () => nextUnvoted() }, "Next unvoted");
  const finishButton = h("button", { type: "button", onclick: toFinish }, "Finish");
  const bar = h("div", { class: "bar", role: "region", "aria-label": "Progress" }, progress, h("div", { class: "bar-buttons" }, undoButton, nextButton, finishButton));

  const key = (k) => h("kbd", {}, k);
  app.append(
    h(
      "header",
      { class: "top" },
      h("h1", {}, data.title),
      data.description && h("p", { class: "plain" }, data.description),
      h("p", { class: "how" }, "Nothing reaches your agent until you press Send at the end. Press a thumb again to take the vote back."),
      h("p", { class: "keys" }, key("←"), key("→"), " move, then ", key("U"), " up, ", key("D"), " down, ", key("N"), " note, ", key("Enter"), " large view, ", key("Z"), " undo"),
    ),
    ...data.groups.map(section),
    finish,
    live,
  );
  document.body.append(bar);

  function toFinish() {
    finish.scrollIntoView({ block: "start" });
    finish.focus({ preventScroll: true });
  }
  function nextUnvoted(from = current()) {
    const start = from ? items.indexOf(from) + 1 : 0;
    const next = [...items.slice(start), ...items.slice(0, start)].find((i) => !i.vote);
    if (!next) return toFinish();
    if (large.open) show(next);
    else focusItem(next);
  }
  function focusItem(item) {
    item.card.focus({ preventScroll: true });
    // Its thumbs have to clear the bar at the bottom.
    item.card.scrollIntoView({ block: item.card.offsetHeight > innerHeight - 160 ? "start" : "center" });
  }
  const current = () => (large.open ? shown : items.find((i) => i.card.contains(document.activeElement)));

  // ---- Large view --------------------------------------------------------

  let shown = items[0];
  let size = narrow.matches ? "phone" : "desktop";
  const largeTitle = h("h2", { id: "large-title" });
  const largeCaption = h("p", { class: "plain" });
  const largeCount = h("p", { class: "count" });
  const stage = h("div", { class: "stage" });
  const refPane = h("div", { class: "pane ref-pane", "aria-label": "Reference", tabindex: "0" });
  const candidate = h("div", { class: "pane candidate" });
  const largeVotes = thumbs(() => shown);
  const largeNote = noteBox(() => shown);
  const refToggle = h("button", { type: "button", class: "ref-toggle", "aria-pressed": "false", onclick: () => showReference(!stage.classList.contains("show-ref")) }, "Reference");
  const zoom = h("button", { type: "button", "aria-pressed": "false", onclick: () => setZoom(!candidate.classList.contains("zoomed")) }, "Actual size");
  const sizeButtons = ["desktop", "phone"].map((s) => h("button", { type: "button", "data-size": s, "aria-pressed": "false", onclick: () => setSize(s) }, DEVICES[s].name));
  const newTab = h("a", { class: "button", target: "_blank", rel: "noopener noreferrer" }, "New tab");
  const sizeGroup = h("div", { class: "segmented", role: "group", "aria-label": "Screen width" }, sizeButtons);
  stage.append(refPane, candidate);
  const large = h(
    "dialog",
    { class: "large", "aria-labelledby": "large-title" },
    h(
      "div",
      { class: "large-top" },
      h("div", { class: "large-words" }, largeTitle, largeCount),
      h("div", { class: "tools" }, sizeGroup, newTab, refToggle, zoom),
      h("button", { type: "button", class: "square", "aria-label": "Close large view", onclick: () => large.close() }, icon("close")),
    ),
    stage,
    h(
      "div",
      { class: "large-bottom" },
      largeCaption,
      h(
        "div",
        { class: "large-votes" },
        h("button", { type: "button", class: "square", "aria-label": "Previous", onclick: () => step(-1) }, icon("left")),
        largeVotes.el,
        h("button", { type: "button", class: "square", "aria-label": "Next", onclick: () => step(1) }, icon("right")),
      ),
      largeNote.el,
    ),
  );
  document.body.append(large);
  large.addEventListener("close", () => {
    // This event can arrive late, when another item is already open.
    if (large.open) return;
    // Stops videos and mockups that are out of sight.
    candidate.replaceChildren();
    refPane.replaceChildren();
    if (!closed) focusItem(shown);
  });

  function fill(pane, m, name) {
    if (m.kind === "image") return pane.append(picture(m.src, name, { class: "fit" }));
    if (m.kind === "video") return pane.append(player(m, name));
    const sizes = sizesOf(m);
    if (!sizes.length) return pane.append(problem(whyNot(m), m.open));
    const box = device(m, sizes.includes(size) ? size : sizes[0], name, {
      live: true,
      room: () => ({ w: pane.clientWidth, h: pane.clientHeight }),
    });
    pane.append(box);
    if (box.fit) {
      new ResizeObserver(box.fit).observe(pane);
      box.fit();
    }
  }
  function draw() {
    const m = shown;
    setZoom(false);
    candidate.replaceChildren();
    fill(candidate, m, m.title);
    const img = candidate.querySelector("img.fit");
    zoom.hidden = !img;
    img?.addEventListener("load", () => (zoom.hidden = img.naturalWidth <= img.clientWidth + 1));
    img?.addEventListener("click", () => zoom.hidden || setZoom(!candidate.classList.contains("zoomed")));
    const sizes = m.kind === "mockup" ? sizesOf(m) : [];
    sizeGroup.hidden = sizes.length < 2;
    for (const b of sizeButtons) b.setAttribute("aria-pressed", String(b.dataset.size === size));
    newTab.hidden = !m.open;
    if (m.open) newTab.href = m.open;
  }
  function show(item) {
    const changedGroup = item.group !== shown.group || !refPane.childElementCount;
    shown = item;
    largeTitle.textContent = item.title;
    largeCaption.textContent = item.caption ?? "";
    largeCaption.hidden = !item.caption;
    largeCount.textContent = [item.group.title, `${items.indexOf(item) + 1} of ${items.length}`].filter(Boolean).join(", ");
    const refs = item.group.reference;
    stage.classList.toggle("has-ref", refs.length > 0);
    refToggle.hidden = !refs.length;
    if (changedGroup) {
      refPane.replaceChildren();
      for (const r of refs) fill(refPane, r, r.title ?? "Reference");
    }
    showReference(false);
    draw();
    refresh();
  }
  function openLarge(item, from, reference = false) {
    for (const v of document.querySelectorAll("video")) v.pause();
    large.showModal();
    show(item);
    if (reference) showReference(true);
    const video = candidate.querySelector("video");
    if (from && video) video.currentTime = from.currentTime;
    largeVotes.el.querySelector("button").focus();
  }
  function step(by) {
    show(items[(items.indexOf(shown) + by + items.length) % items.length]);
  }
  /** On a narrow screen the reference takes the candidate's place, at the same size. */
  function showReference(on) {
    stage.classList.toggle("show-ref", on);
    refToggle.setAttribute("aria-pressed", String(on));
  }
  function setZoom(on) {
    candidate.classList.toggle("zoomed", on);
    zoom.setAttribute("aria-pressed", String(on));
  }
  function setSize(s) {
    size = s;
    draw();
  }

  // ---- Keyboard ----------------------------------------------------------

  document.addEventListener("keydown", (e) => {
    if (closed || e.ctrlKey || e.metaKey || e.altKey || e.target.closest("textarea, video, input, select")) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const item = current();
    const act = () => {
      if (k === "ArrowRight" || k === "ArrowLeft") {
        const by = k === "ArrowRight" ? 1 : -1;
        if (large.open) return step(by);
        const at = item ? items.indexOf(item) + by : 0;
        if (items[at]) focusItem(items[at]);
        return;
      }
      // Letters only work on an item, so a stray key press elsewhere on the
      // page can't cast a vote.
      if (!item) return false;
      if (k === "u") return castVote(item, "up");
      if (k === "d") return castVote(item, "down");
      if (k === "z") return undo();
      if (k === "n") return large.open ? largeNote.open() : item.openNote();
      if (k === "Enter" && e.target === item.card) return openLarge(item, item.card.querySelector("video"));
      return false;
    };
    if (act() !== false) e.preventDefault();
  });

  // ---- Drawing the state -------------------------------------------------

  let closingSoon = "";
  function refresh() {
    for (const i of items) i.sync();
    largeVotes.sync();
    largeNote.sync();
    const count = (v) => items.filter((i) => i.vote === v).length;
    const [up, down, none] = [count("up"), count("down"), count(null)];
    progress.textContent = unsaved ? "Not saved. Trying again…" : `${items.length - none} of ${items.length} voted${closingSoon}`;
    progress.classList.toggle("warn", unsaved || closingSoon !== "");
    undoButton.disabled = !history.length;
    nextButton.disabled = none === 0;
    answers.forEach((b, i) => b.setAttribute("aria-pressed", String(overall.answer === data.question.options[i])));
    tally.textContent = `${up} up, ${down} down, ${none} not voted.`;
    const gaps = [
      none > 0 && `${plural(none, "item goes", "items go")} back as “not voted”, which isn't a thumbs down.`,
      data.question && !overall.answer && "The question above has no answer yet.",
    ].filter(Boolean);
    missing.textContent = gaps.join(" ");
    missing.hidden = !gaps.length;
    const empty = !items.some((i) => i.vote || i.note.trim()) && !overall.answer && !overall.note.trim();
    send.disabled = empty || sending;
    send.textContent = sending ? "Sending…" : "Send to your agent";
  }

  // ---- Ending ------------------------------------------------------------

  function end(title, ...body) {
    closed = true;
    large.close();
    bar.remove();
    document.title = title;
    const heading = h("h1", { tabindex: "-1" }, title);
    app.replaceChildren(h("section", { class: "end" }, heading, ...body));
    scrollTo(0, 0);
    heading.focus();
  }
  function shut() {
    end("This page is closed", h("p", {}, "Your agent stopped waiting, or this was already answered in another tab. Nothing more can be sent from here. Ask your agent to show it again."));
  }

  /** The same countdown as agent-confirm: closes the tab if the browser lets it. */
  function closing(done) {
    const line = h("p", { class: "done", role: "status" });
    const keep = h("button", { type: "button" }, "Keep open");
    let n = 3;
    const stop = (words) => {
      clearInterval(timer);
      keep.hidden = true;
      document.removeEventListener("keydown", onKey);
      line.textContent = words;
    };
    const tick = () => {
      if (n > 0) return void (line.textContent = `${done}. This tab closes in ${n--}…`);
      stop(`${done}. You can close this tab.`);
      window.close();
    };
    const kept = () => stop(`${done}. Kept open; close this tab when you're ready.`);
    const onKey = (e) => e.key === "Escape" && kept();
    const timer = setInterval(tick, 1000);
    keep.addEventListener("click", kept);
    document.addEventListener("keydown", onKey);
    tick();
    return [line, keep];
  }

  async function deliver(what, body, ok) {
    if (sending || closed) return;
    sending = true;
    failure.textContent = "";
    clearTimeout(typing);
    refresh();
    try {
      const res = await post(what, body);
      if (res.status === 410) return shut();
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Your agent's page answered with an error.");
      ok();
    } catch (e) {
      sending = false;
      refresh();
      failure.textContent = e instanceof TypeError ? "Not sent: your agent's page isn't answering. It may have stopped waiting. Your votes are still here; try again, or tell your agent." : `Not sent. ${e.message}`;
    }
  }
  function submit() {
    const words = tally.textContent;
    const said = overall.answer;
    deliver("submit", ballotOf(items, true), () => end("Sent", h("p", {}, words), said && h("p", {}, `${data.question.text} `, h("strong", {}, said)), ...closing("Your agent has your votes")));
  }
  function sendNothing() {
    deliver("dismiss", { csrf: data.csrf }, () => end("Closed without sending", h("p", {}, "Your agent was told you closed it. It got no votes."), ...closing("Nothing was sent")));
  }

  const closesAt = Date.now() + data.remainingMs;
  const watch = setInterval(() => {
    if (closed) return clearInterval(watch);
    const left = closesAt - Date.now();
    if (left <= 0) return shut();
    const words = left < 180_000 ? `. Closes in ${left < 60_000 ? "less than a minute" : plural(Math.ceil(left / 60_000), "minute")}` : "";
    if (words !== closingSoon) {
      closingSoon = words;
      if (words) announce(`This page${words.slice(1).replace(" Closes", " closes")}. Votes you haven't sent are lost then.`);
      refresh();
    }
  }, 1000);
  refresh();
})();
