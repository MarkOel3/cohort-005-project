import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { MAX_NOTE_LENGTH, saveNoteSchema } from "~/lib/notes";
import { parseFormData } from "~/lib/validation";
import { fakeNotifications } from "./notifications.fake.server";
import { approveRefundRequest, raiseRefundRequest } from "./refunds.server";
import {
  getBookmark,
  getNote,
  isLessonInCourse,
  listBookmarks,
  listNotes,
  saveNote,
  toggleBookmark,
} from "./bookmarks-and-notes.server";

const EARLIER = new Date(2026, 9, 6, 12, 0, 0);
const LATER = new Date(2026, 9, 7, 12, 0, 0);

let db: ReturnType<typeof createTestDb>;
let base: ReturnType<typeof seedBaseData>;
let lessonA: number;
let lessonB: number;

beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);

  const module = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title: "Basics", position: 1 })
    .returning()
    .get();
  const addLesson = (title: string, position: number) =>
    db
      .insert(schema.lessons)
      .values({ moduleId: module.id, title, position })
      .returning()
      .get().id;
  lessonA = addLesson("Lesson A", 1);
  lessonB = addLesson("Lesson B", 2);
});

describe("isLessonInCourse", () => {
  it("accepts a lesson of the course", () => {
    expect(isLessonInCourse(db, lessonA, base.course.id)).toBe(true);
  });

  it("refuses another course's lesson and a lesson that does not exist", () => {
    expect(isLessonInCourse(db, lessonA, base.course.id + 1)).toBe(false);
    expect(isLessonInCourse(db, 9999, base.course.id)).toBe(false);
  });
});

describe("Bookmarks", () => {
  it("toggles on, then off", () => {
    expect(toggleBookmark(db, base.user.id, lessonA, EARLIER)).toBe(true);
    expect(getBookmark(db, base.user.id, lessonA)).toBeDefined();

    expect(toggleBookmark(db, base.user.id, lessonA, LATER)).toBe(false);
    expect(getBookmark(db, base.user.id, lessonA)).toBeUndefined();
  });

  it("lists only the Student's own, newest first", () => {
    toggleBookmark(db, base.user.id, lessonA, EARLIER);
    toggleBookmark(db, base.user.id, lessonB, LATER);
    toggleBookmark(db, base.instructor.id, lessonA, LATER);

    const listed = listBookmarks(db, base.user.id);
    expect(listed.map((b) => b.lessonId)).toEqual([lessonB, lessonA]);
    expect(listed[0]).toMatchObject({
      lessonTitle: "Lesson B",
      moduleTitle: "Basics",
      courseTitle: "Test Course",
      courseSlug: "test-course",
    });
  });
});

describe("Notes", () => {
  it("keeps one Note per Lesson, holding the latest body", () => {
    saveNote(db, base.user.id, lessonA, "first", EARLIER);
    saveNote(db, base.user.id, lessonA, "second", LATER);

    expect(db.select().from(schema.notes).all()).toHaveLength(1);
    expect(getNote(db, base.user.id, lessonA)).toMatchObject({
      body: "second",
      createdAt: EARLIER.toISOString(),
      updatedAt: LATER.toISOString(),
    });
  });

  it("deletes only that Student's Note on that Lesson when saved empty", () => {
    saveNote(db, base.user.id, lessonA, "mine", EARLIER);
    saveNote(db, base.user.id, lessonB, "mine too", EARLIER);
    saveNote(db, base.instructor.id, lessonA, "theirs", EARLIER);

    saveNote(db, base.user.id, lessonA, "", LATER);

    expect(getNote(db, base.user.id, lessonA)).toBeUndefined();
    expect(getNote(db, base.user.id, lessonB)?.body).toBe("mine too");
    expect(getNote(db, base.instructor.id, lessonA)?.body).toBe("theirs");
  });

  it("lists only the Student's own, last edited first", () => {
    saveNote(db, base.user.id, lessonB, "b", EARLIER);
    saveNote(db, base.user.id, lessonA, "a", EARLIER);
    saveNote(db, base.user.id, lessonB, "b, edited", LATER);
    saveNote(db, base.instructor.id, lessonA, "private", LATER);

    const listed = listNotes(db, base.user.id);
    expect(listed.map((n) => n.body)).toEqual(["b, edited", "a"]);
    expect(listed[0]).toMatchObject({
      lessonId: lessonB,
      lessonTitle: "Lesson B",
      courseTitle: "Test Course",
      courseSlug: "test-course",
    });
  });
});

describe("a submitted Note body", () => {
  function submit(body: string) {
    const formData = new FormData();
    formData.set("intent", "save-note");
    formData.set("body", body);
    return parseFormData(formData, saveNoteSchema);
  }

  it("is accepted, trimmed, at exactly 2,000 characters", () => {
    const body = "a".repeat(MAX_NOTE_LENGTH);
    expect(submit(`  ${body}\n`)).toMatchObject({
      success: true,
      data: { body },
    });
  });

  it("is refused with a message over 2,000 characters", () => {
    expect(submit("a".repeat(2001))).toEqual({
      success: false,
      errors: { body: "A note must be 2,000 characters or fewer." },
    });
  });

  it("counts a browser's CRLF line break as one character", () => {
    expect(submit(`${"a".repeat(1998)}\r\nb`).success).toBe(true);
  });
});

describe("one per Student per Lesson", () => {
  it("is enforced by the database", () => {
    const row = { userId: base.user.id, lessonId: lessonA };
    db.insert(schema.bookmarks).values(row).run();
    db.insert(schema.notes)
      .values({ ...row, body: "one" })
      .run();

    expect(() => db.insert(schema.bookmarks).values(row).run()).toThrow();
    expect(() =>
      db
        .insert(schema.notes)
        .values({ ...row, body: "two" })
        .run()
    ).toThrow();
  });
});

describe("approving a Refund Request", () => {
  it("keeps the Student's Bookmarks and Notes", async () => {
    const notifications = fakeNotifications();
    const admin = db
      .insert(schema.users)
      .values({
        name: "Pat Admin",
        email: "pat@example.com",
        role: schema.UserRole.Admin,
      })
      .returning()
      .get();
    const purchase = db
      .insert(schema.purchases)
      .values({
        userId: base.user.id,
        courseId: base.course.id,
        amountPaid: 7900,
        createdAt: EARLIER.toISOString(),
      })
      .returning()
      .get();
    db.insert(schema.enrollments)
      .values({ userId: base.user.id, courseId: base.course.id })
      .run();
    toggleBookmark(db, base.user.id, lessonA, EARLIER);
    saveNote(db, base.user.id, lessonA, "keep me", EARLIER);

    const raised = await raiseRefundRequest(
      db,
      purchase.id,
      base.user.id,
      "It was not what I expected.",
      LATER,
      notifications
    );
    if (!raised.ok) throw new Error(raised.error);
    const approved = await approveRefundRequest(
      db,
      raised.refundRequestId,
      admin.id,
      null,
      LATER,
      notifications
    );

    expect(approved.ok).toBe(true);
    expect(db.select().from(schema.enrollments).all()).toHaveLength(0);
    expect(listBookmarks(db, base.user.id)).toHaveLength(1);
    expect(listNotes(db, base.user.id).map((n) => n.body)).toEqual(["keep me"]);
  });
});
