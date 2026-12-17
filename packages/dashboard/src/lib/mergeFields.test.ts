import {
  getMergeFieldOptions,
  insertAtSelection,
  mergeFieldExpression,
} from "./mergeFields";

describe("mergeFieldExpression", () => {
  it("builds a default-guarded user property reference", () => {
    expect(mergeFieldExpression("firstName")).toBe(
      '{{ user.firstName | default: "" }}',
    );
  });

  it("uses bracket access for names that are not identifiers", () => {
    expect(mergeFieldExpression("first name")).toBe(
      "{{ user['first name'] | default: \"\" }}",
    );
    expect(mergeFieldExpression("it's")).toBe(
      "{{ user['it\\'s'] | default: \"\" }}",
    );
  });
});

describe("getMergeFieldOptions", () => {
  it("suggests firstName when no first name property exists", () => {
    expect(getMergeFieldOptions(["email", "id"])).toEqual([
      { name: "firstName", suggested: true },
      { name: "email", suggested: false },
      { name: "id", suggested: false },
    ]);
  });

  it.each(["firstName", "first_name", "FirstName", "first name"])(
    "does not suggest firstName when %p exists",
    (name) => {
      const options = getMergeFieldOptions([name, "email"]);
      expect(options.some((option) => option.suggested)).toBe(false);
      expect(options.map((option) => option.name)).toContain(name);
    },
  );

  it("deduplicates and sorts existing properties", () => {
    expect(
      getMergeFieldOptions(["zeta", "alpha", "zeta", "firstName"]).map(
        (option) => option.name,
      ),
    ).toEqual(["alpha", "firstName", "zeta"]);
  });
});

describe("insertAtSelection", () => {
  it("inserts at the caret", () => {
    expect(
      insertAtSelection({
        value: "Hello !",
        selectionStart: 6,
        selectionEnd: 6,
        insertion: "{{ x }}",
      }),
    ).toEqual({ value: "Hello {{ x }}!", caret: 13 });
  });

  it("replaces the selected range", () => {
    expect(
      insertAtSelection({
        value: "Hi NAME there",
        selectionStart: 3,
        selectionEnd: 7,
        insertion: "{{ n }}",
      }),
    ).toEqual({ value: "Hi {{ n }} there", caret: 10 });
  });

  it("appends when there is no selection information", () => {
    expect(
      insertAtSelection({
        value: "abc",
        selectionStart: null,
        selectionEnd: null,
        insertion: "X",
      }),
    ).toEqual({ value: "abcX", caret: 4 });
  });
});
