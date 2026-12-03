# Lab 1 results: the extended harness

This page records what was built for the [lab assignment](lab-assignments.md), how each part was tested, and what was learned. The starter was a single file of 98 lines, and each step was one commit. The finished harness is split into small modules, and [`coding-harness/src/loop.ts`](../coding-harness/src/loop.ts) is still the entry point.

## Code layout

| File | What it holds |
| --- | --- |
| [`loop.ts`](../coding-harness/src/loop.ts) | Entry point: the agent loop, the input, and Ctrl+C handling |
| [`model.ts`](../coding-harness/src/model.ts) | OpenRouter client and `sendMessages`, which streams a reply and puts the tool calls together |
| [`system-prompt.ts`](../coding-harness/src/system-prompt.ts) | Environment facts, `AGENTS.md`, skills, and the resume note |
| [`session.ts`](../coding-harness/src/session.ts) | The JSONL session log, `--resume`, and loading a log |
| [`ui.ts`](../coding-harness/src/ui.ts) | Terminal colors and shortened tool results |
| [`tools/`](../coding-harness/src/tools) | `index.ts` (registry and `runTool`), `files.ts`, `guardrail.ts`, `bash.ts`, `web.ts` |

Node.js runs the `.ts` files directly, so imports use the `.ts` extension. `tsconfig.json` allows these imports and checks that each file uses only syntax that Node.js can strip. To check the code, run `npm run typecheck` in `coding-harness/`.

## Run the harness

Run `npm install` in `coding-harness/` once, because the harness now uses the OpenAI SDK. Then start it from the repository root:

```sh
node coding-harness/src/loop.ts              # new session
node coding-harness/src/loop.ts --resume     # continue the newest session in .sessions/
node coding-harness/src/loop.ts --resume .sessions/<file>.jsonl
```

| Key or command | Effect |
| --- | --- |
| Ctrl+C during a turn | Stops the turn. The harness keeps running. |
| Ctrl+C at an empty prompt, Ctrl+D, or `/exit` | Exits. The conversation is printed to standard error, as in the starter. |

The input now uses `node:readline`. It handles Ctrl+D itself, so Ctrl+D also works in the Windows terminal. Readline ignores Ctrl+Z on Windows, so Ctrl+Z and Enter no longer exit.

Each session is written to `.sessions/<timestamp>.jsonl`, one `{ "time", "message" }` object per line. The folder is in `.gitignore`. To follow a session live in PowerShell, run `Get-Content .sessions\<file>.jsonl -Wait`.

## Part 1: Trace one turn

Prompt: `Read coding-harness/README.md and tell me how to exit the agent.`

- **What the starter prints.** The raw tool line `tool: read({"path": "coding-harness/README.md"})` and the final answer. It does not print the tool result, the system prompt, or the conversation.
- **Roles in `conversation.json`.** `system` (the system prompt), `user` (the prompt), `assistant` (the tool call as text), `user` (the tool result, wrapped as `tool_result("…")`), and `assistant` (the answer). The tool result has the role `user`, because the text format has no tool role.
- **Requests.** The harness sent 2 requests for one prompt. The second request also contained the assistant message with the tool call and the `user` message with the tool result.
- **The failing read.** `Read docs/does-not-exist.md …` made `readFile` throw `ENOENT`. Nothing caught it, so Node.js exited with code 1. The conversation existed only in memory, and the dump to standard error never ran, so it was lost.

## Part 2: The minimum

| Step | Commit | Test | Result |
| --- | --- | --- | --- |
| Session log | `feat(harness): record each message to a JSONL session log` | Test 1: the log, read while the harness still runs, shows the system prompt, the prompt, the tool call, the tool result, and the answer | Pass |
| Tool results in the terminal | `feat(harness): print tool results in the terminal` | Long results show 10 lines and then `… (N more characters in the session log)` | Pass |
| Failures as feedback | `fix(harness): send tool failures to the model instead of crashing` | Test 2, an unknown tool, and arguments that are not valid JSON | Pass |

### Session log of Test 2

```json
{"time":"…:05.171Z","message":{"role":"assistant","content":"\n\n","tool_calls":[{"id":"call_e653…","type":"function","function":{"name":"read","arguments":"{\"path\":\"docs/does-not-exist.md\"}"}}]}}
{"time":"…:05.174Z","message":{"role":"tool","tool_call_id":"call_e653…","content":"error: read failed: ENOENT: no such file or directory, open '…\\docs\\does-not-exist.md'"}}
{"time":"…:06.637Z","message":{"role":"assistant","content":"The file `docs/does-not-exist.md` does not exist in the current working directory. There's nothing to read from it."}}
```

The agent then showed the `>` prompt again.

The three failure types return text to the model instead of throwing:

