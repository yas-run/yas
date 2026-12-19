import { describe, expect, it } from "vitest";
import {
  YAS_TERMINAL_EXIT_KIND_CODE,
  YAS_TERMINAL_EXIT_REASON_UNKNOWN,
  YAS_TERMINAL_LIFECYCLE_EXITED,
  YAS_TERMINAL_LIFECYCLE_RUNNING,
  YAS_TERMINAL_STATE_EXIT_EXTENSION,
  YAS_TERMINAL_STATE_ATTENTION_REVISION_EXTENSION,
  YAS_TERMINAL_STATE_PROGRESS_EXTENSION,
  YAS_TERMINAL_STATE_BADGE_EXTENSION,
  YAS_TERMINAL_STATE_NOTIFICATIONS_EXTENSION,
  encodeTerminalNotificationAction,
  YasWriter,
  decodeTerminalRecord,
  encodeExtensions,
} from "../yas";

const UNKNOWN_STATE_EXTENSION = 0xfffe;

function exitRecord(trailing: readonly number[] = []): Uint8Array {
  return new YasWriter()
    .u8(YAS_TERMINAL_EXIT_KIND_CODE)
    .u8(YAS_TERMINAL_EXIT_REASON_UNKNOWN)
    .u16(0)
    .i32(23)
    .utf8U32("done")
    .bytes(new Uint8Array(trailing))
    .finish();
}

function terminalRecord(
  extensions: readonly {
    tag: number;
    required?: boolean;
    value: Uint8Array;
  }[],
  lifecycle = YAS_TERMINAL_LIFECYCLE_RUNNING,
): Uint8Array {
  return new YasWriter()
    .u64(1n)
    .u8(lifecycle)
    .u8(0)
    .u16(24)
    .u16(80)
    .u32(1)
    .u32(24)
    .bytes(encodeExtensions(extensions))
    .finish();
}

describe("Terminal state records", () => {
  it("consumes and decodes the exit extension", () => {
    const record = terminalRecord(
      [
        {
          tag: YAS_TERMINAL_STATE_EXIT_EXTENSION,
          value: exitRecord(),
        },
      ],
      YAS_TERMINAL_LIFECYCLE_EXITED,
    );

    expect(decodeTerminalRecord(record).exit).toEqual({
      kind: YAS_TERMINAL_EXIT_KIND_CODE,
      code: 23,
      detail: "done",
    });
  });

  it("skips an unknown optional state extension with a nonempty body", () => {
    const value = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const decoded = decodeTerminalRecord(
      terminalRecord([{ tag: UNKNOWN_STATE_EXTENSION, value }]),
    );

    expect(decoded.exit).toBeUndefined();
    expect(decoded.extensions).toEqual([
      { tag: UNKNOWN_STATE_EXTENSION, required: false, value },
    ]);
  });

  it("rejects an unknown required state extension", () => {
    expect(() =>
      decodeTerminalRecord(
        terminalRecord([
          {
            tag: UNKNOWN_STATE_EXTENSION,
            required: true,
            value: new Uint8Array([1]),
          },
        ]),
      ),
    ).toThrow(/unknown required extension/);
  });

  it("rejects trailing bytes in the known exit extension", () => {
    expect(() =>
      decodeTerminalRecord(
        terminalRecord(
          [
            {
              tag: YAS_TERMINAL_STATE_EXIT_EXTENSION,
              value: exitRecord([0xff]),
            },
          ],
          YAS_TERMINAL_LIFECYCLE_EXITED,
        ),
      ),
    ).toThrow(/unconsumed bytes in Terminal exit record/);
  });
});

describe("Terminal indicators", () => {
  it("decodes a bounded catalogue entry with notification buttons", () => {
    const record = decodeTerminalRecord(
      terminalRecord([
        {
          tag: YAS_TERMINAL_STATE_ATTENTION_REVISION_EXTENSION,
          value: new YasWriter().u64(7n).finish(),
        },
        {
          tag: YAS_TERMINAL_STATE_PROGRESS_EXTENSION,
          value: Uint8Array.of(4, 42),
        },
        {
          tag: YAS_TERMINAL_STATE_BADGE_EXTENSION,
          value: new TextEncoder().encode("dev"),
        },
        {
          tag: YAS_TERMINAL_STATE_NOTIFICATIONS_EXTENSION,
          value: new YasWriter()
            .u8(1)
            .u64(9n)
            .u8(1)
            .u8(2)
            .u8(1)
            .utf8U16("Ready")
            .utf8U16("Done")
            .utf8U16("View")
            .finish(),
        },
      ]),
    );
    expect(record.attentionRevision).toBe(7n);
    expect(record.progress).toEqual({ state: "paused", percent: 42 });
    expect(record.badge).toBe("dev");
    expect(record.notifications).toEqual([
      {
        revision: 9n,
        flags: 1,
        urgency: 2,
        title: "Ready",
        body: "Done",
        buttons: ["View"],
      },
    ]);
  });

  it("rejects malformed or oversized terminal state", () => {
    for (const [tag, value] of [
      [YAS_TERMINAL_STATE_ATTENTION_REVISION_EXTENSION, new Uint8Array(8)],
      [YAS_TERMINAL_STATE_PROGRESS_EXTENSION, Uint8Array.of(1, 101)],
      [YAS_TERMINAL_STATE_PROGRESS_EXTENSION, Uint8Array.of(3, 10)],
      [YAS_TERMINAL_STATE_PROGRESS_EXTENSION, Uint8Array.of(0, 0)],
      [YAS_TERMINAL_STATE_BADGE_EXTENSION, new Uint8Array(257)],
      [YAS_TERMINAL_STATE_NOTIFICATIONS_EXTENSION, Uint8Array.of(5)],
    ] as const) {
      expect(() =>
        decodeTerminalRecord(terminalRecord([{ tag, value }])),
      ).toThrow();
    }
    expect(() => encodeTerminalNotificationAction(1n, 0, 1n, 1)).toThrow();
    expect(() => encodeTerminalNotificationAction(1n, 1, 0n, 0)).toThrow();
    expect(() => encodeTerminalNotificationAction(1n, 1, 1n, 10)).toThrow();
  });
});
