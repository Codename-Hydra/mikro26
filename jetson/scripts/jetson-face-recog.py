#!/usr/bin/env python3
"""Jetson Orin GPU face detection, alignment, clustering, and continuous-learning client."""

import base64
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
import signal
import sys
import time
import urllib.error
import urllib.request
import uuid

import cv2
import numpy as np
import onnxruntime as ort

FRAME_PATH = os.environ.get("FACE_FRAME_PATH", "/dev/shm/jetson-cam-latest.jpg")
MODEL_DIR = os.environ.get(
    "FACE_MODEL_DIR", "/home/usr1/.local/share/jetson-face-recog/models"
)
DET_MODEL_PATH = os.path.join(MODEL_DIR, "det_500m.onnx")
REC_MODEL_PATH = os.path.join(MODEL_DIR, "w600k_mbf.onnx")

DEFAULT_BASE_ORIGIN = "https://mnm.gabrielseto.dev"


def _derive_urls() -> tuple[str, str]:
    ingest = os.environ.get("FACE_INGEST_URL", "").strip()
    sync = os.environ.get("FACE_SYNC_URL", "").strip()
    if ingest and sync:
        return ingest, sync
    tel_url = os.environ.get("TELEMETRY_INGEST_URL", "").strip()
    if "/api/telemetry/ingest" in tel_url:
        base = tel_url.split("/api/telemetry/ingest")[0].rstrip("/")
    else:
        base = DEFAULT_BASE_ORIGIN
    return ingest or f"{base}/api/faces/ingest", sync or f"{base}/api/faces/sync"


FACE_INGEST_URL, FACE_SYNC_URL = _derive_urls()
AUTH_TOKEN = (
    os.environ.get("FACE_INGEST_TOKEN", "").strip()
    or os.environ.get("TELEMETRY_INGEST_TOKEN", "").strip()
)

POLL_INTERVAL_SEC = float(os.environ.get("FACE_POLL_SEC", "0.5"))
SYNC_INTERVAL_SEC = float(os.environ.get("FACE_SYNC_INTERVAL_SEC", "15.0"))
FLUSH_INTERVAL_SEC = float(os.environ.get("FACE_FLUSH_INTERVAL_SEC", "10.0"))
SESSION_GAP_SEC = float(os.environ.get("FACE_SESSION_GAP_SEC", "60.0"))
HTTP_TIMEOUT_SEC = float(os.environ.get("FACE_HTTP_TIMEOUT_SEC", "12.0"))

DET_INPUT_SIZE = (640, 640)
DET_THRESH = 0.65
NMS_THRESH = 0.40
MIN_FACE_PX = 48
MIN_LAPLACIAN_VAR = 45.0
GROUP_MATCH_THRESH = 0.48
PENDING_MATCH_THRESH = 0.50
PENDING_CONFIRM_FRAMES = 2
PENDING_TTL_SEC = 8.0

# Standard ArcFace 112x112 5-point reference landmarks.
ARCFACE_DST = np.array(
    [
        [38.2946, 51.6963],
        [73.5318, 51.5014],
        [56.0252, 71.7366],
        [41.5493, 92.3655],
        [70.7299, 92.2041],
    ],
    dtype=np.float32,
)

running = True


def _handle_sig(_signum: int, _frame: object) -> None:
    global running
    running = False


signal.signal(signal.SIGTERM, _handle_sig)
signal.signal(signal.SIGINT, _handle_sig)


def log(msg: str) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"[{ts}] {msg}", flush=True)


def normalize_vec(v: np.ndarray) -> np.ndarray:
    arr = np.asarray(v, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(arr))
    if norm <= 1e-12:
        return np.zeros_like(arr, dtype=np.float32)
    return arr / norm


def cosine_to_confidence(cosine: float, threshold: float) -> float:
    if cosine <= 0.10:
        return 0.0
    if cosine >= threshold:
        span = max(0.12, 0.78 - threshold)
        return round(max(0.0, min(1.0, 0.60 + 0.40 * min(1.0, (cosine - threshold) / span))), 4)
    low_span = max(0.10, threshold - 0.10)
    return round(max(0.0, min(1.0, 0.60 * max(0.0, (cosine - 0.10) / low_span))), 4)


