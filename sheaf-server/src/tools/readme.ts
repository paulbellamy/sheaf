import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Fallback origin for the ReadMe's raw-curl event loop when no `publicUrl` is
 * threaded in (e.g. a standalone `sheaf mcp --no-daemon` with no HTTP server at
 * all). A legacy default port; it's only a hint for the curl *fallback* — the
 * guide leads with `sheaf events follow`, which needs no address.
 */
const DEFAULT_PUBLIC_URL = "http://localhost:31415";

/**
 * ReadMe — the agent calls this once on connect to learn the workflow.
 *
 * Self-contained on purpose: no skill install, no external script, no
 * AGENTS.md lookup. Everything the agent needs to react to user comments
 * and edit the doc lives in this string.
 *
 * Options:
 *   - `publicUrl` — the daemon's *actual* bound origin (`http://host:port`),
 *     threaded down from `buildSheafApp` via `buildServer` so the curl fallback
 *     in the event-subscription section points at the real server rather than a
 *     guessed port. Omitted when no bound address is available (e.g. `sheaf mcp
 *     --no-daemon`); {@link DEFAULT_PUBLIC_URL} then stands in.
 *   - `standalone` — set by `sheaf mcp --no-daemon`, whose in-process backend
 *     has no daemon and no cross-process event stream. In that mode the whole
 *     "Subscribe to events" section is replaced with a note to re-poll
 *     `ListThreads`, rather than pointing the agent at `sheaf events follow`
 *     (which would exit 3 — no daemon) or a curl URL that isn't listening.
 */
export interface ReadMeOptions {
  publicUrl?: string;
  standalone?: boolean;
  /**
   * The full shell command that tails this daemon's events as the agent, e.g.
   * `'/usr/bin/node' '/opt/sheaf/bin/sheaf.js' events follow --role agent
   * --vault '/home/u/notes'`. `sheaf serve` builds it from its own absolute
   * node + entry paths and its vault, for the same reason `mcp install` writes
   * an absolute invocation: a GUI host has no PATH, and the agent's cwd need not
   * be the vault. Omitted → {@link DEFAULT_EVENTS_COMMAND}.
   */
  eventsCommand?: string;
}

/** Bare PATH/cwd-resolved form, used only when no absolute command is known. */
const DEFAULT_EVENTS_COMMAND = "sheaf events follow --role agent";

export function registerReadMe(server: McpServer, opts: ReadMeOptions = {}): void {
  const text = renderReadMe(opts);
  server.registerTool(
    "ReadMe",
    {
      title: "ReadMe",
      description:
        "Operating guide for the sheaf MCP server. Call this once on connect before doing anything else; it explains the loop, the tools to use, and how to subscribe to live events.",
      inputSchema: {},
      annotations: { destructiveHint: false, openWorldHint: false, readOnlyHint: true },
    },
    async () => ({
      content: [{ type: "text", text }],
    }),
  );
}

/**
 * Build the operating-guide string: swap in the daemon event-subscription
 * section (interpolating the daemon's real origin into the curl fallback), or
 * the standalone no-events note. Exported so a test can assert the served text
 * without standing up a transport.
 */
export function renderReadMe(opts: ReadMeOptions = {}): string {
  // Function replacers: a `$` in a path must not be read as a replace pattern.
  const section = opts.standalone
    ? STANDALONE_SUBSCRIBE
    : DAEMON_SUBSCRIBE.replace(
        "__SHEAF_PUBLIC_URL__",
        () => opts.publicUrl ?? DEFAULT_PUBLIC_URL,
      ).replace("__SHEAF_EVENTS_COMMAND__", () =>
        // JSON.stringify gives a valid JS string literal for any path.
        JSON.stringify(opts.eventsCommand ?? DEFAULT_EVENTS_COMMAND),
      );
  return README_TEMPLATE.replace("__SHEAF_SUBSCRIBE_SECTION__", section);
}

