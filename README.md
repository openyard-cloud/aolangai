# aolangai

[![OpenYard code check](https://openyard.cloud/badge/aolangai.svg)](https://openyard.cloud/p/aolangai#check)

**See the quota of all your Claude accounts in one window, and hand work to the one with the most left.** A macOS app and a command for people with more than one Claude subscription account on one Mac.

[Website and demo](https://aolangai.openyard.cloud) · [Reference](docs/reference.md) · [Privacy](docs/reference.md#privacy) · Part of [OpenYard](https://openyard.cloud)

![The aolangai window with sample data: the Cursor, Gateway, Gemini, Side project, Work and Personal accounts, each with quota bars (Cursor three monthly usage rows, Gateway a weekly and a monthly budget in dollars, Gemini a weekly bar only); Cursor, Gateway and Gemini list one finished run each, Side project and Work list recent delegated runs, each marked with the account and session that asked for it, Personal has none yet and is over its reserve; the folded Outside the lanes line at the bottom](docs/screenshots/overview.png)

- **One window for every account.** Quota bars and the Claude Code sessions open on your Mac, in the app and in the menu bar.
- **Another account when one runs out.** **Open Terminal** starts Claude Code (or `agy` on the Gemini account, `agent` on the Cursor account, `claude` pointed at the gateway on the API gateway account) on the account you pick.
- **Gemini too.** A Gemini account (through Google's Antigravity CLI, `agy`) shows its weekly quota on a lane, and takes work only when you name it: "give this to Gemini". It is never chosen automatically.
- **Cursor too.** A Cursor account (through Cursor CLI, `agent`) shows its monthly usage on a lane, and takes work only when you name it: "give this to Cursor". It is never chosen automatically.
- **An API gateway too.** An API gateway account runs Claude Code against an Anthropic-compatible gateway (LiteLLM) with a key you save in the macOS Keychain. Its lane shows the key's weekly and monthly budgets in dollars, and it takes work only when you name it: "give this to the gateway". It is never chosen automatically.
- **Delegate.** Tell Claude to "delegate this to a subagent", and the `aolangai` command runs the work on the account with the most quota left, so it stops draining the one you are using. If that account hits its limit mid-task, or Claude stops letting it use its plan (a failed payment, a plan back to free), the task moves to the next account by itself.

aolangai is an independent open-source project. It is not affiliated with or endorsed by Anthropic.

## Read this first

- Splitting load across several Claude subscription accounts is a gray area under Anthropic's terms, and you carry the risk.
- There are second-hand reports (February 2026) that Anthropic does not allow subscription logins in third-party tools, and that people using several accounts were locked out. These reports are not verified first-hand.
- Read Anthropic's current Consumer Terms before you rely on this tool or share it.

aolangai never logs in for you, never reads or stores a login token, and the only `claude` (and `agy`, `agent`) it runs is the one you installed. The key of an API gateway account is kept only in the macOS Keychain and goes only to the worker's environment, to the shell line that **Open Terminal** types (it reads the key from the Keychain when the shell runs it) and to that gateway's own `/key/info` and `/v1/models` calls; **Delete** on the account removes it. Nothing else leaves your Mac through aolangai: [what it reads on your Mac](docs/reference.md#privacy).

## Install

You need a Mac with Apple silicon, Claude Code (`claude`) logged in to at least one account, `git`, and Node 22.13 or newer (only to build). For a Gemini account you also need the Antigravity CLI (`agy`) logged in to your Google account. For a Cursor account you need Cursor CLI (`agent`) logged in to your Cursor account. For an API gateway account you need the address of an Anthropic-compatible gateway (LiteLLM), one of its models and a key for it; Claude Code (`claude`) does the work.

```sh
git clone https://github.com/openyard-cloud/aolangai.git
cd aolangai
npm install
npm run dist
open apps/desktop/release/mac-arm64
```

Drag `aolangai.app` from the folder that opens into Applications, and open it. The app installs the `aolangai` command and the Claude Code skill by itself.

- macOS asks whether aolangai may control Terminal. Allow it: the buttons that open Terminal need it.
- There is no download yet: the app is signed only for the Mac that builds it.
- A `claude` installed with nvm, fnm, volta or asdf is found through your login shell's `PATH`. [Where the app looks, and how to update](docs/reference.md#install-and-setup).

## Set up

A card at the top of the window walks you through these steps.

1. **Add your accounts** in **Settings → Accounts → Add account**. For the account already logged in, choose **default (~/.claude)**. For any other, choose **let the app create its own folder (auto)**, press **Log in**, then **Check** until it says `connected`.
2. **Turn on Accepting work** on each account that should take delegated work. An account starts as **Watch only**: its quota shows, but no work goes to it. Your main account can stay that way.
3. Optional, a Gemini account: **Add account**, choose the provider **Gemini (Antigravity)**, press **Log in** (it opens Terminal running `agy -p /usage`, which logs in if needed and keeps its own login), then **Check**. Turn on **Accepting work**; it still takes work only when named. One Gemini account is supported.
4. Optional, a Cursor account: the same with the provider **Cursor**; **Log in** opens Terminal running `agent login`, which opens your browser. One Cursor account is supported.
5. Optional, an API gateway account: **Add account**, choose the provider **API gateway**, enter the **Base URL** of the gateway (for example `https://llm.example.com`; the field starts empty, enter your gateway's address), the **API key** (`sk-…`, printable ASCII; it goes to the macOS Keychain and is never shown again) and, once the key is saved, a **Model** from the list the gateway gives (or type its name). There is no **Log in**; press **Check** until it says `connected`. Turn on **Accepting work**; it still takes work only when named. One API gateway account is supported.
6. Optional: **Edit** an account to limit it to certain folders, or to change its reserve, the used percentage at which it stops taking work (90 by default; a Gemini, Cursor or API gateway account has none).

## Use

**Delegate from Claude Code.** In a session, say for example "Delegate this to a subagent: add tests for `parse()` in `src/foo.ts`". Claude calls `aolangai`, which sends the work to the account with the lowest used percentage among those accepting work. A session that was open before you installed needs a restart first.

To use Gemini, Cursor or the gateway, say so: "Give this to Gemini", "Give this to Cursor" or "Give this to the API gateway". The skill finds the account marked `(Gemini)`, `(Cursor)` or `(API)` in `aolangai status` and passes its name with `--account`. You can also call the command yourself:

```sh
~/.local/bin/aolangai run "Add tests for parse() in src/foo.ts" --cwd ~/Projects/app --label "add tests"
~/.local/bin/aolangai run "Review the README against the code" --cwd ~/Projects/app --account Gemini
~/.local/bin/aolangai run "List the TODOs in src/" --cwd ~/Projects/app --account Cursor --read-only
~/.local/bin/aolangai run "Summarize the open TODOs in src/" --cwd ~/Projects/app --account Gateway --read-only
~/.local/bin/aolangai status      # accounts and runs in progress
~/.local/bin/aolangai stop --all
```

**In the app.**

- Each run says `from <account> · <session>`: the Claude Code session that delegated it. Click a run to see its prompt, result and steps, **Asked by** with **Switch to**, and **Stop**, **Retry** and **Open in Terminal**.
- **Needs you** collects runs that failed, hit a limit or had a permission denied, and accounts over their reserve.
- **Switch to** brings an open session's Terminal tab or app to the front.
- **×** on a finished run, or **Clear finished** on a lane, hides it from the lane and from Needs you. It stays in the database, and the Map still counts it.
- **Map** (the `Lanes | Map` switch) draws which account's sessions delegated to which in the last 24 hours; click a box or an arrow to see the sessions and their runs.

![The Map with sample data: Work and Personal each hand work to Side project, Personal also hands work to Work; one arrow is red for a failed run, one is dashed for a run in progress](docs/screenshots/map.png)

![Needs you with sample data: a denied permission, a failed run and an account over its reserve](docs/screenshots/needs-you.png)

## Status

- Version 0.1.0. macOS on Apple silicon only. The app and the command are in English.
- Delegating has been used for real from Claude Code in a terminal only. Calling the command from a Code session of Claude desktop has not been verified.
- Not confirmed by a person yet: the Terminal automation of the packaged app (**Log in**, **Open Terminal**, **Open in Terminal**, **Switch to**, session names). The tests cover the scripts it sends, but nobody has watched them work from the packaged app.
- A delegated run cannot ask for approval midway. A command that was not allowed beforehand is refused and recorded.
- Each account has its own `CLAUDE.md`, skills and permission rules. aolangai copies nothing from one account to another.
- Claude subscription accounts, plus one Gemini account through `agy`, one Cursor account through `agent` and one API gateway account (Claude Code against a gateway, key in the Keychain). No other API keys and no Codex yet.
- Gemini: one account only; it takes work only when named, and a task never moves to or from it. What a run out of Gemini quota looks like has not been observed: it is recognised from its words and may show as failed. A command not allowed in `~/.gemini/antigravity-cli/settings.json` (`permissions.allow`) is denied and ends the Gemini run early. Open `agy` sessions are not shown in the lanes. `agy`'s output format is undocumented and may change.
- Cursor: one account only; it takes work only when named, and a task never moves to or from it. Its usage numbers are read from a screen of `agent` (every 15 minutes at most) and stop working if Cursor changes that screen. A run out of credit was not observed: it is recognised from its words and may show as failed. If you turn on on-demand billing in Cursor, runs past your plan cost money (the lane warns). A shell command not in `~/.cursor/cli-config.json` (`permissions.allow`) is refused and the run goes on. Cursor CLI is being renamed Grok Build, and an update may change the command. Open `agent` sessions are not shown in the lanes.
- API gateway: one account only; it takes work only when named, and a task never moves to or from it. Only a LiteLLM-style `/key/info` gives numbers: another gateway shows none. The message of a run past its budget is a guess (it is recognised from its words and may show as failed). Claude Code warns about model names it does not know, and the cost it reports is wrong (Anthropic prices; the lane's dollars come from the gateway). The key is in the worker's environment while it runs. A key can only contain printable ASCII.

[Every known limitation](docs/reference.md#known-limitations).

## More

The [reference](docs/reference.md) has the rest: [the command](docs/reference.md#the-command) and its [exit codes](docs/reference.md#exit-codes), [how an account is chosen](docs/reference.md#how-an-account-is-chosen), [guards and tuning](docs/reference.md#guards-and-tuning-settings--limits), [privacy](docs/reference.md#privacy), [uninstalling](docs/reference.md#uninstall) and [development](docs/reference.md#development).

## Tiếng Việt

aolangai dành cho ai có nhiều account Claude thuê bao trên cùng một máy Mac: xem quota của mọi account và các session Claude Code đang mở trong một cửa sổ, và cho session Claude Code giao việc sang account còn nhiều quota nhất. Account nào hết quota giữa chừng thì việc tự chuyển sang account kế tiếp. Cách cài: chạy các lệnh ở mục Install (cần Node 22.13 trở lên), kéo `aolangai.app` vào Applications, mở app và làm theo thẻ thiết lập. Có thể thêm một account Gemini (qua `agy`, Antigravity CLI), một account Cursor (qua `agent`, Cursor CLI) và một account API gateway (Claude Code chạy qua gateway tương thích Anthropic, key nằm trong Keychain của macOS): các account đó chỉ nhận việc khi bạn gọi đúng tên, không bao giờ được chọn tự động. Giao diện bằng tiếng Anh. Nhớ đọc mục "Read this first" trước khi dùng.

## License

[MIT](LICENSE)
