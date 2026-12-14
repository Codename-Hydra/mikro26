#!/usr/bin/env python3
"""CCTV Backblaze B2 S3 uploader, 3-day retention pruner, portal helper, and OpenCR servo bridge."""

import argparse
from datetime import datetime, timedelta, timezone
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

import boto3
from botocore.config import Config

ENV_PATH = "/etc/cctv/b2.env"
KEY_REGEX = re.compile(r"^recordings/[0-9A-Za-z._/-]+\.mp4$")
ALLOWED_SERVO_ACTIONS = {"left", "right", "center", "set", "patrol_on", "patrol_off"}


def load_env(path=ENV_PATH):
    cfg = {}
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, _, v = line.partition("=")
            cfg[k.strip()] = v.strip()
    return cfg


def make_s3(cfg, fast=False):
    timeout_cfg = (
        Config(signature_version="s3v4", connect_timeout=3, read_timeout=6, retries={"max_attempts": 1})
        if fast
        else Config(signature_version="s3v4", connect_timeout=10, read_timeout=60, retries={"max_attempts": 2})
    )
    return boto3.client(
        "s3",
        endpoint_url=cfg["B2_ENDPOINT"],
        aws_access_key_id=cfg["B2_ACCESS_KEY_ID"],
        aws_secret_access_key=cfg["B2_SECRET_ACCESS_KEY"],
        config=timeout_cfg,
    )


