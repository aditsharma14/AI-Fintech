"""Split the markdown docs into chunks by heading; each chunk has a stable id that answers cite (A3)."""

from typing import Any
import re
from dataclasses import dataclass

DOCS = ["runbook", "failure-modes", "decisions", "ledger-postings", "state-machine", "threat-model"]
MAX_CHARS = 1400


@dataclass(frozen=True)
class Chunk:
    id: str
    doc: str
    heading: str
    text: str


def slug(heading: Any) -> Any:
    heading = heading.replace("`", "")
    m = re.match(r"(D\d+)\.", heading)
    if m:
        return m.group(1).lower()
    short = heading.split("(")[0].strip() or heading
    return re.sub(r"[^a-z0-9]+", "-", short.lower()).strip("-")[:48]


def _split_table(para: Any) -> Any:
    """Cut a long markdown table into row groups, repeating the header so each piece stands alone."""
    lines = para.split("\n")
    head, rows = "\n".join(lines[:2]), lines[2:]
    parts: list[str] = []
    cur: list[str] = []
    for row in rows:
        if cur and len(head) + sum(len(r) + 1 for r in cur) + len(row) > MAX_CHARS:
            parts.append(head + "\n" + "\n".join(cur))
            cur = []
        cur.append(row)
    if cur:
        parts.append(head + "\n" + "\n".join(cur))
    return parts


def _split_long(text: Any) -> Any:
    """Break an over-long section on blank lines (and long tables on rows) so no chunk dwarfs the others."""
    paras: list[str] = []
    for para in re.split(r"\n\s*\n", text):
        paras.extend(_split_table(para) if len(para) > MAX_CHARS and para.startswith("|") else [para])
    parts, cur = [], ""
    for para in paras:
        if cur and len(cur) + len(para) > MAX_CHARS:
            parts.append(cur.strip())
            cur = ""
        cur += para + "\n\n"
    if cur.strip():
        parts.append(cur.strip())
    return parts


def chunk_markdown(doc: Any, markdown: Any) -> Any:
    sections: list[tuple[Any, str]] = []
    heading, fence = doc, False
    buf: list[str] = []
    for line in markdown.splitlines():
        if line.startswith("```"):
            fence = not fence
        m = None if fence else re.match(r"(#{1,3})\s+(.*)", line)
        if m:
            sections.append((heading, "\n".join(buf)))
            heading, buf = m.group(2).strip(), []
        else:
            buf.append(line)
    sections.append((heading, "\n".join(buf)))
    chunks: list[Any] = []
    seen: dict[Any, Any] = {}
    for heading, body in sections:
        body = re.sub(r"[ ]{2,}", " ", re.sub(r"-{4,}", "---", body)).strip()  # tables are space-padded
        if not body:
            continue
        base = f"{doc}#{slug(heading)}"
        for i, part in enumerate(_split_long(body)):
            cid = base if i == 0 else f"{base}-{i + 1}"
            n = seen.get(cid, 0)
            seen[cid] = n + 1
            chunks.append(Chunk(cid if not n else f"{cid}~{n + 1}", doc, heading, part))
    return chunks


def load_chunks(docs_dir: Any) -> Any:
    out = []
    for name in DOCS:
        with open(f"{docs_dir}/{name}.md", encoding="utf-8") as fh:
            out.extend(chunk_markdown(name, fh.read()))
    return out
