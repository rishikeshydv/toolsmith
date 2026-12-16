"""Models in the shape of an agent package: a Pydantic model per tool input."""

from __future__ import annotations

from pydantic import BaseModel, Field


class ReportDatasetFilter(BaseModel):
    """One filter over the dataset."""

    field: str
    value: str


class AggregateReportInput(BaseModel):
    """Grouped aggregation request over the dataset."""

    group_by: list[str] = Field(default_factory=list)
    metrics: list[str] = Field(default_factory=list)
    filters: list[ReportDatasetFilter] = Field(default_factory=list)
    limit: int = 50
