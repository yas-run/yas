import { describe, expect, it } from "vitest";
import {
  YAS_GOLDEN_VECTORS,
  YAS_GIT_LOG_FOLLOW,
  YAS_GIT_LOG_TOKEN_EXTENSION,
  YAS_GIT_PATCH_FRAGMENT_EXTENSION,
  YAS_GIT_PATCH_TEXT,
  YAS_GIT_RESULT_PATCH_ROW_FRAGMENT,
  YAS_GIT_WATCH_STATUS_IGNORED,
  YAS_GIT_WATCH_STATUS_SELECTION_EXTENSION,
  YAS_GIT_WATCH_STATUS_UNTRACKED,
  YasProtocolError,
  decodeGitClose,
  decodeGitClosed,
  decodeGitBlameRecord,
  decodeGitCommitRecord,
  decodeGitContentRecord,
  decodeGitDiffRecord,
  decodeGitDiscoveryRecord,
  decodeGitEntityRecord,
  decodeGitFetch,
  decodeGitFetchResult,
  decodeGitIndexEntryRecord,
  decodeGitObjectId,
  decodeGitObjectRecord,
  decodeGitOpen,
  decodeGitOpenResult,
  decodeGitProgress,
  decodeGitLogPathRecord,
  decodeGitPatchBaseRecord,
  decodeGitPatchFileRecord,
  decodeGitPatchGapRecord,
  decodeGitPatchRowRecord,
  decodeGitPatchRowFragmentRecord,
  decodeGitQueryRecord,
  decodeTypedRecord,
  decodeGitQuery,
  decodeGitQueryCursor,
  decodeGitQueryPage,
  decodeGitQueryState,
  decodeGitReflogRecord,
  decodeGitTreeEntryRecord,
  decodeGitUnwatch,
  decodeGitUnwatchQuery,
  decodeGitWatch,
  decodeGitWatchOptions,
  decodeGitWatchQuery,
  decodeGitWorktreeRecord,
  encodeGitBlameRecord,
  encodeGitClose,
  encodeGitClosed,
  encodeGitCommitRecord,
  encodeGitContentRecord,
  encodeGitDiffRecord,
  encodeGitDiscoveryRecord,
  encodeGitEntityRecord,
  encodeGitFetch,
  encodeGitFetchResult,
  encodeGitIndexEntryRecord,
  encodeGitObjectId,
  encodeGitObjectRecord,
  encodeGitOpen,
  encodeGitOpenResult,
  encodeGitProgress,
  encodeGitLogPathRecord,
  encodeGitPatchBaseRecord,
  encodeGitPatchFileRecord,
  encodeGitPatchGapRecord,
  encodeGitPatchRowRecord,
  encodeGitPatchRowFragmentRecord,
  encodeGitQueryRecord,
  encodeGitQuery,
  encodeGitQueryCursor,
  encodeGitQueryPage,
  encodeGitQueryState,
  encodeGitReflogRecord,
  encodeGitTreeEntryRecord,
  encodeGitUnwatch,
  encodeGitUnwatchQuery,
  encodeGitWatch,
  encodeGitWatchOptions,
  encodeGitWatchQuery,
  encodeWatch,
  encodeGitWorktreeRecord,
  decodeExtensions,
  encodeExtensions,
  YasCursor,
} from "../yas";

function bytes(name: string): Uint8Array {
  const hex = YAS_GOLDEN_VECTORS.vectors.find(
    (entry) => entry.name === name,
  )!.hex;
  return Uint8Array.from(hex.match(/../g)!, (byte) =>
    Number.parseInt(byte, 16),
  );
}