def remux_faststart(local_path):
    """Stream-copy fragmented MP4 to standard faststart MP4 for instant range seeking."""
    ffmpeg = shutil.which("ffmpeg") or ("/usr/bin/ffmpeg" if os.path.isfile("/usr/bin/ffmpeg") else None)
    if not ffmpeg:
        return local_path
    # Use a .part suffix so sweep_finished_local never treats it as a segment.
    tmp_path = f"{local_path}.faststart.part"
    try:
        proc = subprocess.run(
            [
                ffmpeg,
                "-y",
                "-v",
                "error",
                "-i",
                local_path,
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                "-f",
                "mp4",
                tmp_path,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            timeout=120,
        )
        if proc.returncode == 0 and os.path.isfile(tmp_path) and os.path.getsize(tmp_path) >= 65536:
            os.replace(tmp_path, local_path)
    except Exception:
        pass
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
    return local_path


def upload_one(s3, bucket, local_path):
    if not os.path.isfile(local_path):
        return None
    size = os.path.getsize(local_path)
    if size < 65536:
        try:
            os.remove(local_path)
        except OSError:
            pass
        return None
    remux_faststart(local_path)
    size = os.path.getsize(local_path)
    base = os.path.basename(local_path)
    date_prefix = base[:10] if re.match(r"^\d{4}-\d{2}-\d{2}", base) else datetime.now(timezone.utc).strftime("%Y-%m-%d")
    key = f"recordings/{date_prefix}/{base}"
    s3.upload_file(
        local_path,
        bucket,
        key,
        ExtraArgs={"ContentType": "video/mp4"},
    )
    head = s3.head_object(Bucket=bucket, Key=key)
    if int(head.get("ContentLength", -1)) != size:
        raise RuntimeError(f"Size mismatch after upload for {key}: local={size} remote={head.get('ContentLength')}")
    os.remove(local_path)
    return {"key": key, "size": size}


def sweep_finished_local(s3, bucket, local_dir, min_age_sec=15.0):
    uploaded = []
    cctv_dir = os.path.join(local_dir, "cctv")
    if not os.path.isdir(cctv_dir):
        return uploaded
    now = time.time()
    for name in sorted(os.listdir(cctv_dir)):
        if not name.endswith(".mp4"):
            continue
        full = os.path.join(cctv_dir, name)
        try:
            st = os.stat(full)
        except OSError:
            continue
        if (now - st.st_mtime) >= min_age_sec:
            res = upload_one(s3, bucket, full)
            if res:
                uploaded.append(res)
    return uploaded


def prune_s3(s3, bucket, retention_hours):
    cutoff = datetime.now(timezone.utc) - timedelta(hours=retention_hours)
    paginator = s3.get_paginator("list_objects_v2")
    to_delete = []
    deleted = 0
    for page in paginator.paginate(Bucket=bucket, Prefix="recordings/"):
        for obj in page.get("Contents", []):
            lm = obj["LastModified"]
            if lm.tzinfo is None:
                lm = lm.replace(tzinfo=timezone.utc)
            if lm < cutoff:
                to_delete.append({"Key": obj["Key"]})
                if len(to_delete) >= 1000:
                    s3.delete_objects(Bucket=bucket, Delete={"Objects": to_delete})
                    deleted += len(to_delete)
                    to_delete.clear()
    if to_delete:
        s3.delete_objects(Bucket=bucket, Delete={"Objects": to_delete})
        deleted += len(to_delete)
    return deleted


def list_recordings(s3, bucket, limit=300, date_filter=None):
    prefix = f"recordings/{date_filter}/" if date_filter and re.match(r"^\d{4}-\d{2}-\d{2}$", date_filter) else "recordings/"
    paginator = s3.get_paginator("list_objects_v2")
    items = []
    for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
        for obj in page.get("Contents", []):
            key = obj["Key"]
            if not key.endswith(".mp4"):
                continue
            lm = obj["LastModified"]
            if lm.tzinfo is None:
                lm = lm.replace(tzinfo=timezone.utc)
            items.append({
                "key": key,
                "name": os.path.basename(key),
                "size": int(obj["Size"]),
                "lastModified": lm.isoformat(),
                "timestampMs": int(lm.timestamp() * 1000),
            })
    items.sort(key=lambda x: x["name"], reverse=True)
    return items[:limit]


def check_hls_live():
    try:
        req = urllib.request.Request(
            "http://127.0.0.1:8888/cctv/index.m3u8?cookieCheck=1",
            headers={"Cookie": "cookieCheck=1"},
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            body = resp.read(512).decode("utf-8", errors="ignore")
            return resp.status == 200 and "#EXTM3U" in body
    except Exception:
        return False


def call_servo_api(cfg, method, path, payload=None):
    base_url = (cfg.get("SERVO_API_URL") or cfg["PI_SERVO_URL"]).rstrip("/")
    token = cfg.get("SERVO_API_TOKEN") or cfg["PI_SERVO_TOKEN"]
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=5.0) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_up = sub.add_parser("upload")
    p_up.add_argument("path", nargs="?", default="")

    sub.add_parser("prune")
    sub.add_parser("ensure-lifecycle")

    p_list = sub.add_parser("list")
    p_list.add_argument("--limit", type=int, default=300)
    p_list.add_argument("--date", default="")

    p_pre = sub.add_parser("presign")
    p_pre.add_argument("key")

    sub.add_parser("status")
    sub.add_parser("servo-status")

    p_sum = sub.add_parser("summary")
    p_sum.add_argument("--date", default="")

    p_sm = sub.add_parser("servo-move")
    p_sm.add_argument("action")
    p_sm.add_argument("value", nargs="?", type=int, default=None)

    args = parser.parse_args()
    cfg = load_env()
    bucket = cfg["B2_BUCKET"]
    retention_hours = float(cfg.get("RETENTION_HOURS", "72"))
    local_dir = cfg.get("LOCAL_RECORDINGS_DIR", "/var/lib/cctv-recordings")

    if args.cmd == "servo-status":
        print(json.dumps(call_servo_api(cfg, "GET", "/status")))
        return 0

    if args.cmd == "servo-move":
        if args.action not in ALLOWED_SERVO_ACTIONS:
            raise ValueError(f"Unsupported servo action: {args.action}")
        payload = {"action": args.action}
        if args.value is not None:
            if args.action == "set":
                payload["angle"] = args.value
            else:
                payload["step"] = args.value
        print(json.dumps(call_servo_api(cfg, "POST", "/move", payload)))
        return 0

    fast_mode = args.cmd in ("list", "presign", "status", "summary")
    s3 = make_s3(cfg, fast=fast_mode)

    if args.cmd in ("upload", "prune"):
        lock_path = "/run/cctv-upload.lock"
        with open(lock_path, "w", encoding="utf-8") as lock_fh:
            try:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                print(json.dumps({"ok": True, "skipped": "upload_lock_busy"}))
                return 0
            target = (args.path or os.environ.get("MTX_SEGMENT_PATH", "")) if args.cmd == "upload" else ""
            uploaded = []
            if target:
                res = upload_one(s3, bucket, target)
                if res:
                    uploaded.append(res)
            uploaded.extend(sweep_finished_local(s3, bucket, local_dir))
            deleted = prune_s3(s3, bucket, retention_hours)
            print(json.dumps({"ok": True, "uploaded": uploaded, "pruned": deleted}))
            return 0

    if args.cmd == "ensure-lifecycle":
        rule = {
            "Rules": [
                {
                    "ID": "retain-3-days",
                    "Filter": {"Prefix": "recordings/"},
                    "Status": "Enabled",
                    "Expiration": {"Days": 3},
                },
                {
                    "ID": "prune-delete-markers",
                    "Filter": {"Prefix": "recordings/"},
                    "Status": "Enabled",
                    "Expiration": {"ExpiredObjectDeleteMarker": True},
                },
            ]
        }
        try:
            s3.put_bucket_lifecycle_configuration(Bucket=bucket, LifecycleConfiguration=rule)
            print(json.dumps({"ok": True, "lifecycleApplied": True}))
        except Exception as exc:
            print(json.dumps({"ok": True, "lifecycleApplied": False, "detail": str(exc)}))
        return 0

    if args.cmd == "list":
        recs = list_recordings(s3, bucket, limit=max(1, min(1000, args.limit)), date_filter=args.date or None)
        print(json.dumps({
            "bucket": bucket,
            "endpoint": cfg["B2_ENDPOINT"],
            "retentionDays": int(retention_hours // 24),
            "recordings": recs,
        }))
        return 0

    if args.cmd == "presign":
        if not KEY_REGEX.match(args.key) or ".." in args.key:
            raise ValueError("Invalid recording key")
        head = s3.head_object(Bucket=bucket, Key=args.key)
        url = s3.generate_presigned_url(
            "get_object",
            Params={"Bucket": bucket, "Key": args.key},
            ExpiresIn=300,
        )
        print(json.dumps({
            "url": url,
            "contentLength": int(head.get("ContentLength", 0)),
            "contentType": head.get("ContentType", "video/mp4"),
        }))
        return 0

    if args.cmd == "status":
        recs = list_recordings(s3, bucket, limit=5)
        cctv_dir = os.path.join(local_dir, "cctv")
        local_count = len([f for f in os.listdir(cctv_dir) if f.endswith(".mp4")]) if os.path.isdir(cctv_dir) else 0
        print(json.dumps({
            "hlsLive": check_hls_live(),
            "localBufferedSegments": local_count,
            "bucket": bucket,
            "retentionDays": int(retention_hours // 24),
            "latestRecording": recs[0] if recs else None,
        }))
        return 0

    if args.cmd == "summary":
        cctv_dir = os.path.join(local_dir, "cctv")
        local_count = len([f for f in os.listdir(cctv_dir) if f.endswith(".mp4")]) if os.path.isdir(cctv_dir) else 0
        recs = []
        rec_err = None
        try:
            recs = list_recordings(s3, bucket, limit=300, date_filter=args.date or None)
        except Exception as exc:
            rec_err = str(exc)

        servo = None
        servo_err = None
        try:
            servo = call_servo_api(cfg, "GET", "/status")
        except Exception as exc:
            servo_err = str(exc)

        print(json.dumps({
            "status": {
                "hlsLive": check_hls_live(),
                "localBufferedSegments": local_count,
                "bucket": bucket,
                "retentionDays": int(retention_hours // 24),
                "latestRecording": recs[0] if recs else None,
            },
            "statusError": None,
            "recordings": recs,
            "recordingsError": rec_err,
            "servo": servo,
            "servoError": servo_err,
        }))
        return 0

    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        sys.exit(1)
