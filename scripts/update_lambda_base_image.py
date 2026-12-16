"""Pin the container Lambdas' base image to the current published digest.

CDK names a container image by a hash of its source folder, and skips the
build when an image with that name is already in ECR. A newer base image is
not a source change, so its OS security fixes never reach Lambda on their own;
`docker pull` before a deploy doesn't help either (CLAUDE_HISTORY.md,
2026-12-15). Pinning the base by digest in each Dockerfile turns a refresh into
a source change: all four images rebuild on the next deploy, from a known base,
and builds stay reproducible in between.

Run it before a deploy (AWS publishes a new base about weekly), commit the
Dockerfile changes, then deploy. It reads the public registry and changes only
the FROM lines. Needs Docker with buildx.

Usage:
  python3 -I scripts/update_lambda_base_image.py           # update the pins
  python3 -I scripts/update_lambda_base_image.py --check   # report only; exit 1 if stale
"""

from __future__ import annotations

import json
import pathlib
import re
import subprocess
import sys

IMAGE = "public.ecr.aws/lambda/python:3.12"
DOCKERFILES = (
    "cdk/chatbot_v2/Dockerfile",
    "cdk/math_compute/Dockerfile",
    "cdk/multimodal_rag_v2/Dockerfile",
    "cdk/sqsTrigger/Dockerfile",
)
FROM_LINE = re.compile(
    r"^(FROM\s+--platform=linux/amd64\s+)" + re.escape(IMAGE) + r"(@sha256:[0-9a-f]{64})?([ \t].*)?$",
    re.MULTILINE,
)


def _inspect(fmt: str) -> dict:
    out = subprocess.run(
        ["docker", "buildx", "imagetools", "inspect", IMAGE, "--format", fmt],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return json.loads(out)


def main() -> int:
    check_only = "--check" in sys.argv[1:]
    root = pathlib.Path(__file__).resolve().parent.parent

    # The multi-platform index digest: with --platform=linux/amd64 in each
    # Dockerfile, Docker still picks the amd64 image from it.
    digest = _inspect("{{json .Manifest}}")["digest"]
    created = _inspect("{{json .Image}}").get("linux/amd64", {}).get("created", "unknown")
    print(f"{IMAGE} is {digest} (linux/amd64 built {created})")

    stale = []
    for rel in DOCKERFILES:
        path = root / rel
        text = path.read_text()
        match = FROM_LINE.search(text)
        if match is None:
            print(f"  {rel}: no 'FROM --platform=linux/amd64 {IMAGE}' line", file=sys.stderr)
            return 2
        if match.group(2) == f"@{digest}":
            print(f"  {rel}: current")
            continue
        stale.append(rel)
        if check_only:
            print(f"  {rel}: stale ({(match.group(2) or 'unpinned').removeprefix('@')})")
            continue
        path.write_text(
            FROM_LINE.sub(lambda m: f"{m.group(1)}{IMAGE}@{digest}{m.group(3) or ''}", text, count=1)
        )
        print(f"  {rel}: updated")

    if check_only and stale:
        return 1
    if stale:
        print("Commit the Dockerfiles, then deploy: all four container images will rebuild.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
