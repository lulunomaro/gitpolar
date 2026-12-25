#!/usr/bin/env python3
"""Gitpolar non-destructive backup manager (append-only, zero-deletion policy).

Features:
- Online WAL-safe SQLite hot backup using sqlite3.Connection.backup() C-API.
- Mandatory PRAGMA integrity_check on the resulting backup database before success.
- Append-only snapshots under /mnt/hdd2/gitpolar/backups/snapshots/<ts>-<tag>/
  (never deletes or modifies any historical flat .sqlite backups or old snapshots,
   and never prunes /opt/gitpolar/releases).
- Root-only 0700 configuration archive under /etc/gitpolar/backups/ (ext4) so
  secret-bearing .env files are backed up without exposing secrets on fuseblk NTFS.
- Subcommands: create, verify, list.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tarfile
from pathlib import Path
from typing import Any

DEFAULT_DB_PATH = "/var/lib/gitpolar/gitpolar.sqlite"
DEFAULT_BACKUP_ROOT = "/mnt/hdd2/gitpolar/backups"
DEFAULT_CURRENT_LINK = "/opt/gitpolar/current"
DEFAULT_RELEASES_DIR = "/opt/gitpolar/releases"
DEFAULT_ETC_DIR = "/etc/gitpolar"
DEFAULT_ETC_BACKUP_DIR = "/etc/gitpolar/backups"
DEFAULT_SYSTEMD_UNIT = "/etc/systemd/system/gitpolar.service"
DEFAULT_SYSTEMD_DROPIN_DIR = "/etc/systemd/system/gitpolar.service.d"

TAG_SANITIZE_RE = re.compile(r"[^A-Za-z0-9._-]+")
SECRET_LINE_RE = re.compile(
    r"^(\s*(?:Environment=)?[A-Za-z0-9_]*(?:SECRET|TOKEN|PASS|PASSWORD|KEY|COOKIE)[A-Za-z0-9_]*=).*$",
    re.IGNORECASE,
)


class BackupError(RuntimeError):
    """Deterministic backup validation or I/O failure."""


def sanitize_tag(raw_tag: str) -> str:
    cleaned = TAG_SANITIZE_RE.sub("-", raw_tag.strip()).strip("-._")
    return cleaned[:80] if cleaned else "manual"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def redact_unit_text(text: str) -> str:
    out_lines = []
    for line in text.splitlines():
        out_lines.append(SECRET_LINE_RE.sub(r"\1<REDACTED>", line))
    return "\n".join(out_lines) + "\n"


def hot_backup_sqlite(src_db: Path, dst_db: Path) -> dict[str, Any]:
    if not src_db.is_file():
        raise BackupError(f"Source SQLite database does not exist: {src_db}")
    if dst_db.exists():
        raise BackupError(f"Refusing to overwrite existing backup file: {dst_db}")

    src_uri = f"file:{src_db.as_posix()}?mode=ro"
    src_conn = sqlite3.connect(src_uri, uri=True, timeout=30.0)
    try:
        dst_conn = sqlite3.connect(dst_db.as_posix(), timeout=30.0)
        try:
            src_conn.backup(dst_conn, pages=256, sleep=0.02)
        finally:
            dst_conn.close()
    finally:
        src_conn.close()

    return inspect_and_verify_sqlite(dst_db)


def inspect_and_verify_sqlite(db_file: Path) -> dict[str, Any]:
    if not db_file.is_file():
        raise BackupError(f"SQLite file missing: {db_file}")

    uri = f"file:{db_file.as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=15.0)
    try:
        integrity_rows = [r[0] for r in conn.execute("PRAGMA integrity_check;").fetchall()]
        if integrity_rows != ["ok"]:
            raise BackupError(f"SQLite integrity_check failed for {db_file}: {integrity_rows[:5]}")

        tables = [
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
            ).fetchall()
        ]
        total_rows = 0
        non_empty_tables = 0
        table_counts: dict[str, int] = {}
        for tbl in tables:
            escaped = tbl.replace('"', '""')
            cnt = int(conn.execute(f'SELECT COUNT(*) FROM "{escaped}";').fetchone()[0])
            table_counts[tbl] = cnt
            total_rows += cnt
            if cnt > 0:
                non_empty_tables += 1
    finally:
        conn.close()

    return {
        "integrity": "ok",
        "size_bytes": db_file.stat().st_size,
        "table_count": len(tables),
        "non_empty_tables": non_empty_tables,
        "total_rows": total_rows,
        "table_counts": table_counts,
    }


def compress_zstd_if_available(src_file: Path) -> Path | None:
    zstd_bin = shutil.which("zstd")
    if not zstd_bin:
        return None
    dst_file = src_file.with_name(src_file.name + ".zst")
    if dst_file.exists():
        raise BackupError(f"Refusing to overwrite compressed archive: {dst_file}")
    subprocess.run(
        [zstd_bin, "-q", "-3", "--no-progress", "-o", str(dst_file), str(src_file)],
        check=True,
    )
    return dst_file


def archive_etc_config_if_root(
    etc_dir: Path,
    etc_backup_dir: Path,
    systemd_unit: Path,
    systemd_dropin_dir: Path,
    stamp: str,
    tag: str,
) -> dict[str, Any]:
    if hasattr(os, "geteuid") and os.geteuid() != 0:
        return {"backed_up": False, "reason": "not_root"}
    if not etc_dir.is_dir():
        return {"backed_up": False, "reason": "etc_dir_missing"}

    etc_backup_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(etc_backup_dir, 0o700)

    tar_path = etc_backup_dir / f"etc-gitpolar-{stamp}-{tag}.tar.gz"
    if tar_path.exists():
        raise BackupError(f"Refusing to overwrite config backup: {tar_path}")

    fd = os.open(str(tar_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as raw_fh:
        with tarfile.open(fileobj=raw_fh, mode="w:gz") as tf:
            for item in sorted(etc_dir.iterdir()):
                if item.resolve() == etc_backup_dir.resolve():
                    continue
                tf.add(str(item), arcname=f"etc-gitpolar/{item.name}")
            if systemd_unit.is_file():
                tf.add(str(systemd_unit), arcname="systemd/gitpolar.service")
            if systemd_dropin_dir.is_dir():
                tf.add(str(systemd_dropin_dir), arcname="systemd/gitpolar.service.d")

    return {
        "backed_up": True,
        "archive_path": str(tar_path),
        "size_bytes": tar_path.stat().st_size,
        "sha256": sha256_file(tar_path),
    }


def allocate_unique_snapshot_dir(snapshots_root: Path, base_name: str) -> Path:
    snapshots_root.mkdir(parents=True, exist_ok=True)
    candidate = snapshots_root / base_name
    suffix = 0
    while True:
        try:
            candidate.mkdir(parents=False, exist_ok=False)
            return candidate
        except FileExistsError:
            suffix += 1
            candidate = snapshots_root / f"{base_name}-{suffix}"


def cmd_create(args: argparse.Namespace) -> int:
    now = dt.datetime.now(dt.timezone.utc).astimezone()
    stamp = now.strftime("%Y%m%d-%H%M%S")
    tag = sanitize_tag(args.tag)

    db_path = Path(args.db_path)
    backup_root = Path(args.backup_root)
    if not backup_root.exists():
        backup_root.mkdir(parents=True, exist_ok=True)

    snapshots_root = backup_root / "snapshots"
    snap_dir = allocate_unique_snapshot_dir(snapshots_root, f"{stamp}-{tag}")

    dst_sqlite = snap_dir / "gitpolar.sqlite"
    db_stats = hot_backup_sqlite(db_path, dst_sqlite)
    zst_path = compress_zstd_if_available(dst_sqlite)

    # Capture sanitized systemd + release symlink metadata
    current_link = Path(args.current_link)
    current_target = os.path.realpath(str(current_link)) if current_link.exists() else None
    releases_dir = Path(args.releases_dir)
    release_count = (
        sum(1 for p in releases_dir.iterdir() if p.is_dir())
        if releases_dir.is_dir()
        else 0
    )

    systemd_unit = Path(args.systemd_unit)
    systemd_dropin_dir = Path(args.systemd_dropin_dir)
    if systemd_unit.is_file():
        (snap_dir / "gitpolar.service.redacted").write_text(
            redact_unit_text(systemd_unit.read_text(encoding="utf-8", errors="replace")),
            encoding="utf-8",
        )
    if systemd_dropin_dir.is_dir():
        dropin_out = snap_dir / "service-dropins-redacted"
        dropin_out.mkdir(exist_ok=False)
        for conf in sorted(systemd_dropin_dir.glob("*.conf")):
            (dropin_out / conf.name).write_text(
                redact_unit_text(conf.read_text(encoding="utf-8", errors="replace")),
                encoding="utf-8",
            )

    etc_backup = archive_etc_config_if_root(
        etc_dir=Path(args.etc_dir),
        etc_backup_dir=Path(args.etc_backup_dir),
        systemd_unit=systemd_unit,
        systemd_dropin_dir=systemd_dropin_dir,
        stamp=stamp,
        tag=tag,
    )

    checksums: dict[str, str] = {}
    sqlite_sha = sha256_file(dst_sqlite)
    checksums[dst_sqlite.name] = sqlite_sha
    if zst_path is not None:
        checksums[zst_path.name] = sha256_file(zst_path)

    manifest = {
        "schema_version": 1,
        "retention_policy": "keep_all_never_delete",
        "created_at": now.isoformat(),
        "hostname": socket.gethostname(),
        "tag": tag,
        "snapshot_dir": str(snap_dir),
        "source_db": str(db_path),
        "active_release_symlink": str(current_link),
        "active_release_target": current_target,
        "preserved_releases_count": release_count,
        "database": {
            "filename": dst_sqlite.name,
            "sha256": sqlite_sha,
            "compressed_filename": zst_path.name if zst_path else None,
            "compressed_size_bytes": zst_path.stat().st_size if zst_path else None,
            " compressed_sha256": checksums.get(zst_path.name) if zst_path else None,
            "integrity": db_stats["integrity"],
            "size_bytes": db_stats["size_bytes"],
            "table_count": db_stats["table_count"],
            "non_empty_tables": db_stats["non_empty_tables"],
            "total_rows": db_stats["total_rows"],
            "table_counts": db_stats["table_counts"],
        },
        "etc_config_backup": etc_backup,
    }
    # Clean key typo if any before serializing
    manifest["database"].pop(" compressed_sha256", None)
    if zst_path is not None:
        manifest["database"]["compressed_sha256"] = checksums[zst_path.name]

    manifest_path = snap_dir / "manifest.json"
    manifest_path.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    checksums[manifest_path.name] = sha256_file(manifest_path)

    sha_lines = [f"{digest}  {fname}" for fname, digest in sorted(checksums.items())]
    (snap_dir / "SHA256SUMS").write_text("\n".join(sha_lines) + "\n", encoding="utf-8")

    # Append summary record to backup-index.jsonl (never truncates existing history)
    ledger_entry = {
        "created_at": manifest["created_at"],
        "tag": tag,
        "snapshot_dir": str(snap_dir),
        "active_release_target": current_target,
        "sqlite_size_bytes": db_stats["size_bytes"],
        "sqlite_sha256": sqlite_sha,
        "table_count": db_stats["table_count"],
        "total_rows": db_stats["total_rows"],
        "integrity": db_stats["integrity"],
        "etc_backed_up": bool(etc_backup.get("backed_up")),
    }
    ledger_path = backup_root / "backup-index.jsonl"
    with ledger_path.open("a", encoding="utf-8") as lfh:
        lfh.write(json.dumps(ledger_entry, ensure_ascii=False) + "\n")

    print(json.dumps(ledger_entry, ensure_ascii=False, indent=2))
    return 0


def cmd_verify(args: argparse.Namespace) -> int:
    target = Path(args.target)
    if target.is_dir():
        sums_file = target / "SHA256SUMS"
        if not sums_file.is_file():
            raise BackupError(f"Missing SHA256SUMS in snapshot directory: {target}")
        for line in sums_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            expected, fname = line.split(None, 1)
            fname = fname.strip()
            fpath = target / fname
            if not fpath.is_file():
                raise BackupError(f"Snapshot file listed in SHA256SUMS is missing: {fpath}")
            actual = sha256_file(fpath)
            if actual != expected:
                raise BackupError(f"SHA-256 mismatch for {fpath}: expected {expected}, got {actual}")
        db_file = target / "gitpolar.sqlite"
        stats = inspect_and_verify_sqlite(db_file)
        print(
            json.dumps(
                {
                    "verified": True,
                    "target": str(target),
                    "checksums": "ok",
                    "integrity": stats["integrity"],
                    "table_count": stats["table_count"],
                    "total_rows": stats["total_rows"],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    if target.is_file():
        stats = inspect_and_verify_sqlite(target)
        print(
            json.dumps(
                {
                    "verified": True,
                    "target": str(target),
                    "sha256": sha256_file(target),
                    "integrity": stats["integrity"],
                    "table_count": stats["table_count"],
                    "total_rows": stats["total_rows"],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    raise BackupError(f"Verification target not found: {target}")


def cmd_list(args: argparse.Namespace) -> int:
    backup_root = Path(args.backup_root)
    legacy_files = []
    structured_snapshots = []

    if backup_root.is_dir():
        for item in sorted(backup_root.iterdir(), key=lambda p: p.stat().st_mtime):
            if item.name in ("snapshots", "backup-index.jsonl"):
                continue
            st = item.stat()
            legacy_files.append(
                {
                    "name": item.name,
                    "kind": "dir" if item.is_dir() else "file",
                    "size_bytes": st.st_size,
                    "mtime": dt.datetime.fromtimestamp(st.st_mtime, dt.timezone.utc)
                    .astimezone()
                    .isoformat(),
                }
            )

        snapshots_root = backup_root / "snapshots"
        if snapshots_root.is_dir():
            for snap in sorted(snapshots_root.iterdir()):
                if not snap.is_dir():
                    continue
                mf = snap / "manifest.json"
                if mf.is_file():
                    data = json.loads(mf.read_text(encoding="utf-8"))
                    structured_snapshots.append(
                        {
                            "name": snap.name,
                            "created_at": data.get("created_at"),
                            "tag": data.get("tag"),
                            "active_release_target": data.get("active_release_target"),
                            "sqlite_size_bytes": data.get("database", {}).get("size_bytes"),
                            "table_count": data.get("database", {}).get("table_count"),
                            "total_rows": data.get("database", {}).get("total_rows"),
                            "integrity": data.get("database", {}).get("integrity"),
                        }
                    )
                else:
                    structured_snapshots.append({"name": snap.name, "manifest": "missing"})

    releases_dir = Path(args.releases_dir)
    release_count = (
        sum(1 for p in releases_dir.iterdir() if p.is_dir())
        if releases_dir.is_dir()
        else 0
    )

    summary = {
        "retention_policy": "keep_all_never_delete",
        "backup_root": str(backup_root),
        "preserved_legacy_backups_count": len(legacy_files),
        "structured_snapshots_count": len(structured_snapshots),
        "preserved_releases_count": release_count,
        "latest_legacy_backups": legacy_files[-5:],
        "structured_snapshots": structured_snapshots[-20:],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="gitpolar-backup",
        description="Gitpolar non-destructive online SQLite & config backup manager.",
    )
    parser.add_argument("--db-path", default=os.environ.get("GITPOLAR_DB_PATH", DEFAULT_DB_PATH))
    parser.add_argument(
        "--backup-root", default=os.environ.get("GITPOLAR_BACKUP_ROOT", DEFAULT_BACKUP_ROOT)
    )
    parser.add_argument("--current-link", default=DEFAULT_CURRENT_LINK)
    parser.add_argument("--releases-dir", default=DEFAULT_RELEASES_DIR)
    parser.add_argument("--etc-dir", default=DEFAULT_ETC_DIR)
    parser.add_argument("--etc-backup-dir", default=DEFAULT_ETC_BACKUP_DIR)
    parser.add_argument("--systemd-unit", default=DEFAULT_SYSTEMD_UNIT)
    parser.add_argument("--systemd-dropin-dir", default=DEFAULT_SYSTEMD_DROPIN_DIR)

    sub = parser.add_subparsers(dest="command", required=True)

    p_create = sub.add_parser("create", help="Create a verified, immutable point-in-time snapshot.")
    p_create.add_argument("--tag", default="manual", help="Descriptive tag for this snapshot.")
    p_create.set_defaults(func=cmd_create)

    p_verify = sub.add_parser("verify", help="Verify SHA-256 and SQLite integrity of a snapshot.")
    p_verify.add_argument("target", help="Snapshot directory or .sqlite file path.")
    p_verify.set_defaults(func=cmd_verify)

    p_list = sub.add_parser("list", help="List preserved legacy backups and structured snapshots.")
    p_list.set_defaults(func=cmd_list)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except BackupError as exc:
        sys.stderr.write(f"[gitpolar-backup] ERROR: {exc}\n")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
