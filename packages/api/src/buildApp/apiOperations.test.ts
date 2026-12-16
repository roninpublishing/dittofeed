import {
  API_OPERATION_SCOPES,
  classifyApiOperation,
  requiredApiScopes,
} from "isomorphic-lib/src/apiOperations";
import { MANUAL_SEGMENT_APPEND_HEADER } from "isomorphic-lib/src/constants";

describe("machine API operation policy", () => {
  it.each([
    "/api/publications/tracking-domains",
    "/api/admin/publications/tracking-domains",
  ])(
    "separates hostname status reads from privileged activation at %s",
    (path) => {
      expect(requiredApiScopes("GET", path)).toEqual(["read"]);
      expect(requiredApiScopes("PUT", path)).toEqual(API_OPERATION_SCOPES);
      expect(requiredApiScopes("POST", `${path}/verify`)).toEqual(
        API_OPERATION_SCOPES,
      );
      expect(requiredApiScopes("POST", `${path}/provision`)).toEqual(
        API_OPERATION_SCOPES,
      );
    },
  );
  it.each([
    "/users",
    "/users/count",
    "/deliveries",
    "/deliveries/clicks",
    "/deliveries/opens",
    "/content/templates/render",
  ])("recognizes read-only POST %s independently of method", (path) => {
    expect(
      classifyApiOperation("POST", `/api/admin${path}/?workspaceId=ignored`),
    ).toBe("read");
    expect(requiredApiScopes("POST", `/api/admin${path}`)).toEqual(["read"]);
  });

  it.each([
    ["POST", "/apps/identify"],
    ["POST", "/apps/batch"],
    ["POST", "/content/templates/test"],
    ["POST", "/content/templates/batch-send"],
    ["PUT", "/journeys"],
    ["POST", "/resources/duplicate"],
    ["POST", "/unknown-query"],
  ])("does not reinterpret %s %s as a read", (method, path) => {
    expect(classifyApiOperation(method, `/api/admin${path}`)).toBe("write");
    expect(requiredApiScopes(method, `/api/admin${path}`)).toEqual(["write"]);
  });

  it.each([
    "/publications/infrastructure/accounts/inspect",
    "/publications/infrastructure/connections/inspect",
  ])("requires a non-read grant for persisting inspection %s", (path) => {
    expect(classifyApiOperation("POST", `/api/admin${path}`)).toBe("write");
    expect(requiredApiScopes("POST", `/api/admin${path}`)).toEqual(["write"]);
  });

  describe("manual segment replacement", () => {
    const update = "/api/admin/segments/manual-segment/update";
    const upload = "/api/admin/segments/upload-csv";

    it.each([
      [{}],
      [{ append: false }],
      [{ append: undefined }],
      [{ append: "true" }],
      [null],
      [undefined],
    ])("requires destructive for update body %j", (body) => {
      expect(requiredApiScopes("POST", update, { body })).toEqual([
        "destructive",
      ]);
    });

    it("keeps explicit append updates at write", () => {
      expect(
        requiredApiScopes("POST", update, { body: { append: true } }),
      ).toEqual(["write"]);
    });

    it.each([[undefined], ["false"], ["0"], ["no"], [""]])(
      "requires destructive for CSV append header %j",
      (value) => {
        const headers: Record<string, unknown> = {};
        if (value !== undefined) headers[MANUAL_SEGMENT_APPEND_HEADER] = value;
        expect(requiredApiScopes("POST", upload, { headers })).toEqual([
          "destructive",
        ]);
      },
    );

    it.each(["true", "TRUE", "1", "yes", "append"])(
      "keeps CSV append header %s at write",
      (value) => {
        expect(
          requiredApiScopes("POST", upload, {
            headers: { [MANUAL_SEGMENT_APPEND_HEADER]: value },
          }),
        ).toEqual(["write"]);
      },
    );

    it("leaves static discovery at write without request fields", () => {
      expect(requiredApiScopes("POST", update)).toEqual(["write"]);
      expect(requiredApiScopes("POST", upload)).toEqual(["write"]);
    });
  });

  it.each([
    ["DELETE", "/users"],
    ["DELETE", "/journeys/v2"],
    ["POST", "/segments/manual-segment/clear"],
    ["PUT", "/content/templates/reset"],
    ["PUT", "/broadcasts/archive"],
    ["PUT", "/broadcasts/cancel"],
    ["POST", "/publications/held-mailboxes/release"],
    ["POST", "/publications/held-mailboxes/suppress"],
    ["PUT", "/publications/held-mailboxes/settings"],
  ])("requires an explicit destructive grant for %s %s", (method, path) => {
    expect(classifyApiOperation(method, `/api/admin${path}`)).toBe(
      "destructive",
    );
    expect(requiredApiScopes(method, `/api/admin${path}`)).toEqual([
      "destructive",
    ]);
  });

  it.each([
    "/api/publications/held-mailboxes",
    "/api/publications/held-mailboxes/settings",
  ])("keeps held mailbox reads on the read grant at %s", (path) => {
    expect(requiredApiScopes("GET", path)).toEqual(["read"]);
    expect(requiredApiScopes("GET", `/api/admin${path.slice(4)}`)).toEqual([
      "read",
    ]);
  });

  it("keeps the publisher change history on the read grant", () => {
    expect(requiredApiScopes("GET", "/api/publications/history")).toEqual([
      "read",
    ]);
    expect(requiredApiScopes("GET", "/api/admin/publications/history")).toEqual(
      ["read"],
    );
  });

  it.each([
    "admin-keys",
    "secrets",
    "settings",
    "integrations",
    "permissions",
    "oauth",
  ])("requires full independent authority for %s administration", (root) => {
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      expect(classifyApiOperation(method, `/api/admin/${root}`)).toBe(
        "sensitive",
      );
      expect(requiredApiScopes(method, `/api/admin/${root}`)).toEqual(
        API_OPERATION_SCOPES,
      );
    }
  });

  it("distinguishes raw evidence from public observations without granting unrelated authority", () => {
    expect(
      requiredApiScopes("POST", "/api/admin/deliveries/opens/evidence"),
    ).toEqual(["sensitive"]);
    expect(requiredApiScopes("POST", "/api/admin/deliveries/opens")).toEqual([
      "read",
    ]);
    expect(requiredApiScopes("GET", "/api/admin/openapi.json")).toEqual([
      "read",
    ]);
    expect(requiredApiScopes("GET", "/api/admin/operations")).toEqual(["read"]);
    expect(requiredApiScopes("GET", "/api/settings-not-credentials")).toEqual([
      "read",
    ]);
  });
});
