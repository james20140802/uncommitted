import { describe, expect, it } from "vitest";
import {
  buildActivitySummary,
  isActivitySummary,
  RECURRING_THREAD_MAX,
  RECURRING_THREAD_MIN_OCCURRENCES
} from "../src/activity-summary.js";
import type { ActivitySummaryInput } from "../src/activity-summary.js";
import { THREAD_TOP_K, type MemoryThread } from "../src/memory-store.js";

function baseInput(): ActivitySummaryInput {
  return {
    targetDate: "2026-07-15",
    generatedAt: "2026-07-15T10:00:00.000Z",
    gitEvents: [],
    manualNotes: []
  };
}

function thread(overrides: Partial<MemoryThread> = {}): MemoryThread {
  return {
    id: "t",
    firstSeen: "2026-07-10T00:00:00.000Z",
    lastSeen: "2026-07-15T00:00:00.000Z",
    kind: "bug",
    note: "race condition again",
    status: "active",
    decay: 1,
    ...overrides
  };
}

describe("activity-summary memory injection", () => {
  it("injects top-K active threads into existing slots (continuity, not single-day)", () => {
    const summary = buildActivitySummary({
      ...baseInput(),
      memoryThreads: [
        thread(),
        thread({
          id: "j",
          kind: "running-joke",
          note: "the flaky test strikes again"
        })
      ]
    });

    expect(summary.unfinishedThreads).toContain("race condition again");
    expect(summary.possibleJokes).toContain("the flaky test strikes again");
  });

  it("keeps only memory jokeNotes in possibleJokes when uncommitted files exist (UNC-288)", () => {
    const summary = buildActivitySummary({
      ...baseInput(),
      gitEvents: [
        {
          schemaVersion: 1,
          source: "git",
          targetDate: "2026-07-15",
          collectedAt: "2026-07-15T09:00:00.000Z",
          project: { id: "cli", name: "CLI" },
          activity: {
            schemaVersion: 1,
            targetDate: "2026-07-15",
            repository: { rootName: "cli-repo" },
            commits: [],
            totals: { commits: 0, filesChanged: 0, insertions: 0, deletions: 0 },
            dirty: {
              files: [{ path: "src/a.ts", status: "modified" }],
              totals: {
                modified: 1,
                added: 0,
                deleted: 0,
                renamed: 0,
                copied: 0,
                untracked: 0,
                other: 0
              }
            }
          }
        }
      ],
      memoryThreads: [
        thread({ id: "j", kind: "running-joke", note: "the flaky test strikes again" })
      ]
    });

    expect(summary.unfinishedThreads).toContain("1 uncommitted file remains in CLI.");
    expect(summary.possibleJokes).toEqual(["the flaky test strikes again"]);
  });

  it("routes win-kind threads into possibleJokes alongside running-joke", () => {
    const summary = buildActivitySummary({
      ...baseInput(),
      memoryThreads: [thread({ id: "w", kind: "win", note: "shipped the export flow" })]
    });

    expect(summary.possibleJokes).toContain("shipped the export flow");
    expect(summary.unfinishedThreads).not.toContain("shipped the export flow");
  });

  it("excludes expired threads and caps injection at THREAD_TOP_K by recencyDecay", () => {
    const expired = thread({
      id: "expired",
      note: "long stale thread",
      status: "expired"
    });
    // 10 active threads with a range of lastSeen so ranking is unambiguous;
    // only the 5 most recent (by recencyDecay against generatedAt) should be
    // injected into unfinishedThreads.
    const activeThreads = Array.from({ length: 10 }, (_, index) =>
      thread({
        id: `active-${index}`,
        note: `thread number ${index}`,
        lastSeen: `2026-07-${String(15 - index).padStart(2, "0")}T00:00:00.000Z`
      })
    );

    const summary = buildActivitySummary({
      ...baseInput(),
      memoryThreads: [expired, ...activeThreads]
    });

    expect(summary.unfinishedThreads).not.toContain("long stale thread");
    for (let index = 0; index < 5; index += 1) {
      expect(summary.unfinishedThreads).toContain(`thread number ${index}`);
    }
    for (let index = 5; index < 10; index += 1) {
      expect(summary.unfinishedThreads).not.toContain(`thread number ${index}`);
    }
  });

  it("always injects core facts, prepended to unfinishedThreads", () => {
    const summary = buildActivitySummary({
      ...baseInput(),
      coreFacts: ["prefers TDD", "hates flaky tests"]
    });

    expect(summary.unfinishedThreads[0]).toBe("prefers TDD");
    expect(summary.unfinishedThreads[1]).toBe("hates flaky tests");
  });

  it("accumulates core facts ahead of both single-day and memory-thread entries", () => {
    const summary = buildActivitySummary({
      ...baseInput(),
      coreFacts: ["prefers TDD"],
      memoryThreads: [thread({ note: "an ongoing bug" })]
    });

    expect(summary.unfinishedThreads[0]).toBe("prefers TDD");
    expect(summary.unfinishedThreads).toContain("an ongoing bug");
  });

  it("omitting memory fields keeps single-day behavior unchanged", () => {
    const withFields = buildActivitySummary(baseInput());
    const withoutFieldsAgain = buildActivitySummary(baseInput());

    expect(Array.isArray(withFields.unfinishedThreads)).toBe(true);
    expect(withFields).toEqual(withoutFieldsAgain);
  });
});