const cases: readonly [string, (payload: Uint8Array) => Uint8Array][] = [
  [
    "git.object_id.payload",
    (payload) => encodeGitObjectId(decodeGitObjectId(payload)),
  ],
  ["git.open.payload", (payload) => encodeGitOpen(decodeGitOpen(payload))],
  [
    "git.open_terminal.payload",
    (payload) => encodeGitOpen(decodeGitOpen(payload)),
  ],
  [
    "git.open_result.payload",
    (payload) => encodeGitOpenResult(decodeGitOpenResult(payload)),
  ],
  [
    "git.close.payload",
    (payload) => {
      const value = decodeGitClose(payload);
      return encodeGitClose(value.repositoryHandle, value.extensions);
    },
  ],
  [
    "git.closed.payload",
    (payload) => encodeGitClosed(decodeGitClosed(payload)),
  ],
  [
    "git.watch.payload",
    (payload) => {
      const value = decodeGitWatch(payload);
      return encodeGitWatch(
        value.repositoryHandle,
        value.datasets,
        value.encodedStateWatch,
      );
    },
  ],
  [
    "git.unwatch.payload",
    (payload) => encodeGitUnwatch(decodeGitUnwatch(payload)),
  ],
  [
    "git.watch_options.payload",
    (payload) => {
      const value = decodeGitWatch(payload);
      return encodeGitWatch(
        value.repositoryHandle,
        value.datasets,
        value.encodedStateWatch,
      );
    },
  ],
  ["git.query.payload", (payload) => encodeGitQuery(decodeGitQuery(payload))],
  ...[
    "git.resolve_query.payload",
    "git.merge_base_query.payload",
    "git.log_query.payload",
    "git.tree_query.payload",
    "git.blob_query.payload",
    "git.index_query.payload",
    "git.discover_query.payload",
    "git.blame_query.payload",
    "git.reflog_query.payload",
    "git.worktrees_query.payload",
  ].map(
    (name) =>
      [
        name,
        (payload: Uint8Array) => encodeGitQuery(decodeGitQuery(payload)),
      ] as [string, (payload: Uint8Array) => Uint8Array],
  ),
  [
    "git.patch_query.payload",
    (payload) => encodeGitQuery(decodeGitQuery(payload)),
  ],
  [
    "git.watch_query.payload",
    (payload) => {
      const value = decodeGitWatchQuery(payload);
      return encodeGitWatchQuery(
        value.repositoryHandle,
        value.maxRecords,
        value.body,
        value.encodedStateWatch,
      );
    },
  ],
  [
    "git.unwatch_query.payload",
    (payload) => encodeGitUnwatchQuery(decodeGitUnwatchQuery(payload)),
  ],
  ["git.fetch.payload", (payload) => encodeGitFetch(decodeGitFetch(payload))],
  [
    "git.fetch_result.payload",
    (payload) => encodeGitFetchResult(decodeGitFetchResult(payload)),
  ],
  [
    "git.query_page.payload",
    (payload) => encodeGitQueryPage(decodeGitQueryPage(payload)),
  ],
  [
    "git.commit.payload",
    (payload) => encodeGitCommitRecord(decodeGitCommitRecord(payload)),
  ],
  [
    "git.log_path.payload",
    (payload) => encodeGitLogPathRecord(decodeGitLogPathRecord(payload)),
  ],
  [
    "git.patch_file.payload",
    (payload) => encodeGitPatchFileRecord(decodeGitPatchFileRecord(payload)),
  ],
  [
    "git.patch_row.payload",
    (payload) => encodeGitPatchRowRecord(decodeGitPatchRowRecord(payload)),
  ],
  [
    "git.patch_row_fragment.payload",
    (payload) =>
      encodeGitPatchRowFragmentRecord(decodeGitPatchRowFragmentRecord(payload)),
  ],
  [
    "git.patch_fragment_cursor.payload",
    (payload) => encodeGitQueryCursor(decodeGitQueryCursor(payload)),
  ],
  [
    "git.patch_gap.payload",
    (payload) => encodeGitPatchGapRecord(decodeGitPatchGapRecord(payload)),
  ],
  [
    "git.patch_base.payload",
    (payload) => encodeGitPatchBaseRecord(decodeGitPatchBaseRecord(payload)),
  ],
  [
    "git.query_cursor.payload",
    (payload) => encodeGitQueryCursor(decodeGitQueryCursor(payload)),
  ],
  [
    "git.log_follow_cursor.payload",
    (payload) => encodeGitQueryCursor(decodeGitQueryCursor(payload)),
  ],
  [
    "git.log_token_cursor.payload",
    (payload) => encodeGitQueryCursor(decodeGitQueryCursor(payload)),
  ],
  [
    "git.tree_entry.payload",
    (payload) => encodeGitTreeEntryRecord(decodeGitTreeEntryRecord(payload)),
  ],
  [
    "git.blob_content.payload",
    (payload) =>
      encodeGitContentRecord(decodeGitContentRecord(payload, "blob")),
  ],
  [
    "git.diff_record.payload",
    (payload) => encodeGitDiffRecord(decodeGitDiffRecord(payload)),
  ],
  [
    "git.index_record.payload",
    (payload) => encodeGitIndexEntryRecord(decodeGitIndexEntryRecord(payload)),
  ],
  [
    "git.discovery_record.payload",
    (payload) => encodeGitDiscoveryRecord(decodeGitDiscoveryRecord(payload)),
  ],
  [
    "git.blame_record.payload",
    (payload) => encodeGitBlameRecord(decodeGitBlameRecord(payload)),
  ],
  [
    "git.reflog_record.payload",
    (payload) => encodeGitReflogRecord(decodeGitReflogRecord(payload)),
  ],
  [
    "git.worktree_record.payload",
    (payload) => encodeGitWorktreeRecord(decodeGitWorktreeRecord(payload)),
  ],
  [
    "git.entity.payload",
    (payload) => encodeGitEntityRecord(decodeGitEntityRecord(payload)),
  ],
  [
    "git.object_record.payload",
    (payload) => encodeGitObjectRecord(decodeGitObjectRecord(payload)),
  ],
  ...[
    "git.entity.head.payload",
    "git.entity.ref.payload",
    "git.entity.remote.payload",
    "git.entity.operation.payload",
    "git.entity.status.payload",
    "git.entity.upstream.payload",
    "git.entity.stash.payload",
    "git.entity.worktree_generation.payload",
  ].map(
    (name) =>
      [
        name,
        (payload: Uint8Array) =>
          encodeGitEntityRecord(decodeGitEntityRecord(payload)),
      ] as [string, (payload: Uint8Array) => Uint8Array],
  ),
  [
    "git.progress.payload",
    (payload) => encodeGitProgress(decodeGitProgress(payload)),
  ],
  ...["git.query_state.payload", "git.query_state_error.payload"].map(
    (name) =>
      [
        name,
        (payload: Uint8Array) =>
          encodeGitQueryState(decodeGitQueryState(payload)),
      ] as [string, (payload: Uint8Array) => Uint8Array],
  ),
];