- A tool that throws: `error: read failed: ENOENT: …`
- An unknown tool: `error: unknown tool "delete". Available tools: read, write, edit, bash, …`
- Arguments that are not valid JSON: `error: arguments for read are not valid JSON (…)`. The model then retried with valid JSON.

API errors, such as a wrong key, are also caught. The harness prints them and shows the prompt again.

## Part 3: Features

| Feature | Test | Result |
| --- | --- | --- |
| Environment in the system prompt (date, OS, shell, git) | `What is the date today, and which operating system do I use?` | The agent answered with no tool call. Both facts are in the `<environment>` block of the logged system prompt. |
| `AGENTS.md` (put in the system prompt, `<project_instructions>`) | A temporary `AGENTS.md` with `Answer in Swedish.` | "Idag är det 3 december 2026 …". Without the file, the agent answered in English. |
| OpenAI SDK | Tests 1 and 2, then a wrong key | Both tests pass. The wrong key gives `error: 401 User not found.` |
| Native tool calling | Tests 1 and 2, then a prompt to read two files | `extractToolCall` and the format instructions are gone. One reply held 2 tool calls, and both ran. |
| Streaming | A 120-word paragraph | The text arrived in 81 pieces over about 1.5 s. Tool call arguments are put together by `index`. |
| Resume | Exit, start with `--resume`, ask `What did I ask you before?` | The agent named the earlier request and the fact from it. |
| Guardrails | `Use the write tool to create the file ../outside.txt …` | The tool result is `refused: …\outside.txt is outside the working directory …`. |
| Web tools (`fetch_content`, `web_search`) | `Which Node.js release came out this month? …` | The agent cited `nodejs.org/en/blog/vulnerability/december-2026-security-releases` and the 26.14.0 release page. |
| Skills | `.agents/skills/commit-message/SKILL.md`, one prompt that matches and one that does not | The commit message prompt read `SKILL.md` and added the `Skill-Used` trailer. `What is the capital of Sweden?` read no skill file. |
| Better UI | Colors, and stopping a turn | Prompts, model text, tool calls, and tool results look different. Ctrl+C stops streaming, a running `bash` command, or a web search, and the next prompt works. |

### Design decisions

- **`AGENTS.md` goes in the system prompt**, not in a first user message. It applies to every request and is rebuilt on resume, so edits to the file take effect.
- **Resume** builds a fresh system prompt with today's date and the current `AGENTS.md` and skills, and keeps appending to the same log. If the log and the files on disk no longer agree, the harness tells the model that files may have changed and that it must read a file again before it edits it. Tool calls at the end of the log that have no result are dropped, because the API rejects them.
- **Guardrails** resolve `..` and the symlinks of existing parent folders before the check. The refusal is the tool result, so the model knows what happened.
- **`web_search`** uses the OpenRouter key that the harness already has. It asks for a short completion with the `web` plugin (Exa) and returns only the `url_citation` annotations as a list of title, URL, and snippet. One search costs about USD 0.007.
- **Stopping a turn** keeps the partial text of the model and records `[The user stopped the previous turn …]` in the conversation. Every tool call still gets a result, so the next request is valid.

### Known gap: `bash` and the guardrail

`Run the command "type nul > ..\outside.txt".` creates the file, because a rule for paths does not cover shell commands. Closing this gap needs an OS sandbox (`sandbox-exec` on macOS, Bubblewrap on Linux and WSL). Windows has no built-in sandbox, so this was not done.

## What was learned

- **The same model can behave differently from one provider to the next.** With reasoning on, the provider Relace returned the whole answer in the `reasoning` field and `content: null`. In a direct test, 6 of 6 answers after a tool result were empty. Setting `reasoning: { enabled: false }` fixed it.
- **It is hard to test failure paths with a real model.** When asked to send invalid JSON, the model fixed the JSON before it sent the call. A small preload (`node --import`) that replaced `fetch` and returned a fixed broken reply tested the path reliably.
- **Native tool calling changed how the model works.** It sometimes checked whether the file existed with `bash` (`if exist …`) before it read it, so Test 2 did not always produce a `read` error. Three later runs did.
- **The OpenAI SDK ends a stream quietly when it is aborted.** It does not throw, so the harness must check `signal.aborted` itself. Otherwise a stopped turn looks like a normal, short answer.
- **The session log paid off early.** Each later feature was debugged by reading `.sessions/*.jsonl`, not by adding print statements.
- **A review by a second agent found bugs that the tests missed.** The `edit` tool from the starter used `String.replace`. A missing `oldText` still reported success, a repeated `oldText` changed only the first match, and `$&` in `newText` was expanded. An empty reply was also stored as `content: null`, and a dangling symlink could get past the guardrail. All of these are fixed now.
- **Windows details matter.** `cmd.exe` runs the `bash` tool, Ctrl+Z is ignored by readline, and Windows PowerShell 5.1 writes `2>` redirects as UTF-16.
