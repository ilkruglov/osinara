---
name: agent-browser
description: Reading pages that need JavaScript through the agent-browser CLI in Bash, with the light Lightpanda reader session. Logins, forms, clicks and screenshots go through the browser_open, browser_look, browser_act and browser_confirm tools, never through this CLI. Reading a known public page goes through web_fetch, finding pages through web_search.
---

# agent-browser

Fast browser automation CLI for AI agents. Chrome/Chromium via CDP with
accessibility-tree snapshots and compact `@eN` element refs. It is preinstalled in the sandbox; never install it or another browser.

## Runtime

**When to use.** A public page needs JavaScript to render: `web_fetch` failed with `AGENT_WEB_FETCH_PAGE_UNAVAILABLE`, or its text lacks what the page shows. **When not to use:** a public page that only has to be read — `web_fetch` returns its text as Markdown with no browser (a long page in parts: call again with `offset` = `nextOffset`); `web_search` finds pages. A login, a form, a click or a screenshot is the job of the `browser_open`, `browser_look`, `browser_act`, `browser_read` and `browser_confirm` tools: they own the Chromium session `osinara` with its cookies and logins, which runs in a separate browser container that Bash cannot reach, and their `confirmation_required` stops before a form is sent. The sandbox refuses a Bash command that drives that session (`AGENT_SANDBOX_BROWSER_COMMAND_FORBIDDEN`), so in Bash this CLI only ever runs with `--session osinara-reader --engine lightpanda`.

Never set `AGENT_BROWSER_SESSION` yourself and never invent session names: every new name launches another browser inside a sandbox with a fixed thread budget, and the sandbox then stops running any command until it is reset. Each CLI invocation is only a client request to the same background daemon: separate Bash calls continue the same process and tabs. `batch` is optional and does not control persistence.

Rules that keep a turn short:

1. One browser command per Bash call, bounded as `timeout --signal=TERM --kill-after=5s 45s agent-browser --session osinara-reader --engine lightpanda ...`. Never chain `open`, `wait`, `snapshot` in one command and never hide output with `>/dev/null`: the exit code and the error text are the only way to see what happened.
2. After `open`, read the page with `read` (text) or `snapshot -c` (structure). Both take a second. `wait --load networkidle` is optional and never needed for `read`.
3. The reader has no cookies, logins, profiles or screenshots, and some sites (VK) call it an outdated browser: for those, and for anything visual, use the browser tools (`browser_look` returns the screenshot itself for the model to see).
4. If `open` times out, run `agent-browser --session osinara-reader --engine lightpanda session info --json` once. Retry the same URL once only when the session check shows a startup or runtime transient; otherwise say which site did not answer and move on. The sandbox refuses a command that already timed out unchanged (`AGENT_SANDBOX_RUNNER_REPEAT_WITHOUT_PROGRESS`), so a third attempt is impossible by design.
5. A stuck reader is recovered with `close --all` and a fresh `open` in the same reader session, never with a new session name.
6. A site that shows only a login wall (LinkedIn, most social profiles) stays closed without credentials; say so instead of trying other URLs of the same site.
7. The optional cloud helper below owns one separate session.

## Browserless fallback for blocked public pages

Keep the local browser as the default. When a public page shows a CAPTCHA or anti-bot block after a local attempt, use the optional Browserless helper. This is available only in trusted personal/family sandboxes. It creates an isolated cloud browser with automatic CAPTCHA solving; it never restores local cookies, passwords or profiles. Do not transfer credentials, private files or local browser state to it. Login walls still require the local authorized browser.

First check availability without printing environment variables or credentials:

```bash
node "$HOME/.agents/skills/agent-browser/scripts/browserless.mjs" status
```

If `configured` is false, stop this fallback and explain that Browserless has not been configured. Do not install another browser or ask for a token in the conversation.

Use one command per Bash call, keeping this helper for every cloud action:

```bash
timeout --signal=TERM --kill-after=5s 45s node "$HOME/.agents/skills/agent-browser/scripts/browserless.mjs" open https://example.com
```

```bash
timeout --signal=TERM --kill-after=5s 45s node "$HOME/.agents/skills/agent-browser/scripts/browserless.mjs" snapshot -i -c
```

The helper only reads: it also supports `read`, `screenshot` (use an absolute workspace path), `scroll`, `wait`, `get`, `tab`, `back`, `forward` and `reload`. It refuses `click`, `fill`, `type`, `press` and every other page action (`AGENT_BROWSERLESS_COMMAND_FORBIDDEN`): an action goes through `browser_act`, whose gate asks before a form is sent. It owns `osinara-cloud` and routes CDP through the sandbox egress proxy. Never use `-p browserless`, override its session/profile/CDP flags, or build a provider URL containing the token yourself.

The entire cloud session lasts at most two minutes, including time between commands. CAPTCHA solving may take tens of seconds: use `wait 30000`, then inspect the page again. If it is still solving and the session has enough time left, allow one more `wait 30000` and inspection. A returned screenshot or successful navigation alone does not prove that the CAPTCHA is solved. If still blocked, the session expires, or the provider rejects the request, report that result. Do not loop or automatically reopen an expired session. One cloud attempt per blocked site per user task is enough; further attempts require a new user request. Residential proxies are not enabled by this helper because their traffic consumes the free allowance quickly.

Close promptly after extracting the needed result, even if the task continues in the local browser:

```bash
node "$HOME/.agents/skills/agent-browser/scripts/browserless.mjs" close
```
