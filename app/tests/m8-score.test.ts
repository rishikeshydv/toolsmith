import { describe, expect, test } from "vitest";
import { scoreServer, type ScoreInput } from "../src/shared/security-score";
import { toolDefinitionSchema } from "../src/shared/tool-definition";

// M8-T8: the secure-channel and credential checks cover tools that live in an
// upstream MCP server.

const mcpTool = (upstreamUrl: string, extra: Record<string, unknown> = {}) =>
  toolDefinitionSchema.parse({
    name: "lookup",
    description: "Looks something up in the upstream.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", maxLength: 40 } },
      required: ["id"],
    },
    executionType: "mcp",
    authRef: null,
    source: { kind: "mcp", upstreamUrl, upstreamTool: "lookup" },
    ...extra,
  });

const input = (...tools: ReturnType<typeof mcpTool>[]): ScoreInput => ({
  tools,
  files: [],
  requirements: [],
  accessKeys: [],
  now: new Date("2026-12-16T00:00:00Z"),
});

describe("M8-T8 the score covers mcp tools", () => {
  test("test_M8_T8_a_tool_over_https_scores_clean", () => {
    const s = scoreServer(input(mcpTool("https://tools.example.com/mcp")));
    expect(s.score).toBe(100);
    expect(s.findings).toEqual([]);
  });

  test("test_M8_T8_plain_http_to_another_host_loses_points_and_https_restores_them", () => {
    const bad = scoreServer(input(mcpTool("http://tools.example.com/mcp")));
    expect(bad.score).toBeLessThan(100);
    const finding = bad.findings.find(
      (f) => f.checkId === "external-service-authentication",
    );
    expect(finding).toBeTruthy();
    expect(finding!.message).toContain("plain http");
    expect(finding!.fix).toContain("https");
    const fixed = scoreServer(input(mcpTool("https://tools.example.com/mcp")));
    expect(fixed.score).toBe(100);
  });

  test("test_M8_T8_plain_http_that_carries_a_credential_says_so", () => {
    const s = scoreServer(
      input(mcpTool("http://tools.example.com/mcp", { authRef: "secret:up" })),
    );
    const finding = s.findings.find(
      (f) => f.checkId === "external-service-authentication",
    );
    expect(finding!.message).toContain("sends its credential over plain http");
  });

  test("test_M8_T8_a_local_upstream_over_http_is_not_a_finding", () => {
    for (const address of [
      "http://localhost:8000/mcp",
      "http://127.0.0.1:8000/mcp",
      "http://app.localhost/mcp",
    ]) {
      expect(scoreServer(input(mcpTool(address))).findings).toEqual([]);
    }
  });

  test("test_M8_T8_the_finding_links_to_its_checklist_item", () => {
    const s = scoreServer(input(mcpTool("http://tools.example.com/mcp")));
    const finding = s.findings.find(
      (f) => f.checkId === "external-service-authentication",
    )!;
    expect(finding.item).toBe("External Service Authentication");
    expect(finding.url).toContain("github.com/slowmist/MCP-Security-Checklist");
  });

  test("test_M8_T8_an_upstream_input_that_looks_like_a_credential_is_still_found", () => {
    const s = scoreServer(
      input(
        mcpTool("https://tools.example.com/mcp", {
          inputSchema: {
            type: "object",
            properties: { api_key: { type: "string", maxLength: 40 } },
          },
        }),
      ),
    );
    expect(
      s.findings.some((f) => f.checkId === "sensitive-data-identification"),
    ).toBe(true);
  });

  test("test_M8_verify_a_host_that_only_starts_with_127_is_not_loopback", () => {
    for (const host of ["127.attacker.com", "127.0.0.1.evil.example"]) {
      const s = scoreServer(
        input(mcpTool(`http://${host}/mcp`, { authRef: "secret:up" })),
      );
      expect(
        s.findings.some((f) => f.checkId === "external-service-authentication"),
      ).toBe(true);
    }
    for (const host of ["127.0.0.1", "127.1.2.3", "localhost", "[::1]"]) {
      const s = scoreServer(input(mcpTool(`http://${host}:8080/mcp`)));
      expect(s.findings).toEqual([]);
    }
  });
});