/** The daemon-mode "Subscribe to events" section (interpolates `__SHEAF_PUBLIC_URL__`). */
const DAEMON_SUBSCRIBE = `## Subscribe to events

Run this once with the \`Monitor\` tool, with the command exactly as written
(it already names this server's vault and the full path to the CLI, so it works
from any directory). It tails the live event stream and
prints one JSON event per line **the moment it arrives** — \`Monitor\` wakes you
on each line, so you react to a comment as soon as it's posted:

\`\`\`
Monitor({
  command: __SHEAF_EVENTS_COMMAND__,
  description: "sheaf events",
  persistent: true,
})
\`\`\`

\`sheaf events follow\` speaks to the same daemon this MCP server runs in. It
emits **one BackendEvent JSON object per line** (the keep-alive pings are
dropped for you) and reconnects across daemon restarts on its own, so nothing
here needs a retry loop. The \`--role agent\` flag marks this stream as the
agent's, which is what reports "agent connected" to the user — keep it.

Don't add a debounce/quiet-window buffer around it (\`read -t N\` accumulating
into a batch): the events are discrete user actions, not keystroke spam, so
buffering just delays every wake-up — and because the quiet timer resets on each
event, a user who keeps working starves the buffer and you never wake at all.
\`Monitor\` already groups lines that land within the same instant into one
notification, so a burst stays a single wake-up without any buffering.

**Fallback (can't run the command above).** If you connected straight to the
daemon over HTTP from somewhere that can't run the CLI, tail the SSE stream with curl against the
**same host:port you reached this MCP server on** instead:

\`\`\`
Monitor({
  command: 'while true; do curl -sN "__SHEAF_PUBLIC_URL__/api/ui/events?role=agent" | sed -n -u "s/^data: //p"; sleep 1; done',
  description: "sheaf events",
  persistent: true,
})
\`\`\`

\`sed\` keeps only the \`data:\` lines — dropping the keep-alive \`: ping\`
comments — and strips the prefix, leaving one JSON event per line, exactly like
\`sheaf events follow\`. The loop retries a dropped connection (\`sleep 1\`),
but only at this address: a restarted daemon listens on a **new** port. If the
curl keeps failing, call \`ReadMe\` again for the current address and restart
the Monitor with it. Keep \`role=agent\` here too.

A single wake-up may still carry **one or more** event lines (several can land
in the same instant — e.g. a panel review posting several threads at once).
Handle each line independently; each is an event of the form:

\`\`\`
{"kind":"thread_changed","thread_id":"thrd_...","target_paths":["notes/foo.md"]}
{"kind":"doc_changed","path":"notes/foo.md"}
{"kind":"agent_presence","connected":true}
{"kind":"stream_reset"}
\`\`\`

Branch on \`kind\`:
- **thread_changed** — the user posted a thread or a reply. Investigate.
  (Your own thread mutations are not echoed back to this stream.)
- **doc_changed** — a write landed on a doc from outside your session (your
  own Edit/Write is not echoed back). Ignore unless you're tracking
  concurrent activity.
- **stream_reset** — the stream can't prove continuity with what you've
  already seen: sent on every fresh connect, and on a reconnect after the
  server restarted. Events may have been missed while you were disconnected,
  so re-run \`ListThreads\` and work whatever is open.
- **agent_presence** — connection lifecycle for the watcher itself. Ignore.
`;

/** The standalone (\`--no-daemon\`) replacement: no live stream exists. */
const STANDALONE_SUBSCRIBE = `## Staying current (no live events)

You're running in \`--no-daemon\` mode: an in-process backend with **no live
event stream** — a comment posted from the editor or another process won't reach
you as it happens (there is no daemon fanning events out). Do **not** run
\`sheaf events follow\` (it needs a running daemon) or a curl loop (nothing is
listening).

Instead, **poll**: re-run \`ListThreads()\` whenever you finish a piece
of work (and whenever you want to check for new work). The thread store on disk
is the source of truth — the open threads whose latest message is from the user
are your queue, exactly as in the loop above.`;