describe("YAS Git v1", () => {
  it("round-trips every normative payload and rejects every truncation", () => {
    for (const [name, roundTrip] of cases) {
      const payload = bytes(name);
      expect(roundTrip(payload), name).toEqual(payload);
      for (
        let end = name.endsWith("_cursor.payload") ? 1 : 0;
        end < payload.length;
        end++
      )
        expect(
          () => roundTrip(payload.subarray(0, end)),
          `${name}@${end}`,
        ).toThrow(YasProtocolError);
    }
  });

  it("rejects MORE without a cursor and reserved page flags", () => {
    const page = encodeGitQueryPage({
      nextCursor: { kind: "start" },
      totalHint: 0n,
      flags: 0,
      delivery: { kind: "inline", records: [] },
      extensions: [],
    });
    for (const flags of [1, 2]) {
      page[2 + 8] = flags; // empty cursor and total hint
      expect(() => decodeGitQueryPage(page)).toThrow(
        "invalid Git query page flags",
      );
    }
  });

  it("marks each row fragment required and nests only the row body", () => {
    const body = bytes("git.patch_row_fragment.payload");
    const fragment = decodeGitPatchRowFragmentRecord(body);
    expect(fragment).toEqual({
      kind: "patch-row-fragment",
      offset: 0n,
      more: true,
      row: decodeGitPatchRowRecord(bytes("git.patch_row.payload")),
    });
    const encoded = encodeGitQueryRecord(fragment);
    expect(decodeTypedRecord(new YasCursor(encoded))).toEqual({
      flags: 1,
      kind: YAS_GIT_RESULT_PATCH_ROW_FRAGMENT,
      body,
    });
    expect(decodeGitQueryRecord(new YasCursor(encoded))).toEqual(fragment);
  });

  it("rejects malformed, empty and overflowing patch row fragments", () => {
    const bytesOfFragment = bytes("git.patch_row_fragment.payload");
    for (const [index, value] of [
      [8, 0],
      [8, 2],
      [9, 1],
    ] as const) {
      const bad = bytesOfFragment.slice();
      bad[index] = value;
      expect(() => decodeGitPatchRowFragmentRecord(bad)).toThrow(
        YasProtocolError,
      );
    }
    const overflow = bytesOfFragment.slice();
    overflow.fill(255, 0, 8);
    expect(() => decodeGitPatchRowFragmentRecord(overflow)).toThrow(
      YasProtocolError,
    );
    const fragment = decodeGitPatchRowFragmentRecord(bytesOfFragment);
    expect(() =>
      encodeGitPatchRowFragmentRecord({
        ...fragment,
        row: {
          ...fragment.row,
          oldText: new Uint8Array(),
          newText: new Uint8Array(),
          oldSpans: [],
          newSpans: [],
        },
      }),
    ).toThrow(YasProtocolError);
    expect(() =>
      encodeGitPatchRowFragmentRecord({
        ...fragment,
        row: { ...fragment.row, oldSpans: [{ start: 7, length: 2 }] },
      }),
    ).toThrow(YasProtocolError);
  });

  it("accepts historical paths only for logs following a path", () => {
    const cursor = decodeGitQueryCursor(bytes("git.log_follow_cursor.payload"));
    if (cursor.kind !== "log-frontier")
      throw new Error("expected a log frontier");
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    expect(
      cursor.followPath?.components.map((part) => decoder.decode(part)),
    ).toEqual(["src", "old.rs"]);
    const query = {
      repositoryHandle: 1n,
      maxRecords: 2,
      initialReceiveCredit: 4096n,
      cursor,
      body: {
        kind: "log",
        flags: YAS_GIT_LOG_FOLLOW,
        spec: encoder.encode("HEAD"),
        tips: [],
        hides: [],
        path: { components: [encoder.encode("new.rs")] },
      },
    } as const;
    expect(decodeGitQuery(encodeGitQuery(query)).cursor).toEqual(cursor);
    for (const body of [
      { ...query.body, flags: 0 },
      { ...query.body, path: undefined },
      { kind: "worktrees" as const },
    ])
      expect(() => encodeGitQuery({ ...query, body })).toThrow(
        YasProtocolError,
      );
    expect(() =>
      encodeGitQueryCursor({ ...cursor, followPath: { components: [] } }),
    ).toThrow(YasProtocolError);
  });

  it("accepts nonzero LOG tokens and optional, empty token offers only on logs", () => {
    const data = bytes("git.log_token_cursor.payload");
    const cursor = decodeGitQueryCursor(data);
    expect(cursor).toEqual({ kind: "log-token", token: 0x0102030405060708n });
    const query = {
      repositoryHandle: 1n,
      maxRecords: 2,
      initialReceiveCredit: 4096n,
      cursor,
      body: {
        kind: "log",
        flags: 0,
        spec: new Uint8Array(),
        tips: [],
        hides: [],
      },
    } as const;
    expect(decodeGitQuery(encodeGitQuery(query)).cursor).toEqual(cursor);
    data.fill(0, 4);
    expect(() => decodeGitQueryCursor(data)).toThrow(YasProtocolError);
    const other = { kind: "worktrees" } as const;
    expect(() => encodeGitQuery({ ...query, body: other })).toThrow(
      YasProtocolError,
    );
    const offer = { tag: YAS_GIT_LOG_TOKEN_EXTENSION, value: new Uint8Array() };
    for (const [body, extension] of [
      [query.body, { ...offer, required: true }],
      [query.body, { ...offer, value: Uint8Array.of(1) }],
      [other, offer],
    ] as const) {
      const extensions = [extension];
      expect(() =>
        encodeGitQuery({
          ...query,
          cursor: { kind: "start" },
          body,
          extensions,
        }),
      ).toThrow(YasProtocolError);
      expect(() =>
        encodeGitWatchQuery(1n, 2, body, encodeWatch({ extensions }, 4096n)),
      ).toThrow(YasProtocolError);
    }
  });

  it("accepts patch cursors only for structured patches", () => {
    const data = bytes("git.patch_fragment_cursor.payload");
    const cursor = decodeGitQueryCursor(data);
    expect(cursor).toMatchObject({
      kind: "patch-fragment",
      position: 3n,
      offset: 16n,
      snapshot: 0xabcdef0123456789n,
    });
    const query = {
      repositoryHandle: 1n,
      maxRecords: 2,
      initialReceiveCredit: 4096n,
      cursor,
      body: {
        kind: "patch",
        flags: 0,
        contextLines: 0,
        renameThreshold: 0,
        maxBytes: 0,
        left: { kind: "index" },
        right: { kind: "worktree" },
      },
    } as const;
    expect(decodeGitQuery(encodeGitQuery(query)).cursor).toEqual(cursor);
    const offer = {
      tag: YAS_GIT_PATCH_FRAGMENT_EXTENSION,
      value: new Uint8Array(),
    };
    for (const [body, extension] of [
      [query.body, { ...offer, required: true }],
      [query.body, { ...offer, value: Uint8Array.of(1) }],
      [{ ...query.body, flags: YAS_GIT_PATCH_TEXT }, offer],
      [{ kind: "worktrees" }, offer],
    ] as const) {
      const extensions = [extension];
      expect(() =>
        encodeGitQuery({
          ...query,
          cursor: { kind: "start" },
          body,
          extensions,
        }),
      ).toThrow(YasProtocolError);
      expect(() =>
        encodeGitWatchQuery(1n, 2, body, encodeWatch({ extensions }, 4096n)),
      ).toThrow(YasProtocolError);
    }
    for (const continuation of [
      cursor,
      {
        kind: "patch" as const,
        path: { components: [Uint8Array.of(97)] },
        position: 0n,
      },
    ]) {
      expect(() =>
        encodeGitQuery({
          ...query,
          cursor: continuation,
          body: { ...query.body, flags: YAS_GIT_PATCH_TEXT },
        }),
      ).toThrow(YasProtocolError);
    }
    expect(() =>
      encodeGitQuery({ ...query, body: { kind: "worktrees" } }),
    ).toThrow(YasProtocolError);
    expect(() => decodeGitQueryCursor(data.subarray(0, -8))).toThrow(
      YasProtocolError,
    );
    data.fill(0, data.length - 16, data.length - 8);
    expect(() => decodeGitQueryCursor(data)).toThrow(YasProtocolError);
  });

  it("decodes status selection from the shared WATCH-options vector", () => {
    const watch = decodeGitWatch(bytes("git.watch_options.payload"));
    const cursor = new YasCursor(watch.encodedStateWatch);
    expect(cursor.u16("State WATCH flags")).toBe(0);
    expect(cursor.u16("State WATCH reserved")).toBe(0);
    expect(cursor.u64("State WATCH credit")).toBe(4096n);
    const extensions = decodeExtensions(cursor, new Set(), "Git WATCH");
    cursor.end("State WATCH");
    const options = decodeGitWatchOptions(extensions);
    expect(options.statusSelection).toBe(YAS_GIT_WATCH_STATUS_UNTRACKED);
    expect(encodeExtensions(encodeGitWatchOptions(options))).toEqual(
      encodeExtensions(extensions),
    );
  });

  it("preserves absent and zero selection and rejects malformed extensions", () => {
    for (const statusSelection of [undefined, 0, 1, 3]) {
      const extensions = encodeGitWatchOptions({ statusSelection });
      expect(decodeGitWatchOptions(extensions).statusSelection).toBe(
        statusSelection,
      );
      expect(extensions.every((extension) => !extension.required)).toBe(true);
      expect(extensions.length === 0).toBe(statusSelection === undefined);
    }
    expect(() =>
      encodeGitWatchOptions({
        statusSelection: YAS_GIT_WATCH_STATUS_IGNORED,
      }),
    ).toThrow("invalid Git status selection");
    for (const value of [[], [0, 0], [2], [4], [255]])
      expect(() =>
        decodeGitWatchOptions([
          {
            tag: YAS_GIT_WATCH_STATUS_SELECTION_EXTENSION,
            required: false,
            value: new Uint8Array(value),
          },
        ]),
      ).toThrow(YasProtocolError);
  });
});