def bbox_iou(a: list[float], b: list[float]) -> float:
    ix1 = max(a[0], b[0])
    iy1 = max(a[1], b[1])
    ix2 = min(a[2], b[2])
    iy2 = min(a[3], b[3])
    iw = max(0.0, ix2 - ix1)
    ih = max(0.0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0.0:
        return 0.0
    area_a = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    area_b = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    union = area_a + area_b - inter
    return inter / union if union > 1e-9 else 0.0


def _nms(dets: np.ndarray, iou_thresh: float) -> list[int]:
    if len(dets) == 0:
        return []
    x1, y1, x2, y2, scores = dets[:, 0], dets[:, 1], dets[:, 2], dets[:, 3], dets[:, 4]
    areas = (x2 - x1 + 1.0) * (y2 - y1 + 1.0)
    order = scores.argsort()[::-1]
    keep: list[int] = []
    while order.size > 0:
        i = int(order[0])
        keep.append(i)
        xx1 = np.maximum(x1[i], x1[order[1:]])
        yy1 = np.maximum(y1[i], y1[order[1:]])
        xx2 = np.minimum(x2[i], x2[order[1:]])
        yy2 = np.minimum(y2[i], y2[order[1:]])
        w = np.maximum(0.0, xx2 - xx1 + 1.0)
        h = np.maximum(0.0, yy2 - yy1 + 1.0)
        inter = w * h
        ovr = inter / (areas[i] + areas[order[1:]] - inter + 1e-6)
        inds = np.where(ovr <= iou_thresh)[0]
        order = order[inds + 1]
    return keep


class ScrfdDetector:
    def __init__(self, model_path: str) -> None:
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        opts.inter_op_num_threads = 1
        providers = [
            (
                "CUDAExecutionProvider",
                {
                    "device_id": 0,
                    "arena_extend_strategy": "kSameAsRequested",
                    "gpu_mem_limit": str(384 * 1024 * 1024),
                },
            ),
            "CPUExecutionProvider",
        ]
        self.sess = ort.InferenceSession(model_path, sess_options=opts, providers=providers)
        self.input_name = self.sess.get_inputs()[0].name
        self.strides = [8, 16, 32]
        self.num_anchors = 2
        self._centers: dict[tuple[int, int, int], np.ndarray] = {}

    def _get_anchor_centers(self, h: int, w: int, stride: int) -> np.ndarray:
        key = (h, w, stride)
        if key not in self._centers:
            yv, xv = np.mgrid[:h, :w]
            centers = np.stack([xv, yv], axis=-1).astype(np.float32) * stride
            centers = np.stack([centers] * self.num_anchors, axis=-2).reshape(-1, 2)
            self._centers[key] = centers
        return self._centers[key]

    def detect(self, img_bgr: np.ndarray) -> list[tuple[np.ndarray, float, np.ndarray]]:
        orig_h, orig_w = img_bgr.shape[:2]
        in_w, in_h = DET_INPUT_SIZE
        im_ratio = float(orig_h) / float(orig_w)
        model_ratio = float(in_h) / float(in_w)
        if im_ratio > model_ratio:
            new_h = in_h
            new_w = max(1, int(round(new_h / im_ratio)))
        else:
            new_w = in_w
            new_h = max(1, int(round(new_w * im_ratio)))
        det_scale = float(new_h) / float(orig_h)

        resized = cv2.resize(img_bgr, (new_w, new_h), interpolation=cv2.INTER_LINEAR)
        canvas = np.zeros((in_h, in_w, 3), dtype=np.uint8)
        canvas[:new_h, :new_w, :] = resized
        blob = cv2.dnn.blobFromImage(
            canvas, 1.0 / 128.0, (in_w, in_h), (127.5, 127.5, 127.5), swapRB=True
        )
        outs = self.sess.run(None, {self.input_name: blob})

        fmc = len(self.strides)
        scores_list: list[np.ndarray] = []
        bboxes_list: list[np.ndarray] = []
        kpss_list: list[np.ndarray] = []

        for idx, stride in enumerate(self.strides):
            scores = outs[idx].reshape(-1)
            bbox_preds = outs[idx + fmc].reshape(-1, 4) * stride
            kps_preds = outs[idx + fmc * 2].reshape(-1, 10) * stride
            fm_h = in_h // stride
            fm_w = in_w // stride
            centers = self._get_anchor_centers(fm_h, fm_w, stride)

            pos_inds = np.where(scores >= DET_THRESH)[0]
            if pos_inds.size == 0:
                continue

            c = centers[pos_inds]
            bp = bbox_preds[pos_inds]
            kp = kps_preds[pos_inds]

            bboxes = np.stack(
                [c[:, 0] - bp[:, 0], c[:, 1] - bp[:, 1], c[:, 0] + bp[:, 2], c[:, 1] + bp[:, 3]],
                axis=-1,
            )
            kpss = np.empty((pos_inds.size, 5, 2), dtype=np.float32)
            for p in range(5):
                kpss[:, p, 0] = c[:, 0] + kp[:, p * 2]
                kpss[:, p, 1] = c[:, 1] + kp[:, p * 2 + 1]

            scores_list.append(scores[pos_inds])
            bboxes_list.append(bboxes)
            kpss_list.append(kpss)

        if not scores_list:
            return []

        all_scores = np.concatenate(scores_list, axis=0)
        all_bboxes = np.concatenate(bboxes_list, axis=0) / det_scale
        all_kpss = np.concatenate(kpss_list, axis=0) / det_scale

        order = all_scores.argsort()[::-1]
        pre_det = np.hstack([all_bboxes, all_scores[:, None]]).astype(np.float32)[order]
        all_kpss = all_kpss[order]
        keep = _nms(pre_det, NMS_THRESH)

        results: list[tuple[np.ndarray, float, np.ndarray]] = []
        for idx in keep:
            box = pre_det[idx, :4]
            score = float(pre_det[idx, 4])
            kps = all_kpss[idx]
            results.append((box, score, kps))
        return results


class ArcFaceEmbedder:
    def __init__(self, model_path: str) -> None:
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        opts.inter_op_num_threads = 1
        providers = [
            (
                "CUDAExecutionProvider",
                {
                    "device_id": 0,
                    "arena_extend_strategy": "kSameAsRequested",
                    "gpu_mem_limit": str(256 * 1024 * 1024),
                },
            ),
            "CPUExecutionProvider",
        ]
        self.sess = ort.InferenceSession(model_path, sess_options=opts, providers=providers)
        self.input_name = self.sess.get_inputs()[0].name

    def embed(self, img_bgr: np.ndarray, kps: np.ndarray) -> tuple[np.ndarray, np.ndarray] | None:
        mat, _ = cv2.estimateAffinePartial2D(
            kps.astype(np.float32), ARCFACE_DST, method=cv2.LMEDS
        )
        if mat is None:
            return None
        aligned = cv2.warpAffine(img_bgr, mat, (112, 112), borderValue=0.0)
        blob = cv2.dnn.blobFromImage(
            aligned, 1.0 / 127.5, (112, 112), (127.5, 127.5, 127.5), swapRB=True
        )
        feat = self.sess.run(None, {self.input_name: blob})[0].reshape(-1)
        return aligned, normalize_vec(feat)


@dataclass
class IdentityModel:
    id: str
    label: str
    threshold: float
    centroid: np.ndarray | None
    prototypes: list[np.ndarray] = field(default_factory=list)
    negatives: list[np.ndarray] = field(default_factory=list)
    sample_count: int = 0
    saved_vectors: list[np.ndarray] = field(default_factory=list)
    last_sample_sent_at: float = 0.0
    best_quality_sent: float = 0.0


@dataclass
class PendingCluster:
    cluster_id: str
    centroid: np.ndarray
    first_seen_mono: float
    last_seen_mono: float
    frames: list[dict] = field(default_factory=list)


@dataclass
class ActiveSighting:
    key: tuple[str, str]
    person_id: str | None
    group_id: str | None
    first_seen_iso: str
    last_seen_iso: str
    last_seen_mono: float
    frame_count: int = 0
    det_sum: float = 0.0
    det_peak: float = 0.0
    match_cos_sum: float = 0.0
    match_cos_count: int = 0
    match_conf_sum: float = 0.0
    match_conf_peak: float = 0.0
    match_conf_count: int = 0
    pending_sample: dict | None = None
    dirty: bool = True

    def add_observation(
        self,
        seen_iso: str,
        seen_mono: float,
        det_score: float,
        match_cos: float | None,
        match_conf: float | None,
        sample: dict | None,
    ) -> None:
        self.last_seen_iso = seen_iso
        self.last_seen_mono = seen_mono
        self.frame_count += 1
        self.det_sum += det_score
        self.det_peak = max(self.det_peak, det_score)
        if match_cos is not None and match_conf is not None:
            self.match_cos_sum += match_cos
            self.match_cos_count += 1
            self.match_conf_sum += match_conf
            self.match_conf_peak = max(self.match_conf_peak, match_conf)
            self.match_conf_count += 1
        if sample is not None:
            if (
                self.pending_sample is None
                or sample["qualityScore"] > self.pending_sample["qualityScore"]
            ):
                self.pending_sample = sample
        self.dirty = True

    def to_event(self) -> dict:
        ev: dict = {
            "kind": "sighting_upsert",
            "personId": self.person_id,
            "groupId": self.group_id,
            "firstSeenAt": self.first_seen_iso,
            "lastSeenAt": self.last_seen_iso,
            "frameCount": self.frame_count,
            "detScoreAvg": round(self.det_sum / max(1, self.frame_count), 4),
            "detScorePeak": round(self.det_peak, 4),
            "matchCosineAvg": (
                round(self.match_cos_sum / self.match_cos_count, 4)
                if self.match_cos_count > 0
                else None
            ),
            "matchConfidenceAvg": (
                round(self.match_conf_sum / self.match_conf_count, 4)
                if self.match_conf_count > 0
                else None
            ),
            "matchConfidencePeak": (
                round(self.match_conf_peak, 4) if self.match_conf_count > 0 else None
            ),
        }
        if self.pending_sample is not None:
            ev["sample"] = self.pending_sample
        return ev


def check_face_quality(
    img_bgr: np.ndarray,
    box: np.ndarray,
    kps: np.ndarray,
    aligned_112: np.ndarray,
) -> tuple[bool, float, list[float]]:
    h, w = img_bgr.shape[:2]
    x1, y1, x2, y2 = [float(v) for v in box]
    bw = x2 - x1
    bh = y2 - y1
    if bw < MIN_FACE_PX or bh < MIN_FACE_PX:
        return False, 0.0, []

    le, re, nose, ml, mr = kps
    eye_dist = float(np.linalg.norm(re - le))
    if eye_dist < 0.16 * bw:
        return False, 0.0, []
    eyes_y = 0.5 * (le[1] + re[1])
    mouth_y = 0.5 * (ml[1] + mr[1])
    if eyes_y >= mouth_y:
        return False, 0.0, []
    min_x = min(le[0], ml[0]) - 0.18 * bw
    max_x = max(re[0], mr[0]) + 0.18 * bw
    if nose[0] < min_x or nose[0] > max_x:
        return False, 0.0, []

    gray = cv2.cvtColor(aligned_112, cv2.COLOR_BGR2GRAY)
    lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    if lap_var < MIN_LAPLACIAN_VAR:
        return False, 0.0, []

    bbox_norm = [
        round(max(0.0, min(1.0, x1 / max(1, w))), 4),
        round(max(0.0, min(1.0, y1 / max(1, h))), 4),
        round(max(0.0, min(1.0, x2 / max(1, w))), 4),
        round(max(0.0, min(1.0, y2 / max(1, h))), 4),
    ]
    area_term = float(np.sqrt(max(1.0, bw * bh))) * 0.4
    quality_score = round(min(1000.0, lap_var * 0.35 + area_term), 2)
    return True, quality_score, bbox_norm


def encode_face_crop_b64(img_bgr: np.ndarray, box: np.ndarray) -> str | None:
    h, w = img_bgr.shape[:2]
    x1, y1, x2, y2 = [float(v) for v in box]
    bw = x2 - x1
    bh = y2 - y1
    cx = 0.5 * (x1 + x2)
    cy = 0.5 * (y1 + y2)
    side = max(bw, bh) * 1.45
    nx1 = max(0, int(round(cx - side * 0.5)))
    ny1 = max(0, int(round(cy - side * 0.55)))
    nx2 = min(w, int(round(cx + side * 0.5)))
    ny2 = min(h, int(round(cy + side * 0.45)))
    if nx2 - nx1 < 24 or ny2 - ny1 < 24:
        return None
    crop = img_bgr[ny1:ny2, nx1:nx2]
    resized = cv2.resize(crop, (160, 160), interpolation=cv2.INTER_AREA)
    ok, enc = cv2.imencode(".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), 82])
    if not ok:
        return None
    return base64.b64encode(enc.tobytes()).decode("ascii")


def score_identity(
    emb: np.ndarray, identity: IdentityModel
) -> tuple[float, float, bool]:
    c_sim = float(np.dot(emb, identity.centroid)) if identity.centroid is not None else 0.0
    if identity.prototypes:
        p_sim = max(float(np.dot(emb, p)) for p in identity.prototypes)
    else:
        p_sim = c_sim
    fused = (
        0.45 * c_sim + 0.55 * p_sim
        if identity.centroid is not None and identity.prototypes
        else (c_sim or p_sim)
    )
    if identity.negatives:
        neg_sim = max(float(np.dot(emb, n)) for n in identity.negatives)
        if neg_sim >= max(p_sim, fused) - 0.04:
            return fused, max(c_sim, p_sim), True
    return fused, max(c_sim, p_sim), False


def http_get_json(url: str) -> dict:
    req = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Authorization": f"Bearer {AUTH_TOKEN}",
            "User-Agent": "jetson-face-recog/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SEC) as resp:
        return json.loads(resp.read().decode("utf-8"))


def http_post_json(url: str, payload: dict) -> dict:
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {AUTH_TOKEN}",
            "Content-Type": "application/json",
            "User-Agent": "jetson-face-recog/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SEC) as resp:
        return json.loads(resp.read().decode("utf-8"))


def parse_identity_list(raw_list: list[dict], is_group: bool) -> dict[str, IdentityModel]:
    out: dict[str, IdentityModel] = {}
    for item in raw_list:
        iid = item["id"]
        centroid_raw = item.get("centroid")
        centroid = normalize_vec(np.array(centroid_raw, dtype=np.float32)) if centroid_raw else None
        protos = [normalize_vec(np.array(v, dtype=np.float32)) for v in item.get("prototypes", [])]
        negs = [normalize_vec(np.array(v, dtype=np.float32)) for v in item.get("negatives", [])]
        out[iid] = IdentityModel(
            id=iid,
            label=(
                f"Unidentified #{item['displayNumber']}"
                if is_group
                else item.get("name", "Person")
            ),
            threshold=GROUP_MATCH_THRESH if is_group else float(item.get("matchThreshold", 0.42)),
            centroid=centroid,
            prototypes=protos,
            negatives=negs,
            sample_count=int(item.get("sampleCount", len(protos))),
            saved_vectors=list(protos),
        )
    return out


def maybe_prepare_sample(
    identity: IdentityModel,
    emb: np.ndarray,
    det_score: float,
    match_cos: float | None,
    match_conf: float | None,
    quality_score: float,
    bbox_norm: list[float],
    img_bgr: np.ndarray,
    box: np.ndarray,
    now_mono: float,
    captured_iso: str,
    max_samples: int,
) -> dict | None:
    if identity.sample_count >= max_samples:
        return None

    need_sample = False
    if not identity.saved_vectors:
        need_sample = True
    elif now_mono - identity.last_sample_sent_at >= 10.0:
        max_sim = max(float(np.dot(emb, v)) for v in identity.saved_vectors)
        if max_sim < 0.85:
            need_sample = True
    elif (
        now_mono - identity.last_sample_sent_at >= 5.0
        and quality_score > identity.best_quality_sent * 1.25
    ):
        need_sample = True

    if not need_sample:
        return None

    crop_b64 = encode_face_crop_b64(img_bgr, box)
    if not crop_b64:
        return None

    identity.saved_vectors.append(emb)
    if len(identity.saved_vectors) > 25:
        identity.saved_vectors = identity.saved_vectors[-25:]
    identity.last_sample_sent_at = now_mono
    identity.best_quality_sent = max(identity.best_quality_sent, quality_score)
    identity.sample_count += 1

    return {
        "embedding": [round(float(x), 6) for x in emb.tolist()],
        "detScore": round(det_score, 4),
        "matchCosine": round(match_cos, 4) if match_cos is not None else None,
        "matchConfidence": round(match_conf, 4) if match_conf is not None else None,
        "qualityScore": quality_score,
        "bboxNorm": bbox_norm,
        "imageBase64": crop_b64,
        "capturedAt": captured_iso,
    }


def main() -> int:
    if not AUTH_TOKEN or len(AUTH_TOKEN) < 24:
        log("FATAL: FACE_INGEST_TOKEN / TELEMETRY_INGEST_TOKEN missing or too short")
        return 1

    log(f"Loading ONNX models from {MODEL_DIR} ...")
    detector = ScrfdDetector(DET_MODEL_PATH)
    embedder = ArcFaceEmbedder(REC_MODEL_PATH)
    log(
        f"Models ready. Detector={detector.sess.get_providers()[0]} "
        f"Embedder={embedder.sess.get_providers()[0]} ingest={FACE_INGEST_URL}"
    )

    sync_version: int | None = None
    people: dict[str, IdentityModel] = {}
    groups: dict[str, IdentityModel] = {}
    false_positives: list[tuple[np.ndarray, list[float] | None]] = []
    pending_clusters: dict[str, PendingCluster] = {}
    active_sightings: dict[tuple[str, str], ActiveSighting] = {}
    outbound_events: deque[dict] = deque(maxlen=500)

    last_mtime_ns = 0
    last_sync_at = 0.0
    last_flush_at = time.monotonic()
    next_retry_at = 0.0
    backoff_sec = 2.0
    last_stat_at = time.monotonic()
    frames_processed = 0
    faces_detected = 0

    def sync_from_vps(now_mono: float) -> None:
        nonlocal sync_version, people, groups, false_positives, last_sync_at
        qs = f"?since_version={sync_version}" if sync_version is not None else ""
        try:
            res = http_get_json(f"{FACE_SYNC_URL}{qs}")
            last_sync_at = now_mono
            ver = int(res.get("version", 1))
            if res.get("changed"):
                new_people = parse_identity_list(res.get("people", []), is_group=False)
                new_groups = parse_identity_list(res.get("unidentifiedGroups", []), is_group=True)
                # Preserve throttle state for continuing local identities.
                for pid, pm in new_people.items():
                    if pid in people:
                        pm.last_sample_sent_at = people[pid].last_sample_sent_at
                        pm.best_quality_sent = people[pid].best_quality_sent
                for gid, gm in new_groups.items():
                    if gid in groups:
                        gm.last_sample_sent_at = groups[gid].last_sample_sent_at
                        gm.best_quality_sent = groups[gid].best_quality_sent
                people = new_people
                groups = new_groups
                false_positives = [
                    (
                        normalize_vec(np.array(fp["embedding"], dtype=np.float32)),
                        fp.get("bboxNorm"),
                    )
                    for fp in res.get("falsePositives", [])
                ]
                sync_version = ver
                log(
                    f"Synced face model v{sync_version}: "
                    f"people={len(people)} groups={len(groups)} fp={len(false_positives)}"
                )
            elif sync_version is None:
                sync_version = ver
        except Exception as err:
            log(f"Face sync warning: {err}")
            last_sync_at = now_mono

    while running:
        now_mono = time.monotonic()

        if sync_version is None or now_mono - last_sync_at >= SYNC_INTERVAL_SEC:
            sync_from_vps(now_mono)

        # Expire stale local pending clusters.
        stale_pending = [
            cid
            for cid, pc in pending_clusters.items()
            if now_mono - pc.last_seen_mono > PENDING_TTL_SEC
        ]
        for cid in stale_pending:
            del pending_clusters[cid]

        # Read updated camera snapshot from tmpfs.
        try:
            st = os.stat(FRAME_PATH)
        except FileNotFoundError:
            st = None

        if st is not None and st.st_mtime_ns != last_mtime_ns:
            last_mtime_ns = st.st_mtime_ns
            img_bgr = cv2.imread(FRAME_PATH)
            if img_bgr is not None:
                frames_processed += 1
                captured_iso = datetime.now(timezone.utc).isoformat()
                detections = detector.detect(img_bgr)
                for box, det_score, kps in detections:
                    emb_res = embedder.embed(img_bgr, kps)
                    if emb_res is None:
                        continue
                    aligned_112, emb = emb_res
                    ok_qual, qual_score, bbox_norm = check_face_quality(
                        img_bgr, box, kps, aligned_112
                    )
                    if not ok_qual:
                        continue

                    # Skip known admin-marked false positives.
                    suppressed = False
                    for fp_emb, fp_box in false_positives:
                        sim = float(np.dot(emb, fp_emb))
                        if sim >= 0.72 or (
                            fp_box and sim >= 0.58 and bbox_iou(bbox_norm, fp_box) >= 0.45
                        ):
                            suppressed = True
                            break
                    if suppressed:
                        continue

                    faces_detected += 1

                    # 1. Match against named people.
                    best_person: IdentityModel | None = None
                    best_p_fused = -1.0
                    best_p_cos = 0.0
                    for pm in people.values():
                        fused, cos_val, blocked = score_identity(emb, pm)
                        if not blocked and fused >= pm.threshold and fused > best_p_fused:
                            best_p_fused = fused
                            best_p_cos = cos_val
                            best_person = pm

                    if best_person is not None:
                        conf = cosine_to_confidence(best_p_cos, best_person.threshold)
                        sample = maybe_prepare_sample(
                            best_person,
                            emb,
                            det_score,
                            best_p_cos,
                            conf,
                            qual_score,
                            bbox_norm,
                            img_bgr,
                            box,
                            now_mono,
                            captured_iso,
                            40,
                        )
                        skey = ("person", best_person.id)
                        sess = active_sightings.get(skey)
                        if sess is None or now_mono - sess.last_seen_mono > SESSION_GAP_SEC:
                            if sess is not None and sess.dirty:
                                outbound_events.append(sess.to_event())
                            sess = ActiveSighting(
                                key=skey,
                                person_id=best_person.id,
                                group_id=None,
                                first_seen_iso=captured_iso,
                                last_seen_iso=captured_iso,
                                last_seen_mono=now_mono,
                            )
                            active_sightings[skey] = sess
                        sess.add_observation(
                            captured_iso, now_mono, det_score, best_p_cos, conf, sample
                        )
                        continue

                    # 2. Match against existing unidentified groups.
                    best_group: IdentityModel | None = None
                    best_g_fused = -1.0
                    best_g_cos = 0.0
                    for gm in groups.values():
                        fused, cos_val, blocked = score_identity(emb, gm)
                        if not blocked and fused >= GROUP_MATCH_THRESH and fused > best_g_fused:
                            best_g_fused = fused
                            best_g_cos = cos_val
                            best_group = gm

                    if best_group is not None:
                        conf = cosine_to_confidence(best_g_cos, GROUP_MATCH_THRESH)
                        sample = maybe_prepare_sample(
                            best_group,
                            emb,
                            det_score,
                            best_g_cos,
                            conf,
                            qual_score,
                            bbox_norm,
                            img_bgr,
                            box,
                            now_mono,
                            captured_iso,
                            25,
                        )
                        skey = ("group", best_group.id)
                        sess = active_sightings.get(skey)
                        if sess is None or now_mono - sess.last_seen_mono > SESSION_GAP_SEC:
                            if sess is not None and sess.dirty:
                                outbound_events.append(sess.to_event())
                            sess = ActiveSighting(
                                key=skey,
                                person_id=None,
                                group_id=best_group.id,
                                first_seen_iso=captured_iso,
                                last_seen_iso=captured_iso,
                                last_seen_mono=now_mono,
                            )
                            active_sightings[skey] = sess
                        sess.add_observation(
                            captured_iso, now_mono, det_score, best_g_cos, conf, sample
                        )
                        continue

                    # 3. Buffer into pending cluster until confirmed across >= 2 quality frames.
                    best_pending: PendingCluster | None = None
                    best_pend_sim = -1.0
                    for pc in pending_clusters.values():
                        sim = float(np.dot(emb, pc.centroid))
                        if sim >= PENDING_MATCH_THRESH and sim > best_pend_sim:
                            best_pend_sim = sim
                            best_pending = pc

                    crop_b64 = encode_face_crop_b64(img_bgr, box)
                    obs = {
                        "emb": emb,
                        "detScore": det_score,
                        "qualScore": qual_score,
                        "bboxNorm": bbox_norm,
                        "cropB64": crop_b64,
                        "capturedIso": captured_iso,
                        "mono": now_mono,
                    }

                    if best_pending is None:
                        cid = str(uuid.uuid4())
                        pending_clusters[cid] = PendingCluster(
                            cluster_id=cid,
                            centroid=emb,
                            first_seen_mono=now_mono,
                            last_seen_mono=now_mono,
                            frames=[obs],
                        )
                    else:
                        best_pending.last_seen_mono = now_mono
                        best_pending.frames.append(obs)
                        best_pending.centroid = normalize_vec(
                            np.mean([f["emb"] for f in best_pending.frames], axis=0)
                        )
                        if len(best_pending.frames) >= PENDING_CONFIRM_FRAMES:
                            del pending_clusters[best_pending.cluster_id]
                            new_gid = best_pending.cluster_id
                            # Pick highest quality frame as seed crop.
                            best_f = max(best_pending.frames, key=lambda x: x["qualScore"])
                            new_gm = IdentityModel(
                                id=new_gid,
                                label="New Group",
                                threshold=GROUP_MATCH_THRESH,
                                centroid=best_pending.centroid,
                                prototypes=[best_f["emb"]],
                                saved_vectors=[best_f["emb"]],
                                sample_count=1 if best_f["cropB64"] else 0,
                                last_sample_sent_at=now_mono,
                                best_quality_sent=best_f["qualScore"],
                            )
                            groups[new_gid] = new_gm

                            seed_sample = None
                            if best_f["cropB64"]:
                                seed_sample = {
                                    "embedding": [
                                        round(float(x), 6) for x in best_f["emb"].tolist()
                                    ],
                                    "detScore": round(best_f["detScore"], 4),
                                    "matchCosine": None,
                                    "matchConfidence": None,
                                    "qualityScore": best_f["qualScore"],
                                    "bboxNorm": best_f["bboxNorm"],
                                    "imageBase64": best_f["cropB64"],
                                    "capturedAt": best_f["capturedIso"],
                                }

                            sess = ActiveSighting(
                                key=("group", new_gid),
                                person_id=None,
                                group_id=new_gid,
                                first_seen_iso=best_pending.frames[0]["capturedIso"],
                                last_seen_iso=best_pending.frames[-1]["capturedIso"],
                                last_seen_mono=now_mono,
                            )
                            for fr in best_pending.frames:
                                sim = float(np.dot(fr["emb"], best_f["emb"]))
                                is_seed = fr is best_f
                                sess.add_observation(
                                    fr["capturedIso"],
                                    fr["mono"],
                                    fr["detScore"],
                                    None if is_seed else sim,
                                    None if is_seed else cosine_to_confidence(sim, GROUP_MATCH_THRESH),
                                    seed_sample if is_seed else None,
                                )
                            active_sightings[("group", new_gid)] = sess
                            outbound_events.append(sess.to_event())
                            sess.frame_count = 0
                            sess.det_sum = 0.0
                            sess.det_peak = 0.0
                            sess.match_cos_sum = 0.0
                            sess.match_cos_count = 0
                            sess.match_conf_sum = 0.0
                            sess.match_conf_peak = 0.0
                            sess.match_conf_count = 0
                            sess.pending_sample = None
                            sess.dirty = False

        # Flush dirty / expired sightings every FLUSH_INTERVAL_SEC.
        if now_mono - last_flush_at >= FLUSH_INTERVAL_SEC:
            expired_keys: list[tuple[str, str]] = []
            for skey, sess in active_sightings.items():
                if sess.dirty and sess.frame_count > 0:
                    outbound_events.append(sess.to_event())
                    sess.frame_count = 0
                    sess.det_sum = 0.0
                    sess.det_peak = 0.0
                    sess.match_cos_sum = 0.0
                    sess.match_cos_count = 0
                    sess.match_conf_sum = 0.0
                    sess.match_conf_peak = 0.0
                    sess.match_conf_count = 0
                    sess.pending_sample = None
                    sess.dirty = False
                if now_mono - sess.last_seen_mono > SESSION_GAP_SEC:
                    expired_keys.append(skey)
            for k in expired_keys:
                del active_sightings[k]
            last_flush_at = now_mono

        if outbound_events and now_mono >= next_retry_at:
            batch = [outbound_events[i] for i in range(min(len(outbound_events), 25))]
            try:
                resp = http_post_json(FACE_INGEST_URL, {"events": batch})
                for _ in range(len(batch)):
                    outbound_events.popleft()
                backoff_sec = 2.0
                next_retry_at = 0.0
                log(
                    f"Ingested batch={len(batch)} samples={resp.get('insertedSamples')} "
                    f"sightings={resp.get('upsertedSightings')}"
                )
            except (urllib.error.URLError, urllib.error.HTTPError, RuntimeError, OSError) as err:
                log(f"Face ingest retry (queued={len(outbound_events)}): {err}")
                next_retry_at = now_mono + backoff_sec
                backoff_sec = min(30.0, backoff_sec * 2.0)

        if now_mono - last_stat_at >= 300.0:
            log(
                f"Heartbeat: frames={frames_processed} faces={faces_detected} "
                f"people={len(people)} groups={len(groups)} queued={len(outbound_events)}"
            )
            last_stat_at = now_mono

        time.sleep(POLL_INTERVAL_SEC)

    for sess in active_sightings.values():
        if sess.dirty and sess.frame_count > 0:
            outbound_events.append(sess.to_event())
    if outbound_events:
        try:
            http_post_json(FACE_INGEST_URL, {"events": list(outbound_events)[:25]})
        except Exception:
            pass

    log("Jetson face recognition stopped cleanly.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