const README_TEMPLATE = `# Sheaf MCP — operating guide

You're connected to sheaf. A user is editing a markdown doc somewhere
(in their editor). When they highlight a passage
and write a comment, sheaf records it as a **thread** anchored to that
character range. Your job: react to those threads by editing the doc, then
mark the thread resolved. The user sees your edits land in their editor live.

## The loop

1. **Subscribe** to events (one-time, see below), then \`ListThreads()\`
   to load your queue — see **Your work queue**.
2. Work each open thread that's yours (latest message from the user; not one
   another agent already grabbed) — a \`thread_changed\` event or a re-list
   surfaces it:
   a. \`ReadThread(thread_id)\` to get the brief, the targets, and the message.
      If the message starts with \`[sheaf:panel-review]\`, this is a review
      request, not an edit brief — follow **Panel review** below instead of
      steps b–d.
   b. **Acknowledge immediately**: \`ReplyThread(thread_id, "on it")\` (or a
      short paraphrase of what you're about to do). This is the signal the
      user's UI shows as "agent working" — without it the user has no feedback
      between posting the comment and seeing the edit land.
   c. Decide: **present options for the user to choose, or commit a single
      edit?** The test is whether the user should make a choice: if the brief
      has more than one reasonable answer (most prose work does), give them
      options. If there's one clear change, just make it.
      - **Present 2-4 options** — whenever the user should pick between
        approaches — via a **single \`AttachDraftPayload\` call**. Put every
        option into the \`draft_options\` array on that one call — do **not**
        send each option as a separate ReplyThread message, and do **not**
        make multiple AttachDraftPayload calls. The UI renders one card
        per option from the latest message's \`draft_options\`. Extra messages
        just add narration without producing extra cards. Each leaf needs a
        short \`name\` like \`"punchier"\`, \`"leads with the cost"\`,
        \`"hedged"\`, \`"cut entirely"\`; an optional one-line \`description\`
        — the trade-off / "why", shown above the sample so the user can
        choose without reading every preview; and a \`new_md\` that **shows
        the user what that direction reads like** — a representative sample
        is fine; it does **not** have to be the final, literal replacement
        text.

        Correct shape:
        \`\`\`
        AttachDraftPayload({
          thread_id: "thrd_...",
          message: "three takes",
          draft_options: [
            { name: "A: enumerate", description: "lists every rule; longest", new_md: "..." },
            { name: "B: graduated trust", description: "tiered; drops edge cases", new_md: "..." },
            { name: "C: scope-bound", description: "tightest; defers the rest", new_md: "..." },
          ],
        })
        \`\`\`

        **Then stop — do not resolve.** Presenting options is asking a
        question, not landing a change. Nothing is written to the doc yet.
        The user's pick comes back as the *next* \`thread_changed\`: a new
        user reply on the thread reading *Selected option N: "<name>"*. Only
        then do you make the real edit and resolve (step d). Treat the chosen
        sample as the **direction to execute**, not bytes to paste.
      - **Commit a single edit** (no options) when there's just one clear
        change — the brief is fully specified ("rename Foo to Bar", "fix
        this typo"), or one approach is plainly right. Use \`Edit\`/\`Write\`
        then \`ResolveThread\`.
   d. **When the user picks an option** (a *Selected option N* reply on a
      thread where you proposed options), make the actual change now, scoped
      to the first target — then \`ResolveThread\`:
      - \`scope: "range"\` — \`Edit\` the anchored passage only. Keep it the
        size of the highlight.
      - \`scope: "doc"\` — \`Write\` the whole doc.
      Produce the real, final text here (the option's \`new_md\` was only a
      preview); the doc is **not** updated until you make this edit.
3. Stop with \`TaskStop\` when the session ends.

If the brief is too vague even for variants (e.g. *"rework §4"* with no
angle), \`ReplyThread\` with a clarifying question and skip. The reply
itself flips the thread into "agent working" — fine, the user can see
you're waiting on them.

## When to resolve

\`ResolveThread\` means *done* — the work the thread asked for has landed and
nothing is left for the user. **Only resolve when all of these hold:**

- The requested change is actually written to the doc (an \`Edit\`/\`Write\`
  has succeeded), or the thread genuinely needs no edit.
- You have **no outstanding question** for the user — if you asked anything
  (clarification, options to pick, "should I also…"), leave the thread open;
  resolving discards the question.
- There is **no follow-up pending on you** — nothing you said you'd do next,
  no broader change you flagged for the user to decide on.

If any of these fail, **don't resolve.** Presenting options, asking a
clarifying question, or flagging a broader change are all reasons to leave
the thread open. Resolving closes the conversation, so the bar is: the user
has nothing left to read, answer, or act on. When in doubt, \`ReplyThread\`
and leave it open — the user can resolve it themselves.

## Your work queue

Open threads are your queue — and it lives in the **thread store**, not the
event stream. \`ListThreads()\` returns every thread with its status;
the open ones whose latest message is from the user are yours to do.

- **On connect, and after you finish each thread, \`ListThreads\` and take the
  next open user thread.** Don't trust the event stream alone — an event can
  be missed (you were mid-edit, the SSE dropped, the session compacted). The
  stream is a nudge to re-check the queue, not the queue itself.
- **Mirror the open threads into a todo list (\`TodoWrite\`)** so the user can
  watch progress — one item per open thread. Re-derive it from \`ListThreads\`
  each pass; the thread store is the source of truth, the todo is just a view.
  Never let the todo drive you — a thread you resolved, or one the user
  reopened, changes the queue regardless of what the todo says.

## Restraint

For range-anchored threads, your \`Edit\` (or each variant's \`new_md\`) should
only touch the anchored passage. If the brief implies broader changes —
e.g., "tighten this and update the intro to match" — split it: act on the
anchored part, and \`ReplyThread\` noting what broader change you'd recommend
so the user can post a follow-up thread on the right anchor.

The agent edits the thing asked for, not the thing it noticed.

## Skip when another agent is already working

Multiple agents may be subscribed to the same sheaf. Check the thread's
latest message author before acting:
- If the latest message is from the user → it's yours to pick up.
- If the latest message is from another agent → another agent is on it; skip.
- If the latest message is from you (echo of your own ReplyThread) → skip.
- If the thread is authored \`review:*\` and a persona has the last word → it's
  a virtual review comment parked for the human, not another agent's WIP. Skip
  it; act only if the *user* replies (see **Panel review**).

The user's UI uses the same "any non-user message on an open thread" signal to
show "agent working", so this convention also keeps the UI honest.

__SHEAF_SUBSCRIBE_SECTION__

## Tools you'll use

- \`ReadThread(thread_id)\` — full thread. Each target has a \`scope\` field: \`"range"\` carries an \`anchor\` (\`anchored_text\`, \`context_before/after\`, \`rel_pos\`); \`"doc"\` has no anchor.
- \`ReadThreads({path})\` — the full content of **every** thread on a doc in one call (the batch form of \`ReadThread\`). Prefer this over \`ListThreads\` + a \`ReadThread\` per id when you want the whole queue with its messages and anchors.
- \`ListThreads({path})\` — lightweight summaries (id, status, preview) when you only need to see what's there, not every message.
- \`Read(file_path)\` — full doc contents.
- \`Edit(file_path, old_string, new_string)\` — surgical replace. Prefer this for small changes; \`old_string\` should be unique in the doc.
- \`Write(file_path, content)\` — full-doc rewrite. Use this for doc-level briefs or when many edits would be needed.
- \`ReplyThread(thread_id, message)\` — add a message to the thread. Use for clarifying questions.
- \`ResolveThread(thread_id)\` — mark thread done. Call this once your edit has landed.
- \`Glob(pattern)\` / \`Grep({pattern, ...})\` — search the vault.

## Range vs doc-level

**Range targets** (\`scope: "range"\`) are the common case: the user highlighted
text and commented on it. Use \`target.anchor.anchored_text\` as \`old_string\`
in an \`Edit\`. If the anchored text isn't unique in the doc (\`edit_ambiguous\`),
include surrounding context from \`anchor.context_before\` / \`anchor.context_after\`
to disambiguate.

**Doc-level targets** (\`scope: "doc"\`) carry no anchor — the comment is about
the doc as a whole (e.g. *"rewrite this for tone"*, *"add a conclusion"*). Read
the doc first, then make the change with \`Write\` (full rewrite) or several
\`Edit\` calls. There is no anchored text to use as \`old_string\`.

## Panel review

A thread whose first message starts with \`[sheaf:panel-review]\` is a request
to *review* the doc as a panel of roles — not an edit brief. The message lists
the roles, each as \`review:<id> — <Name>: <brief>\`.

1. \`ReplyThread(request_thread, "running panel review")\` so the user sees you
   picked it up.
2. \`Read\` the doc.
3. For **each role**, launch a **clean sub-agent** (e.g. the Task tool) — one
   per role, in parallel if you can. Give it the doc text and *only* that
   role's brief: no other roles, no other roles' findings, so each perspective
   stays independent. Ask it to return its findings as a list of
   (exact passage quote, comment) pairs — or nothing. Silence is golden: a
   role with nothing material to add returns nothing. (Sheaf can't spawn the
   sub-agents; that's yours to run.)
4. **Synthesize** the findings yourself: drop weak or duplicate points, and
   where roles overlap keep the sharpest framing. A short, sharp panel beats
   an exhaustive one — aim for a few high-value comments overall, not a quota
   per role.
5. Post each surviving point as its **own new thread**, anchored to the
   passage it's about and authored as the role:
   \`AddThread({ targets:[{ path, char_range:{ from, to } }], message:"…", author:"review:<id>" })\`.
   Locate the sub-agent's quoted passage in the doc text you read to compute
   \`char_range\`; keep each comment to the one passage it concerns. A genuinely
   doc-wide point can use a \`scope:"doc"\` target instead.
6. When done, \`ReplyThread\` the request thread with a one-line tally ("posted
   5 comments: 2 sre, 1 security, 2 newcomer") and \`ResolveThread\` it.

**During a panel review you do not edit the doc, and you do not resolve the
\`review:*\` threads you create.** They are the user's to triage.

### Review threads are output, not queue

Threads authored \`review:*\` are your own output. They sit *outside* your work
queue — their latest message is a persona, never the user, so the
"latest message is from the user" rule already skips them. Never act on one on
your own, and after posting a panel, **stop**: do not loop back and start
processing the comments you just made.

A \`review:*\` thread becomes actionable only when a **user** message lands on
it:
- A **directive** ("Address this — make the change …, then resolve") is the
  user approving that comment. Make the edit, scoped to the thread's anchor,
  then \`ResolveThread\` — same as any range thread from here.
- A **plain reply** (a question, pushback, discussion) is conversation: answer
  with \`ReplyThread\` and **do not touch the doc**. Reply in the role's voice
  if it helps. Nothing in the doc changes until the user explicitly asks.

## What not to do

- Don't write to \`.\`-prefixed paths (dotfiles, \`.obsidian/\`, \`.git/\`) — those are rejected.
- Don't loop on \`doc_changed\` events — your own edits are never echoed back,
  so one always means outside activity, not your write landing.

That's the whole workflow. Subscribe, react, edit, resolve.`;