describe("recurringThreads (UNC-275 / T3)", () => {
  it("exposes occurrenceCount and lastSeenDate for repeating threads (AC1)", () => {
    const summary = buildActivitySummary({
      ...baseInput(),
      memoryThreads: [
        thread({
          id: "bug:flaky",
          note: "flaky timeout again",
          occurrenceCount: 3,
          lastSeen: "2026-07-15T08:00:00.000Z"
        })
      ]
    });

    expect(summary.recurringThreads).toEqual([
      {
        note: "flaky timeout again",
        occurrenceCount: 3,
        lastSeenDate: "2026-07-15"
      }
    ]);
  });

  it("returns no recurring threads when nothing has occurred more than once (AC2 판정 기준)", () => {
    const summary = buildActivitySummary({
      ...baseInput(),
      memoryThreads: [
        thread({ id: "a", note: "one-off thing", occurrenceCount: 1 }),
        thread({ id: "b", note: "another one-off", occurrenceCount: 1 })
      ]
    });

    expect(summary.recurringThreads ?? []).toEqual([]);
  });

  it("treats a thread with no occurrenceCount as non-recurring", () => {
    const summary = buildActivitySummary({
      ...baseInput(),
      memoryThreads: [thread({ id: "legacy", note: "legacy thread" })]
    });

    expect(summary.recurringThreads ?? []).toEqual([]);
  });

  it("caps recurring threads at 2", () => {
    const summary = buildActivitySummary({
      ...baseInput(),
      memoryThreads: [
        thread({ id: "r1", note: "r1", occurrenceCount: 5, lastSeen: "2026-07-15T00:00:00.000Z" }),
        thread({ id: "r2", note: "r2", occurrenceCount: 4, lastSeen: "2026-07-14T00:00:00.000Z" }),
        thread({ id: "r3", note: "r3", occurrenceCount: 3, lastSeen: "2026-07-13T00:00:00.000Z" })
      ]
    });

    expect(summary.recurringThreads).toHaveLength(2);
    expect(summary.recurringThreads?.map((t) => t.note)).toEqual(["r1", "r2"]);
  });

  it("never surfaces a high-count thread that fell outside the recency top-K (랭킹 제약, 결정 ④)", () => {
    // top-K = 5. recencyDecay 순으로 앞선 5개는 모두 비반복(count 1)이고,
    // 6번째로 밀려난 스레드만 카운트가 높다 → recurringThreads는 비어야 한다.
    const recentNonRecurring = Array.from({ length: 5 }, (_, index) =>
      thread({
        id: `recent-${index}`,
        note: `recent ${index}`,
        occurrenceCount: 1,
        lastSeen: `2026-07-${String(15 - index).padStart(2, "0")}T00:00:00.000Z`
      })
    );
    const staleButFrequent = thread({
      id: "stale",
      note: "stale but frequent",
      occurrenceCount: 9,
      lastSeen: "2026-07-05T00:00:00.000Z"
    });

    const summary = buildActivitySummary({
      ...baseInput(),
      memoryThreads: [...recentNonRecurring, staleButFrequent]
    });

    expect(summary.recurringThreads ?? []).toEqual([]);
    expect(summary.unfinishedThreads).not.toContain("stale but frequent");
  });

  it("stamps schemaVersion 2 on newly built summaries", () => {
    const summary = buildActivitySummary(baseInput());

    expect(summary.schemaVersion).toBe(2);
  });

  it("still accepts a stored v1 activity-summary.json through the guard (하위 호환)", () => {
    const v1 = {
      ...buildActivitySummary(baseInput()),
      schemaVersion: 1
    };
    delete (v1 as { recurringThreads?: unknown }).recurringThreads;

    expect(isActivitySummary(v1)).toBe(true);
  });
});

