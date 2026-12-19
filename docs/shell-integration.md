# Shell integration

YAS consumes **OSC 7** working-directory reports from shells running in its
PTYs ([protocol.md § Working directory tracking](protocol.md#working-directory-tracking)):
the server stores the reported cwd in native Terminal state, publishes its
changes to Terminal watchers, and answers correlated Terminal `CWD` queries
from the stored value instead of querying the kernel. Without these reports,
cwd tracking falls back to a per-poll kernel query
against the PTY child, which misses `cd`s in nested shells and costs a syscall
per poll.

The sequence is `ESC ] 7 ; file://<hostname><absolute-path> BEL` with the path
percent-encoded. Reports naming a foreign hostname are ignored by design — a
shell reached over ssh reports the _remote_ machine's path, which is not a
local path.

## fish

Nothing to do. fish 4.x emits OSC 7 natively at every prompt and directory
change (`man fish-terminal-compatibility`). fish 3.1+ emits it from
`__update_cwd_osc` when it recognizes the terminal.

## zsh

Add to `~/.zshrc`:

```zsh
# Report the working directory to the terminal (OSC 7).
_yas_osc7() {
  local url="file://${HOST}"
  local c ch
  for ((i = 1; i <= ${#PWD}; i++)); do
    ch="${PWD[i]}"
    case "$ch" in
      [-A-Za-z0-9_./~]) url+="$ch" ;;
      *) printf -v c '%%%02X' "'$ch"; url+="$c" ;;
    esac
  done
  printf '\e]7;%s\a' "$url"
}
autoload -Uz add-zsh-hook
add-zsh-hook chpwd _yas_osc7
_yas_osc7
```

## bash

Add to `~/.bashrc`:

```bash
# Report the working directory to the terminal (OSC 7).
_yas_osc7() {
  local url="file://${HOSTNAME}" i ch
  for ((i = 0; i < ${#PWD}; i++)); do
    ch="${PWD:i:1}"
    case "$ch" in
      [-A-Za-z0-9_./~]) url+="$ch" ;;
      *) printf -v ch '%%%02X' "'$ch"; url+="$ch" ;;
    esac
  done
  printf '\e]7;%s\a' "$url"
}
PROMPT_COMMAND="_yas_osc7${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
```

Both snippets are also what other OSC 7 consumers (kitty, foot, WezTerm,
Terminal.app) expect, so they are safe to keep in dotfiles used outside yas.

## OSC 133 — command journal

YAS also consumes **OSC 133** semantic-prompt markers (and VS Code's OSC 633
superset) to record each command a shell runs: the command line, when it
started and finished, its exit status, and the region of output that belongs
to it. Agents then ask `yas terminal journal` / `output` / `history --since`
instead of scraping scrollback. Contract:
[design/term-journal.md](design/term-journal.md).

YAS does not inject these hooks itself. Starship, kitty, WezTerm, VS Code,
and oh-my-zsh already emit them when their own integration is on; if any of
those is in the PTY, there is nothing to add. Otherwise:

### fish

Recent fish versions emit [OSC 133 markers](https://github.com/fish-shell/fish-shell/blob/master/doc_src/terminal-compatibility.rst)
natively. Check `status features | string match '*mark-prompt*'` and
`echo $TERM`. With `mark-prompt` on, run a command and check
`yas terminal journal ID` from another terminal. A YAS server started by a
service may pass along a missing or `dumb` terminal type. In that case fish
suppresses the markers. In the affected YAS shell, run
`set -gx TERM xterm-256color` and try another command.

Only install these fallback hooks if your fish lacks native markers.
Running both can duplicate journal entries.

```fish
function __yas_preexec --on-event fish_preexec
    printf '\e]133;C\a'
end
function __yas_postexec --on-event fish_postexec
    printf '\e]133;D;%s\a' $status
end
function __yas_prompt --on-event fish_prompt
    printf '\e]133;A\a'
    printf '\e]133;B\a'
end
```

### zsh

Add to `~/.zshrc`:

```zsh
_yas_precmd() {
  printf '\e]133;D;%s\a' $?
  printf '\e]133;A\a'
}
_yas_preexec() {
  printf '\e]133;C\a'
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd _yas_precmd
add-zsh-hook preexec _yas_preexec
PS1=$'%{\e]133;B\a%}'$PS1
```

### bash

Add to `~/.bashrc`:

```bash
_yas_prompt() {
  local s=$?
  printf '\e]133;D;%s\a' "$s"
  printf '\e]133;A\a'
}
_yas_preexec() {
  [ -n "${COMP_LINE-}" ] && return
  [[ "$BASH_COMMAND" == "$PROMPT_COMMAND" ]] && return
  printf '\e]133;C\a'
}
PROMPT_COMMAND="_yas_prompt${PROMPT_COMMAND:+;}$PROMPT_COMMAND"
PS1='\[\e]133;B\a\]'$PS1
trap '_yas_preexec' DEBUG
```

The first prompt's `D` is dropped (nothing is running yet). A terminal whose
shell emits nothing keeps an empty journal; `yas terminal journal` says so.

## Prompt navigation

In the browser, press **Ctrl+B**, release it, then press **PageUp** to put
the previous prompt at the top of the terminal. **Ctrl+B PageDown** moves
forward and returns to live output after the last scrollable prompt.
**Ctrl+B ?** lists these keys in [keyboard help](screenshots/terminal-prompt-help.png).

YAS uses prompt starts (`OSC 133;A` or `OSC 633;A`) in retained scrollback.
The shortcuts need an enabled journal and a shell that emits those markers.
They leave the command line untouched and do nothing in the alternate screen.
The hooks above also enable `yas terminal journal` and `yas terminal output`.

## Terminal indicators and notifications

Each example writes directly to the terminal. YAS accepts both BEL and ST
as OSC terminators. A BEL terminating an OSC does not ring the bell.

| Shell example                                           | Effect                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------- |
| `printf '\a'`                                           | Mark this background terminal for attention.                        |
| `printf '\033]1337;RequestAttention=once\a'`            | Request attention explicitly. YAS also accepts `yes`.               |
| `printf '\033]1337;RequestAttention=no\a'`              | Withdraw the request.                                               |
| `printf '\033]9;4;1;64\a'`                              | Show a thin progress bar at 64%.                                    |
| `printf '\033]9;4;4\a'`                                 | Pause at the last percentage.                                       |
| `printf '\033]9;4;2\a'`                                 | Mark the current progress as an error.                              |
| `printf '\033]9;4;3\a'`                                 | Show striped indeterminate progress.                                |
| `printf '\033]9;4;0\a'`                                 | Clear progress.                                                     |
| `printf '\033]1337;SetBadgeFormat=ZGV2\a'`              | Show the plain-text badge `dev` (base64). An empty value clears it. |
| `printf '\033]9;Build complete\a'`                      | Send a short notification.                                          |
| `printf '\033]777;notify;Build;Ready for review\a'`     | Send a title and body.                                              |
| `printf '\033]99;i=build:o=unfocused;Build complete\a'` | Notify when unfocused. Reusing the ID replaces the notification.    |
| `printf '\033]99;i=build:p=close;\a'`                   | Close that notification.                                            |

Attention follows the same rule as a Wayland activation request. Each viewer
sees a count, a highlighted preview and an **Asking** label in the switcher
until they focus that terminal or the request is withdrawn. Focus stays put.
Progress appears along the bottom edge of the terminal, preview and switcher
entry. Normal progress takes a percentage from 0 to 100. Error and pause
accept an optional percentage.

![The left pane requests attention at 64% while the focused right pane shows 38%](screenshots/terminal-progress.png)

YAS routes notifications through the browser's existing notification center.
The [kitty OSC 99](https://sw.kovidgoyal.net/kitty/desktop-notifications/)
subset includes multipart title, body and buttons, base64 chunks, urgency,
visibility conditions, expiry, replacement, focus and action reports, close,
and capability and live-ID queries. Only request reports from a program
prepared to read the response from its PTY. YAS keeps four active messages
per terminal, each with up to 8 KiB of text and eight buttons. Badges accept
up to 256 UTF-8 bytes. YAS displays plain text and skips badge interpolation,
notification images and sounds.

![A terminal notification with a Review action](screenshots/terminal-notification.png)
