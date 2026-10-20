"""MkDocs hooks: publish the repo's evidence files in place and keep their links working.

1. on_files: add APPROACH.md, docs/*.md, deploy/DEPLOY.md and assets/*.png from the repo root, at
   the same relative paths they have in the repository, so their existing links resolve.
2. on_page_markdown:
   - `repo:<path>` link targets (used by authored pages) become GitHub links;
   - relative links that point outside the site (src/, bench/, .claude/ ...) become GitHub links;
   - a bare `docs/NAME.md` in backticks becomes a link to that page.
"""

from __future__ import annotations

import glob
import os
import posixpath
import re

from mkdocs.structure.files import File

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
REPO = "https://github.com/armaanngupta/pdf-generation-microservice"
BRANCH = "main"

PUBLISHED = ["APPROACH.md", "deploy/DEPLOY.md"]
PUBLISHED += sorted(os.path.relpath(p, ROOT).replace(os.sep, "/") for p in glob.glob(os.path.join(ROOT, "docs", "*.md")))
PUBLISHED += sorted(os.path.relpath(p, ROOT).replace(os.sep, "/") for p in glob.glob(os.path.join(ROOT, "assets", "*.png")))

LINK = re.compile(r"(\]\()([^)\s]+)(\))")
BACKTICK_DOC = re.compile(r"`(docs/[A-Za-z0-9_-]+\.md)`")
FENCE = re.compile(r"(^```.*?^```)", re.S | re.M)


def on_files(files, config):
    for rel in PUBLISHED:
        files.append(File(rel, ROOT, config["site_dir"], config["use_directory_urls"]))
    return files


def _github(path: str) -> str | None:
    full = os.path.join(ROOT, path)
    if not os.path.exists(full):
        return None
    kind = "tree" if os.path.isdir(full) else "blob"
    return f"{REPO}/{kind}/{BRANCH}/{path.rstrip('/')}"


def _rewrite_links(text: str, page_dir: str, known: set[str]) -> str:
    def sub(m: re.Match) -> str:
        target = m.group(2)
        if target.startswith("repo:"):
            gh = _github(target[5:])
            return f"{m.group(1)}{gh or REPO}{m.group(3)}"
        if re.match(r"^(https?:|mailto:|#|/)", target):
            return m.group(0)
        path, frag = (target.split("#", 1) + [""])[:2]
        resolved = posixpath.normpath(posixpath.join(page_dir, path))
        if resolved in known or resolved.startswith(".."):
            return m.group(0)
        gh = _github(resolved)
        if gh:
            return f"{m.group(1)}{gh}{'#' + frag if frag else ''}{m.group(3)}"
        return m.group(0)

    return LINK.sub(sub, text)


def on_page_markdown(markdown, page, config, files):
    known = {f.src_uri for f in files.documentation_pages()} | {f.src_uri for f in files.media_files()}
    page_dir = posixpath.dirname(page.file.src_uri)
    is_published = page.file.src_uri in PUBLISHED

    out = []
    for part in FENCE.split(markdown):
        if part.startswith("```"):
            out.append(part)
            continue
        part = _rewrite_links(part, page_dir, known)
        if is_published:
            def doc_link(m: re.Match) -> str:
                target = m.group(1)
                if target not in known or target == page.file.src_uri:
                    return m.group(0)
                rel = posixpath.relpath(target, page_dir or ".")
                return f"[`{target}`]({rel})"

            part = BACKTICK_DOC.sub(doc_link, part)
        out.append(part)
    return "".join(out)