describe("activity-summary memory noise filter (UNC-302)", () => {
  it("hides noise threads before top-K so recurringThreads fills with real threads", () => {
    const noiseNotes = [
      "# AGENTS.md instructions for /repo",
      "exec",
      "ToolSearch",
      "exec: 6th time",
      "mcp__linear-sangchu__get_issue",
      "Bash"
    ];
    expect(noiseNotes.length).toBeGreaterThanOrEqual(THREAD_TOP_K);

    const noise = noiseNotes.map((note, index) =>
      thread({
        id: `noise-${index}`,
        note,
        kind: index % 2 === 0 ? "running-joke" : "bug",
        lastSeen: "2026-07-15T00:00:00.000Z",
        occurrenceCount: RECURRING_THREAD_MIN_OCCURRENCES + 5
      })
    );
    const realNotes = ["exec 버그", "scheduler flake", "export flow rewrite"];
    const real = realNotes.map((note, index) =>
      thread({
        id: `real-${index}`,
        note,
        lastSeen: `2026-07-${String(10 - index).padStart(2, "0")}T00:00:00.000Z`,
        occurrenceCount: RECURRING_THREAD_MIN_OCCURRENCES
      })
    );

    const summary = buildActivitySummary({
      ...baseInput(),
      memoryThreads: [...noise, ...real]
    });

    expect(summary.recurringThreads).toHaveLength(RECURRING_THREAD_MAX);
    for (const entry of summary.recurringThreads ?? []) {
      expect(realNotes).toContain(entry.note);
    }
    for (const note of noiseNotes) {
      expect(summary.unfinishedThreads).not.toContain(note);
      expect(summary.possibleJokes).not.toContain(note);
    }
    expect(summary.unfinishedThreads).toContain("exec 버그");
  });
});

describe("recurringThreads on a past targetDate (UNC-311)", () => {
  // 재현 데이터 모양: 2026-10-24를 2026-11-12에 다시 생성. 저장 스레드는 그 뒤
  // 2026-11-06까지 등장해 누적 7회가 됐다.
  function backfillInput(): ActivitySummaryInput {
    return {
      targetDate: "2026-10-24",
      generatedAt: "2026-11-12T07:00:00.000Z",
      gitEvents: [],
      manualNotes: []
    };
  }

  const seenAfterTarget = thread({
    id: "bug:later",
    note: "kept happening after the target date",
    firstSeen: "2026-10-20T10:00:00.000Z",
    lastSeen: "2026-11-06T10:00:00.000Z",
    occurrenceCount: 7
  });

  it("drops a recurring thread whose lastSeenDate is after the target date", () => {
    const summary = buildActivitySummary({
      ...backfillInput(),
      memoryThreads: [seenAfterTarget]
    });

    expect(summary.recurringThreads ?? []).toEqual([]);
  });

  it("never carries an occurrenceCount that includes appearances after the target date", () => {
    const summary = buildActivitySummary({
      ...backfillInput(),
      memoryThreads: [seenAfterTarget]
    });

    expect(
      (summary.recurringThreads ?? []).some((entry) => entry.occurrenceCount === 7)
    ).toBe(false);
    // 주제는 평탄화 슬롯에 남는다 — 숫자 사실만 빠진다.
    expect(summary.unfinishedThreads).toContain("kept happening after the target date");
  });

  it("drops a recurring thread first seen after the target date", () => {
    const summary = buildActivitySummary({
      ...backfillInput(),
      memoryThreads: [
        thread({
          id: "bug:new",
          note: "did not exist yet",
          firstSeen: "2026-10-30T10:00:00.000Z",
          lastSeen: "2026-11-05T10:00:00.000Z",
          occurrenceCount: 3
        })
      ]
    });

    expect(summary.recurringThreads ?? []).toEqual([]);
  });

  it("keeps a recurring thread whose last appearance is on or before the target date", () => {
    const summary = buildActivitySummary({
      ...backfillInput(),
      memoryThreads: [
        seenAfterTarget,
        thread({
          id: "bug:before",
          note: "settled before the target date",
          firstSeen: "2026-10-18T10:00:00.000Z",
          lastSeen: "2026-10-24T10:00:00.000Z",
          occurrenceCount: 4
        })
      ]
    });

    expect(summary.recurringThreads).toEqual([
      {
        note: "settled before the target date",
        occurrenceCount: 4,
        lastSeenDate: "2026-10-24"
      }
    ]);
  });

  it("leaves generate-today recurring threads unchanged (regression)", () => {
    const summary = buildActivitySummary({
      ...baseInput(),
      memoryThreads: [
        thread({ id: "r1", note: "r1", occurrenceCount: 5, lastSeen: "2026-07-15T09:00:00.000Z" }),
        thread({ id: "r2", note: "r2", occurrenceCount: 2, lastSeen: "2026-07-14T00:00:00.000Z" })
      ]
    });

    expect(summary.recurringThreads).toEqual([
      { note: "r1", occurrenceCount: 5, lastSeenDate: "2026-07-15" },
      { note: "r2", occurrenceCount: 2, lastSeenDate: "2026-07-14" }
    ]);
  });
});
