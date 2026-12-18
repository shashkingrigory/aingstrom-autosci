from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

Identifier = Annotated[str, StringConstraints(pattern=r"^[a-z0-9][a-z0-9-]{0,63}$")]
LongText = Annotated[str, StringConstraints(min_length=1, max_length=25000, strip_whitespace=True)]
Term = Annotated[str, StringConstraints(min_length=1, max_length=12000, strip_whitespace=True)]


class Request(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Entity(Request):
    kind: Literal["concept", "method", "foundation", "person"]
    name: Annotated[str, StringConstraints(min_length=1, max_length=240, strip_whitespace=True)]
    quote: Annotated[str, StringConstraints(min_length=1, max_length=500, strip_whitespace=True)]


class Paper(Request):
    id: Identifier
    title: Term
    url: Annotated[str, StringConstraints(max_length=2000)]
    excerpt: Term
    findings: Term
    trust: Literal["Pass", "Warn"]
    entities: list[Entity] = Field(default_factory=list, max_length=20)

    @model_validator(mode="after")
    def verify_entities(self):
        if any(entity.quote not in self.excerpt for entity in self.entities):
            raise ValueError("Entity quote is outside its source excerpt")
        return self

    @field_validator("url")
    @classmethod
    def https_source(cls, value):
        url = urlsplit(value)
        if url.scheme != "https" or not url.hostname or url.username or url.password:
            raise ValueError("Expected a public HTTPS citation URL")
        return url._replace(fragment="").geturl()


class Artifact(Request):
    id: Identifier
    kind: Literal["hypothesis", "experiment", "manuscript"]
    title: Term
    text: LongText
    trust: Literal["Pass", "Warn"]
    paper_ids: list[Identifier] = Field(max_length=20)
    method: Term | None = None
    concept: Term | None = None


class Snapshot(Request):
    title: Annotated[str, StringConstraints(min_length=1, max_length=4000, strip_whitespace=True)]
    revision: int = Field(ge=0, le=2**53 - 1)
    papers: list[Paper] = Field(max_length=1000)
    artifacts: list[Artifact] = Field(max_length=3)

    @model_validator(mode="after")
    def check_links(self):
        ids = {paper.id for paper in self.papers}
        if len(ids) != len(self.papers) or len({artifact.id for artifact in self.artifacts}) != len(self.artifacts):
            raise ValueError("Duplicate evidence identifiers")
        if any(not ids.issuperset(artifact.paper_ids) for artifact in self.artifacts):
            raise ValueError("Artifact references a paper outside the snapshot")
        return self


class Search(Request):
    query: Annotated[str, StringConstraints(min_length=1, max_length=2000, strip_whitespace=True)]
    exclude_project: UUID | None = None
    limit: int = Field(default=6, ge=1, le=12)
    diverse: bool = False
