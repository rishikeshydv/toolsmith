"use client";

import { useEffect, useState } from "react";
import type { SecurityScore } from "@/shared/security-score";

/**
 * Shows a server's security score while it is being built. Pass `refreshKey`
 * (anything that changes when the tools change) to re-read the score then.
 */
export function SecurityScorePanel({
  serverId,
  refreshKey,
}: {
  serverId: string;
  refreshKey: string;
}) {
  const [result, setResult] = useState<SecurityScore | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/v1/servers/${serverId}/security-score`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`status ${response.status}`);
        return (await response.json()) as SecurityScore;
      })
      .then((json) => {
        if (!cancelled) {
          setResult(json);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : "could not load");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [serverId, refreshKey]);

  if (error) {
    return (
      <section aria-label="Security score">
        <h2>Security score</h2>
        <p className="error">Could not load the score ({error}).</p>
      </section>
    );
  }
  if (!result) return null;
  if (result.score === null) {
    return (
      <section aria-label="Security score">
        <h2>Security score</h2>
        <p className="muted">
          Add a tool to get a score. It is checked against the{" "}
          <a href="https://github.com/slowmist/MCP-Security-Checklist">
            SlowMist MCP Security Checklist
          </a>
          .
        </p>
      </section>
    );
  }
  return (
    <section aria-label="Security score">
      <h2>
        Security score:{" "}
        <span
          aria-label={`Score ${result.score} percent, grade ${result.grade}`}
        >
          {result.score}% · {result.grade}
        </span>
      </h2>
      {result.findings.length === 0 ? (
        <p className="muted">
          Nothing to fix among the checks that can be tested automatically.
        </p>
      ) : (
        <ul>
          {result.findings.slice(0, 20).map((f, i) => (
            <li key={`${f.checkId}-${f.where ?? ""}-${i}`}>
              <strong>−{f.points >= 0.1 ? f.points.toFixed(1) : "<0.1"}</strong>{" "}
              {f.message} <em>Fix:</em> {f.fix}{" "}
              <a href={f.url} target="_blank" rel="noreferrer">
                Checklist: {f.item} ({f.priority})
              </a>
            </li>
          ))}
        </ul>
      )}
      {result.findings.length > 20 && (
        <p className="muted">
          and {result.findings.length - 20} more, each worth less.
        </p>
      )}
    </section>
  );
}
