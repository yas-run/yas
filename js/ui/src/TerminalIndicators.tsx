import { Show } from "solid-js";
import type { YasSession, YasTerminalProgress } from "@yas-run/core";
import { t } from "./i18n";
import type { Theme } from "./theme";

/** The bottom two pixels belong to chrome. Never resize the grid or intercept input. */
export function TerminalProgress(props: {
  progress?: YasTerminalProgress;
  theme: Theme;
}) {
  return (
    <Show when={props.progress}>
      {(progress) => {
        const color = () =>
          progress().state === "error"
            ? props.theme.errorText
            : progress().state === "paused"
              ? props.theme.warning
              : props.theme.accent;
        const indefinite = () => progress().state === "indeterminate";
        return (
          <span
            role="progressbar"
            aria-label={t("terminal.progress." + progress().state)}
            aria-valuenow={indefinite() ? undefined : progress().percent}
            data-yas-progress={progress().state}
            style={{
              position: "absolute",
              bottom: 0,
              left: 0,
              right: 0,
              height: "2px",
              "pointer-events": "none",
              "z-index": 2,
              opacity: 0.85,
              background: props.theme.subtleBorder,
            }}
          >
            <span
              style={{
                display: "block",
                height: "100%",
                width: indefinite() ? "100%" : progress().percent + "%",
                background: indefinite()
                  ? "repeating-linear-gradient(110deg, " +
                    color() +
                    " 0 5px, transparent 5px 9px)"
                  : color(),
              }}
            />
          </span>
        );
      }}
    </Show>
  );
}

export function TerminalBadge(props: {
  session?: YasSession | null;
  theme: Theme;
}) {
  return (
    <Show when={props.session?.badge}>
      {(badge) => (
        <bdi
          data-yas-terminal-badge=""
          title={badge()}
          style={{
            "font-size": "0.9em",
            "font-weight": "normal",
            color: props.theme.dimFg,
            display: "inline-block",
            "max-width": "14em",
            overflow: "hidden",
            "white-space": "nowrap",
            "text-overflow": "ellipsis",
            "vertical-align": "middle",
            padding: "0 0.4em",
            background: props.theme.subtleBorder,
            "border-radius": "3px",
          }}
        >
          {badge()}
        </bdi>
      )}
    </Show>
  );
}
