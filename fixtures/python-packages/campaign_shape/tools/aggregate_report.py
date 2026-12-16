"""A tool that needs the agent's own runtime (context, repository, session)."""

from __future__ import annotations

from penguiflow.catalog import tool
from penguiflow.planner import ToolContext

from ..models import AggregateReportInput


@tool(desc="Aggregates report metrics grouped by dimensions", tags=["planner"])
async def aggregate_report(args: AggregateReportInput, ctx: ToolContext) -> dict:
    repo = await ctx.repository()
    return await repo.aggregate(group_by=args.group_by, limit=args.limit)
