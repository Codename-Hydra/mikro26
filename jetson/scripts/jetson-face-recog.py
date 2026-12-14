#!/usr/bin/env python3
"""Jetson Orin GPU face detection, alignment, clustering, and continuous-learning client."""

import base64
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
import re
import signal
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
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
DET_THRESH = float(os.environ.get("FACE_DET_THRESH", "0.50"))
NMS_THRESH = float(os.environ.get("FACE_NMS_THRESH", "0.40"))
MIN_FACE_PX = int(os.environ.get("FACE_MIN_PX", "20"))
MIN_LAPLACIAN_VAR = float(os.environ.get("FACE_MIN_LAPLACIAN_VAR", "35.0"))
LONG_RANGE_TILES = (
    os.environ.get("FACE_LONG_RANGE_TILES", "1").strip().lower()
    not in ("0", "false", "no")
)
GROUP_MATCH_THRESH = 0.48
PENDING_MATCH_THRESH = 0.50
PENDING_CONFIRM_FRAMES = 2
PENDING_TTL_SEC = float(os.environ.get("FACE_PENDING_TTL_SEC", "25.0"))

SERVO_API_TOKEN = (
    os.environ.get("SERVO_API_TOKEN", "").strip()
    or AUTH_TOKEN
)
SERVO_STATUS_URL = os.environ.get(
    "SERVO_STATUS_URL",
    f"http://127.0.0.1:{os.environ.get('SERVO_API_PORT', '8765').strip() or '8765'}/status",
).strip()
SERVO_STILL_GATE = (
    os.environ.get("SERVO_STILL_GATE", "1").strip().lower()
    not in ("0", "false", "no")
)
SERVO_SETTLE_SEC = float(os.environ.get("SERVO_SETTLE_SEC", "0.35"))
SERVO_STATUS_POLL_SEC = float(os.environ.get("SERVO_STATUS_POLL_SEC", "0.15"))

FACE_API_HOST = os.environ.get("FACE_API_HOST", "0.0.0.0").strip() or "0.0.0.0"
FACE_API_PORT = int(os.environ.get("FACE_API_PORT", "8775"))
MAX_INFER_IMAGE_BYTES = 8 * 1024 * 1024
BIOMETRIC_TTL_SEC = 600.0
MAX_STORED_BIOMETRIC_SESSIONS = 3
BIOMETRIC_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE
)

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

    def _detect_single(
        self, img_bgr: np.ndarray, det_thresh: float = DET_THRESH
    ) -> list[tuple[np.ndarray, float, np.ndarray]]:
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

        interp = cv2.INTER_CUBIC if det_scale > 1.0 else cv2.INTER_LINEAR
        resized = cv2.resize(img_bgr, (new_w, new_h), interpolation=interp)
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

            pos_inds = np.where(scores >= det_thresh)[0]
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
        results.sort(key=lambda item: item[1], reverse=True)
        return results

    @staticmethod
    def _build_search_tiles(orig_w: int, orig_h: int) -> list[tuple[int, int, int, int]]:
        tiles: list[tuple[int, int, int, int]] = [(0, 0, orig_w, orig_h)]
        if not LONG_RANGE_TILES or orig_w < 800 or orig_h < 540:
            return tiles
        # Two overlapping full-height square tiles (~0.89x on 720p vs 0.50x full-frame).
        sq = min(orig_w, orig_h)
        if sq >= 480 and orig_w > sq:
            tiles.append((0, 0, sq, sq))
            tiles.append((orig_w - sq, 0, orig_w, sq))
        # Three overlapping zoomed tiles across standing/seated headroom band (~1.33x on 720p).
        zoom_sz = max(384, min(sq, int(round(orig_h * 0.67))))
        if orig_w >= zoom_sz + 160:
            y0 = max(0, min(orig_h - zoom_sz, int(round(orig_h * 0.11))))
            y1 = y0 + zoom_sz
            mid_x = max(0, (orig_w - zoom_sz) // 2)
            tiles.append((0, y0, zoom_sz, y1))
            tiles.append((mid_x, y0, mid_x + zoom_sz, y1))
            tiles.append((orig_w - zoom_sz, y0, orig_w, y1))
        return tiles

    def detect(
        self,
        img_bgr: np.ndarray,
        det_thresh: float = DET_THRESH,
        multi_scale: bool = True,
    ) -> list[tuple[np.ndarray, float, np.ndarray]]:
        orig_h, orig_w = img_bgr.shape[:2]
        if not multi_scale or not LONG_RANGE_TILES:
            return self._detect_single(img_bgr, det_thresh=det_thresh)

        tiles = self._build_search_tiles(orig_w, orig_h)
        if len(tiles) <= 1:
            return self._detect_single(img_bgr, det_thresh=det_thresh)

        cand_boxes: list[np.ndarray] = []
        cand_scores: list[float] = []
        cand_kpss: list[np.ndarray] = []
        margin = 4.0
        for x0, y0, x1, y1 in tiles:
            crop = img_bgr if (x0 == 0 and y0 == 0 and x1 == orig_w and y1 == orig_h) else img_bgr[y0:y1, x0:x1]
            cw = x1 - x0
            ch = y1 - y0
            is_full = x0 == 0 and y0 == 0 and x1 == orig_w and y1 == orig_h
            for box, score, kps in self._detect_single(crop, det_thresh=det_thresh):
                if not is_full:
                    # Skip detections clipped against an interior tile edge; an adjacent tile sees the full face.
                    if (
                        (x0 > 0 and box[0] <= margin)
                        or (y0 > 0 and box[1] <= margin)
                        or (x1 < orig_w and box[2] >= cw - margin)
                        or (y1 < orig_h and box[3] >= ch - margin)
                    ):
                        continue
                mapped_box = box.copy()
                mapped_box[0] += x0
                mapped_box[1] += y0
                mapped_box[2] += x0
                mapped_box[3] += y0
                mapped_kps = kps.copy()
                mapped_kps[:, 0] += x0
                mapped_kps[:, 1] += y0
                cand_boxes.append(mapped_box)
                cand_scores.append(score)
                cand_kpss.append(mapped_kps)

        if not cand_boxes:
            return []

        all_boxes = np.stack(cand_boxes, axis=0).astype(np.float32)
        all_scores = np.array(cand_scores, dtype=np.float32)
        all_kpss = np.stack(cand_kpss, axis=0).astype(np.float32)
        order = all_scores.argsort()[::-1]
        pre_det = np.hstack([all_boxes, all_scores[:, None]]).astype(np.float32)[order]
        all_kpss = all_kpss[order]
        keep = _nms(pre_det, NMS_THRESH)

        results: list[tuple[np.ndarray, float, np.ndarray]] = []
        for idx in keep:
            box = pre_det[idx, :4]
            score = float(pre_det[idx, 4])
            kps = all_kpss[idx]
            results.append((box, score, kps))
        results.sort(key=lambda item: item[1], reverse=True)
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
        aligned = cv2.warpAffine(
            img_bgr, mat, (112, 112), flags=cv2.INTER_CUBIC, borderValue=0.0
        )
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


def evaluate_face_metrics(
    img_bgr: np.ndarray,
    box: np.ndarray,
    det_score: float,
    kps: np.ndarray,
    aligned_112: np.ndarray,
) -> dict:
    h, w = img_bgr.shape[:2]
    x1, y1, x2, y2 = [float(v) for v in box]
    bw = max(0.0, x2 - x1)
    bh = max(0.0, y2 - y1)

    le, re, nose, ml, mr = kps
    eye_dist = float(np.linalg.norm(re - le))
    eye_dist_ratio = eye_dist / max(1.0, bw)
    eyes_y = 0.5 * (le[1] + re[1])
    mouth_y = 0.5 * (ml[1] + mr[1])
    min_x = min(le[0], ml[0]) - 0.18 * bw
    max_x = max(re[0], mr[0]) + 0.18 * bw
    pose_ok = bool((eyes_y < mouth_y) and (min_x <= nose[0] <= max_x))

    gray = cv2.cvtColor(aligned_112, cv2.COLOR_BGR2GRAY)
    lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    min_dim = min(bw, bh)
    if min_dim >= 56.0:
        effective_min_lap = MIN_LAPLACIAN_VAR
    else:
        scale_factor = min(1.0, max(0.30, min_dim / 56.0))
        effective_min_lap = max(6.0, round(MIN_LAPLACIAN_VAR * (scale_factor ** 2.0), 1))

    issues: list[str] = []
    if bw < MIN_FACE_PX or bh < MIN_FACE_PX:
        issues.append(
            f"Face box {int(round(bw))}x{int(round(bh))}px is smaller than {MIN_FACE_PX}px minimum"
        )
    if eye_dist_ratio < 0.16:
        issues.append(
            f"Inter-ocular ratio {eye_dist_ratio:.2f} < 0.16 (extreme profile/tiny face)"
        )
    if not pose_ok:
        issues.append("Extreme head yaw/roll landmark geometry")
    if lap_var < effective_min_lap:
        issues.append(
            f"Laplacian sharpness {lap_var:.1f} < {effective_min_lap:.1f} (blurry crop)"
        )
    if det_score < DET_THRESH:
        issues.append(
            f"Detection score {det_score:.2f} < {DET_THRESH:.2f} live Jetson gate"
        )

    passed_live_det_gate = bool(det_score >= DET_THRESH)
    passed_live_quality_gate = bool(
        bw >= MIN_FACE_PX
        and bh >= MIN_FACE_PX
        and eye_dist_ratio >= 0.16
        and pose_ok
        and lap_var >= effective_min_lap
    )

    bbox_px = [round(x1, 1), round(y1, 1), round(x2, 1), round(y2, 1)]
    bbox_norm = [
        round(max(0.0, min(1.0, x1 / max(1, w))), 4),
        round(max(0.0, min(1.0, y1 / max(1, h))), 4),
        round(max(0.0, min(1.0, x2 / max(1, w))), 4),
        round(max(0.0, min(1.0, y2 / max(1, h))), 4),
    ]
    landmarks_px = [[round(float(p[0]), 1), round(float(p[1]), 1)] for p in kps]
    landmarks_norm = [
        [
            round(max(0.0, min(1.0, float(p[0]) / max(1, w))), 4),
            round(max(0.0, min(1.0, float(p[1]) / max(1, h))), 4),
        ]
        for p in kps
    ]
    area_term = float(np.sqrt(max(1.0, bw * bh))) * 0.4
    quality_score = round(min(1000.0, lap_var * 0.35 + area_term), 2)

    return {
        "bboxPx": bbox_px,
        "bboxNorm": bbox_norm,
        "landmarksPx": landmarks_px,
        "landmarksNorm": landmarks_norm,
        "faceWidthPx": round(bw, 1),
        "faceHeightPx": round(bh, 1),
        "eyeDistRatio": round(eye_dist_ratio, 4),
        "poseOk": pose_ok,
        "laplacianVar": round(lap_var, 2),
        "qualityScore": quality_score,
        "passedLiveDetGate": passed_live_det_gate,
        "passedLiveQualityGate": passed_live_quality_gate,
        "qualityIssues": issues,
    }


def check_face_quality(
    img_bgr: np.ndarray,
    box: np.ndarray,
    kps: np.ndarray,
    aligned_112: np.ndarray,
) -> tuple[bool, float, list[float]]:
    metrics = evaluate_face_metrics(img_bgr, box, DET_THRESH, kps, aligned_112)
    if not metrics["passedLiveQualityGate"]:
        return False, 0.0, []
    return True, metrics["qualityScore"], metrics["bboxNorm"]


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
    if nx2 - nx1 < 16 or ny2 - ny1 < 16:
        return None
    crop = img_bgr[ny1:ny2, nx1:nx2]
    interp = cv2.INTER_CUBIC if min(crop.shape[0], crop.shape[1]) < 160 else cv2.INTER_AREA
    resized = cv2.resize(crop, (160, 160), interpolation=interp)
    ok, enc = cv2.imencode(".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), 82])
    if not ok:
        return None
    return base64.b64encode(enc.tobytes()).decode("ascii")


def encode_aligned_b64(aligned_112: np.ndarray) -> str | None:
    ok, enc = cv2.imencode(".jpg", aligned_112, [int(cv2.IMWRITE_JPEG_QUALITY), 88])
    if not ok:
        return None
    return base64.b64encode(enc.tobytes()).decode("ascii")


def _clamp01(v: float) -> float:
    return max(0.0, min(1.0, float(v)))


def score_biometric_face(
    img_bgr: np.ndarray,
    box: np.ndarray,
    det_score: float,
    kps: np.ndarray,
) -> dict | None:
    h, w = img_bgr.shape[:2]
    x1, y1, x2, y2 = [float(v) for v in box]
    bw = x2 - x1
    bh = y2 - y1
    if bw < 40.0 or bh < 40.0 or det_score < 0.55:
        return None

    le, re_pt, nose, ml, mr = kps
    if float(re_pt[0]) <= float(le[0]):
        return None
    eyes_y = 0.5 * (float(le[1]) + float(re_pt[1]))
    mouth_y = 0.5 * (float(ml[1]) + float(mr[1]))
    if eyes_y >= mouth_y:
        return None

    # 1. Detection confidence sub-score (20%)
    det_sub = _clamp01((float(det_score) - 0.50) / 0.42) * 100.0

    # 2. Frontal pose symmetry & tilt sub-score (25%)
    roll_deg = abs(
        math.degrees(
            math.atan2(float(re_pt[1]) - float(le[1]), max(1.0, float(re_pt[0]) - float(le[0])))
        )
    )
    roll_sub = _clamp01(1.0 - max(0.0, roll_deg - 2.0) / 16.0)

    eye_dx = max(1.0, float(re_pt[0]) - float(le[0]))
    yaw_ratio = (float(nose[0]) - float(le[0])) / eye_dx
    yaw_err = abs(yaw_ratio - 0.50)
    yaw_sub = _clamp01(1.0 - max(0.0, yaw_err - 0.04) / 0.24)

    em_dy = max(1.0, mouth_y - eyes_y)
    pitch_ratio = (float(nose[1]) - eyes_y) / em_dy
    pitch_err = abs(pitch_ratio - 0.48)
    pitch_sub = _clamp01(1.0 - max(0.0, pitch_err - 0.05) / 0.25)

    pose_sub = (0.40 * yaw_sub + 0.35 * roll_sub + 0.25 * pitch_sub) * 100.0

    # 3. Sharpness & 5. Lighting from grayscale face ROI (25% + 15%)
    rx1 = max(0, int(round(x1)))
    ry1 = max(0, int(round(y1)))
    rx2 = min(w, int(round(x2)))
    ry2 = min(h, int(round(y2)))
    if rx2 - rx1 < 24 or ry2 - ry1 < 24:
        return None
    roi = cv2.resize(img_bgr[ry1:ry2, rx1:rx2], (160, 160), interpolation=cv2.INTER_AREA)
    gray_roi = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
    lap_var = float(cv2.Laplacian(gray_roi, cv2.CV_64F).var())
    sharpness_sub = _clamp01((lap_var - 35.0) / 220.0) * 100.0

    mean_luma = float(gray_roi.mean())
    contrast_std = float(gray_roi.std())
    if 95.0 <= mean_luma <= 175.0:
        luma_sub = 1.0
    elif mean_luma < 95.0:
        luma_sub = _clamp01(1.0 - (95.0 - mean_luma) / 65.0)
    else:
        luma_sub = _clamp01(1.0 - (mean_luma - 175.0) / 65.0)
    contrast_sub = _clamp01((contrast_std - 12.0) / 26.0)
    lighting_sub = (0.65 * luma_sub + 0.35 * contrast_sub) * 100.0

    # 4. Resolution & edge margin framing sub-score (15%)
    face_px = min(bw, bh)
    res_sub = _clamp01((face_px - 48.0) / 140.0)
    edge_margin_ok = bool(
        x1 >= 0.04 * bw
        and y1 >= 0.10 * bh
        and (w - x2) >= 0.04 * bw
        and (h - y2) >= 0.06 * bh
    )
    edge_sub = 1.0 if edge_margin_ok else 0.35
    framing_sub = (0.65 * res_sub + 0.35 * edge_sub) * 100.0

    overall = round(
        0.20 * det_sub
        + 0.25 * pose_sub
        + 0.25 * sharpness_sub
        + 0.15 * framing_sub
        + 0.15 * lighting_sub,
        1,
    )
    if overall >= 85.0:
        grade = "Excellent"
    elif overall >= 75.0:
        grade = "Good"
    elif overall >= 60.0:
        grade = "Acceptable"
    else:
        grade = "Fair"

    return {
        "score": overall,
        "grade": grade,
        "subScores": {
            "det": round(det_sub, 1),
            "pose": round(pose_sub, 1),
            "sharpness": round(sharpness_sub, 1),
            "framing": round(framing_sub, 1),
            "lighting": round(lighting_sub, 1),
        },
        "detScore": round(float(det_score), 4),
        "rollDeg": round(roll_deg, 2),
        "yawErr": round(yaw_err, 3),
        "pitchErr": round(pitch_err, 3),
        "laplacianVar": round(lap_var, 2),
        "faceWidthPx": round(bw, 1),
        "faceHeightPx": round(bh, 1),
        "meanLuma": round(mean_luma, 1),
        "contrastStd": round(contrast_std, 1),
        "edgeMarginOk": edge_margin_ok,
        "bboxNorm": [
            round(max(0.0, min(1.0, x1 / max(1, w))), 4),
            round(max(0.0, min(1.0, y1 / max(1, h))), 4),
            round(max(0.0, min(1.0, x2 / max(1, w))), 4),
            round(max(0.0, min(1.0, y2 / max(1, h))), 4),
        ],
    }


def encode_biometric_portrait_jpg(
    img_bgr: np.ndarray, box: np.ndarray, kps: np.ndarray
) -> bytes | None:
    h, w = img_bgr.shape[:2]
    x1, y1, x2, y2 = [float(v) for v in box]
    bw = max(1.0, x2 - x1)
    bh = max(1.0, y2 - y1)
    cx = 0.5 * (x1 + x2)
    eyes_y = 0.5 * (float(kps[0][1]) + float(kps[1][1]))

    crop_h = min(float(h), max(bw, bh) * 2.15)
    crop_w = crop_h * 0.80
    if crop_w > float(w):
        crop_w = float(w)
        crop_h = crop_w * 1.25
        if crop_h > float(h):
            crop_h = float(h)
            crop_w = crop_h * 0.80

    ny1 = max(0.0, min(float(h) - crop_h, eyes_y - 0.40 * crop_h))
    nx1 = max(0.0, min(float(w) - crop_w, cx - 0.50 * crop_w))
    ix1 = max(0, int(round(nx1)))
    iy1 = max(0, int(round(ny1)))
    ix2 = min(w, int(round(nx1 + crop_w)))
    iy2 = min(h, int(round(ny1 + crop_h)))
    if ix2 - ix1 < 24 or iy2 - iy1 < 24:
        return None
    crop = img_bgr[iy1:iy2, ix1:ix2]
    interp = cv2.INTER_CUBIC if crop.shape[0] < 600 else cv2.INTER_AREA
    portrait = cv2.resize(crop, (480, 600), interpolation=interp)
    ok, enc = cv2.imencode(".jpg", portrait, [int(cv2.IMWRITE_JPEG_QUALITY), 95])
    if not ok:
        return None
    return enc.tobytes()


def encode_full_frame_jpg(img_bgr: np.ndarray) -> bytes | None:
    ok, enc = cv2.imencode(".jpg", img_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 92])
    if not ok:
        return None
    return enc.tobytes()


@dataclass
class BiometricCaptureSession:
    id: str
    status: str  # "capturing" | "completed" | "no_face"
    stop_reason: str | None
    started_at: float
    started_mono: float
    completed_at: float | None
    expires_at: float | None
    target_score: float
    max_duration_sec: float
    settle_sec: float
    frames_analyzed: int = 0
    faces_evaluated: int = 0
    current_score: float | None = None
    current_face_count: int = 0
    best_score: float = -1.0
    best_revision: int = 0
    best_updated_mono: float = 0.0
    best_captured_iso: str | None = None
    best_metrics: dict | None = None
    best_portrait_jpg: bytes | None = None
    best_full_jpg: bytes | None = None
    best_embedding: list[float] | None = None
    best_embedding_stats: dict | None = None
    last_frame_mtime_ns: int = 0

    def to_public_dict(self, now_epoch: float, now_mono: float) -> dict:
        elapsed = (
            max(0.0, (self.completed_at - self.started_at))
            if self.completed_at is not None
            else max(0.0, now_mono - self.started_mono)
        )
        remaining_cap = (
            max(0.0, self.max_duration_sec - elapsed)
            if self.status == "capturing"
            else 0.0
        )
        expires_iso = (
            datetime.fromtimestamp(self.expires_at, tz=timezone.utc).isoformat()
            if self.expires_at is not None
            else None
        )
        expires_in = (
            max(0, int(round(self.expires_at - now_epoch)))
            if self.expires_at is not None
            else None
        )
        has_img = self.best_portrait_jpg is not None
        return {
            "id": self.id,
            "status": self.status,
            "stopReason": self.stop_reason,
            "startedAt": datetime.fromtimestamp(
                self.started_at, tz=timezone.utc
            ).isoformat(),
            "completedAt": (
                datetime.fromtimestamp(self.completed_at, tz=timezone.utc).isoformat()
                if self.completed_at is not None
                else None
            ),
            "expiresAt": expires_iso,
            "expiresInSec": expires_in,
            "ttlSec": int(BIOMETRIC_TTL_SEC),
            "targetScore": self.target_score,
            "maxDurationSec": self.max_duration_sec,
            "settleSec": self.settle_sec,
            "elapsedSec": round(elapsed, 1),
            "remainingCaptureSec": round(remaining_cap, 1),
            "framesAnalyzed": self.frames_analyzed,
            "facesEvaluated": self.faces_evaluated,
            "currentScore": self.current_score,
            "currentFaceCount": self.current_face_count,
            "bestScore": round(self.best_score, 1) if self.best_score >= 0.0 else None,
            "bestRevision": self.best_revision,
            "bestCapturedAt": self.best_captured_iso,
            "bestMetrics": self.best_metrics,
            "hasBestImage": has_img,
            "portraitBytes": len(self.best_portrait_jpg) if self.best_portrait_jpg else 0,
            "fullFrameBytes": len(self.best_full_jpg) if self.best_full_jpg else 0,
            "hasEmbedding": self.best_embedding is not None,
            "embeddingDim": len(self.best_embedding) if self.best_embedding else 0,
            "embeddingStats": self.best_embedding_stats,
        }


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


def _detect_local_ipv4() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.168.1.1", 80))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except Exception:
        pass
    return "192.168.1.122"


def _read_varint(buf: bytes, i: int) -> tuple[int, int]:
    shift = 0
    val = 0
    while i < len(buf):
        b = buf[i]
        i += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, i
        shift += 7
    return val, i


def _iter_fields(buf: bytes):
    i = 0
    n = len(buf)
    while i < n:
        tag, i = _read_varint(buf, i)
        fn = tag >> 3
        wt = tag & 7
        if wt == 0:
            v, i = _read_varint(buf, i)
            yield fn, wt, v
        elif wt == 1:
            yield fn, wt, buf[i : i + 8]
            i += 8
        elif wt == 2:
            length, i = _read_varint(buf, i)
            yield fn, wt, buf[i : i + length]
            i += length
        elif wt == 5:
            yield fn, wt, buf[i : i + 4]
            i += 4
        else:
            break


def _parse_attr(buf: bytes) -> tuple[str, list[int], int | None]:
    name = ""
    ints: list[int] = []
    ival: int | None = None
    for fn, wt, v in _iter_fields(buf):
        if fn == 1 and wt == 2:
            name = v.decode("utf-8", "ignore")
        elif fn == 3 and wt == 0:
            ival = int(v)
        elif fn == 8 and wt == 0:
            ints.append(int(v))
        elif fn == 8 and wt == 2:
            j = 0
            while j < len(v):
                x, j = _read_varint(v, j)
                ints.append(int(x))
    return name, ints, ival


def _classify_scrfd_stage(idx: int, op: str, weight_shape: list[int] | None) -> str:
    if idx < 4:
        return "Stem (640x640 -> 160x160)"
    if idx < 38:
        return "Backbone Stages 1-4 (MobileNetV1-0.25x)"
    if idx < 56:
        return "PAFPN Neck (Lateral 1x1 + Top-Down + Bottom-Up)"
    if op in ("Conv", "Relu") and weight_shape and len(weight_shape) == 4:
        out_c = weight_shape[0]
        if out_c in (2, 8, 20):
            return "Detection Heads (Score/Box/5-Landmark)"
    if op in ("Transpose", "Reshape", "Sigmoid", "Gather", "Slice", "Concat"):
        return "Multi-Scale Output Heads (s=8,16,32)"
    return "Head Context Blocks (SSH)"


def _classify_mbf_stage(idx: int, total: int, op: str) -> str:
    if idx <= 3:
        return "Stem Conv 3x3 + DWConv (112x112 -> 56x56)"
    if op in ("Flatten", "Gemm", "BatchNormalization") or idx >= total - 5:
        return "GDConv 7x7 + BNNeck + FC-512 Projection"
    if idx < 22:
        return "Stage 2 Inverted Residual Bottlenecks (28x28)"
    if idx < 64:
        return "Stage 3 Inverted Residual Bottlenecks (14x14)"
    return "Stage 4 Inverted Residual Bottlenecks (7x7)"


def _inspect_single_onnx(
    model_id: str,
    path: str,
    display_name: str,
    role: str,
    sess: ort.InferenceSession,
) -> dict:
    with open(path, "rb") as f:
        data = f.read()
    ir_version = 0
    opset_version = 11
    graph = b""

    for fn, wt, v in _iter_fields(data):
        if fn == 1 and wt == 0:
            ir_version = int(v)
        elif fn == 7 and wt == 2:
            graph = v
        elif fn == 8 and wt == 2:
            dom = ""
            ver = 0
            for f2, w2, v2 in _iter_fields(v):
                if f2 == 1 and w2 == 2:
                    dom = v2.decode("utf-8", "ignore")
                elif f2 == 2 and w2 == 0:
                    ver = int(v2)
            if dom == "" or dom == "ai.onnx":
                opset_version = ver

    init_dims: dict[str, list[int]] = {}
    init_params: dict[str, int] = {}
    raw_nodes: list[dict] = []
    op_counts: dict[str, int] = {}

    for fn, wt, v in _iter_fields(graph):
        if fn == 5 and wt == 2:
            dims: list[int] = []
            tname = ""
            for f2, w2, v2 in _iter_fields(v):
                if f2 == 1 and w2 == 0:
                    dims.append(int(v2))
                elif f2 == 1 and w2 == 2:
                    j = 0
                    while j < len(v2):
                        d, j = _read_varint(v2, j)
                        dims.append(int(d))
                elif f2 == 8 and w2 == 2:
                    tname = v2.decode("utf-8", "ignore")
            c = 1
            for d in dims:
                c *= d
            if tname:
                init_dims[tname] = dims
                init_params[tname] = c if dims else 0
        elif fn == 1 and wt == 2:
            inputs: list[str] = []
            name = ""
            op_type = ""
            attrs: dict[str, object] = {}
            for f2, w2, v2 in _iter_fields(v):
                if f2 == 1 and w2 == 2:
                    inputs.append(v2.decode("utf-8", "ignore"))
                elif f2 == 3 and w2 == 2:
                    name = v2.decode("utf-8", "ignore")
                elif f2 == 4 and w2 == 2:
                    op_type = v2.decode("utf-8", "ignore")
                elif f2 == 5 and w2 == 2:
                    aname, aints, aival = _parse_attr(v2)
                    if aname:
                        attrs[aname] = aints if aints else aival
            op_counts[op_type] = op_counts.get(op_type, 0) + 1
            raw_nodes.append(
                {
                    "name": name or f"{op_type}_{len(raw_nodes)}",
                    "opType": op_type,
                    "inputs": inputs,
                    "attrs": attrs,
                }
            )

    param_by_op: dict[str, int] = {}
    layers: list[dict] = []
    total_nodes = len(raw_nodes)
    total_params = sum(init_params.values())

    for idx, node in enumerate(raw_nodes):
        op = node["opType"]
        attrs = node["attrs"]
        weight_shape: list[int] | None = None
        node_param_count = 0
        for inp in node["inputs"][1:]:
            node_param_count += init_params.get(inp, 0)
            if weight_shape is None and inp in init_dims and len(init_dims[inp]) >= 2:
                weight_shape = init_dims[inp]
        if node_param_count > 0:
            param_by_op[op] = param_by_op.get(op, 0) + node_param_count

        summary = op
        if op == "Conv" and weight_shape and len(weight_shape) == 4:
            out_c, in_pg, kh, kw = weight_shape
            group = attrs.get("group") or 1
            strides = attrs.get("strides") or [1, 1]
            stride = strides[0] if isinstance(strides, list) and strides else 1
            in_c = in_pg * int(group)
            prefix = "DWConv" if int(group) > 1 and int(group) == out_c else "Conv"
            summary = f"{prefix} {in_c}->{out_c} ({kh}x{kw}, s={stride})"
        elif op == "Gemm" and weight_shape and len(weight_shape) == 2:
            d0, d1 = weight_shape
            trans_b = attrs.get("transB") or 0
            in_f, out_f = (d1, d0) if trans_b else (d0, d1)
            summary = f"Linear {in_f}->{out_f}"
        elif op == "BatchNormalization" and weight_shape is None:
            bn_dims = [
                init_dims[i][0]
                for i in node["inputs"][1:]
                if i in init_dims and init_dims[i]
            ]
            if bn_dims:
                summary = f"BatchNorm (C={bn_dims[0]})"
        elif op == "PRelu":
            prelu_dims = [init_dims[i] for i in node["inputs"][1:] if i in init_dims]
            if prelu_dims:
                summary = f"PRelu {prelu_dims[0]}"

        stage = (
            _classify_scrfd_stage(idx, op, weight_shape)
            if model_id == "scrfd_500m"
            else _classify_mbf_stage(idx, total_nodes, op)
        )

        layers.append(
            {
                "index": idx,
                "name": node["name"],
                "opType": op,
                "stage": stage,
                "weightShape": weight_shape,
                "paramCount": int(node_param_count),
                "summary": summary,
            }
        )

    sess_inputs = [
        {"name": i.name, "shape": [str(d) for d in i.shape], "type": i.type}
        for i in sess.get_inputs()
    ]
    sess_outputs = [
        {"name": o.name, "shape": [str(d) for d in o.shape], "type": o.type}
        for o in sess.get_outputs()
    ]

    return {
        "id": model_id,
        "filename": os.path.basename(path),
        "displayName": display_name,
        "role": role,
        "fileSizeBytes": len(data),
        "irVersion": ir_version,
        "opsetVersion": opset_version,
        "nodeCount": total_nodes,
        "initializerCount": len(init_params),
        "parameterCount": int(total_params),
        "opCounts": dict(sorted(op_counts.items(), key=lambda kv: -kv[1])),
        "paramByOp": dict(sorted(param_by_op.items(), key=lambda kv: -kv[1])),
        "executionProvider": sess.get_providers()[0] if sess.get_providers() else "unknown",
        "inputs": sess_inputs,
        "outputs": sess_outputs,
        "layers": layers,
    }


def build_onnx_inspect_payload(
    detector: ScrfdDetector, embedder: ArcFaceEmbedder
) -> dict:
    models = [
        _inspect_single_onnx(
            "scrfd_500m",
            DET_MODEL_PATH,
            "SCRFD-500M (Buffalo_S Detector)",
            "Multi-scale anchor-free face bounding box & 5-point facial landmark detector",
            detector.sess,
        ),
        _inspect_single_onnx(
            "arcface_mbf",
            REC_MODEL_PATH,
            "ArcFace MobileFaceNet (W600K_MBF)",
            "5-point affine aligned 112x112 face embedding extractor on S^511 hypersphere",
            embedder.sess,
        ),
    ]
    return {
        "ok": True,
        "liveInspected": True,
        "source": "jetson_live",
        "models": models,
    }


class ReusableHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main() -> int:
    if not AUTH_TOKEN or len(AUTH_TOKEN) < 24:
        log("FATAL: FACE_INGEST_TOKEN / TELEMETRY_INGEST_TOKEN missing or too short")
        return 1

    log(f"Loading ONNX models from {MODEL_DIR} ...")
    detector = ScrfdDetector(DET_MODEL_PATH)
    embedder = ArcFaceEmbedder(REC_MODEL_PATH)
    det_provider = detector.sess.get_providers()[0] if detector.sess.get_providers() else "unknown"
    rec_provider = embedder.sess.get_providers()[0] if embedder.sess.get_providers() else "unknown"
    inspect_payload = build_onnx_inspect_payload(detector, embedder)
    inspect_bytes = json.dumps(inspect_payload, separators=(",", ":")).encode("utf-8")
    infer_lock = threading.Lock()
    local_ip = _detect_local_ipv4()
    advertised_infer_url = (
        os.environ.get("FACE_PUBLIC_INFER_URL", "").strip()
        or f"http://{local_ip}:{FACE_API_PORT}"
    )

    log(
        f"Models ready. Detector={det_provider} Embedder={rec_provider} "
        f"ingest={FACE_INGEST_URL} api=http://{FACE_API_HOST}:{FACE_API_PORT} "
        f"advertised={advertised_infer_url}"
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
    frames_skipped_motion = 0
    servo_still_cached = True
    servo_gate_reason = "still"
    servo_last_poll_mono = 0.0
    servo_motion_ended_epoch = 0.0
    servo_last_warn_mono = 0.0
    last_motion_log_still: bool | None = None

    biometric_lock = threading.Lock()
    biometric_sessions: dict[str, BiometricCaptureSession] = {}
    active_biometric_id: str | None = None
    expired_biometric_ids: dict[str, float] = {}

    def _purge_expired_biometric_locked(now_epoch: float) -> None:
        nonlocal active_biometric_id
        stale_tomb = [
            bid for bid, ts in expired_biometric_ids.items() if now_epoch - ts > 1800.0
        ]
        for bid in stale_tomb:
            del expired_biometric_ids[bid]

        expired = [
            bid
            for bid, sess in biometric_sessions.items()
            if sess.status != "capturing"
            and sess.expires_at is not None
            and now_epoch >= sess.expires_at
        ]
        for bid in expired:
            sess = biometric_sessions.pop(bid)
            sess.best_portrait_jpg = None
            sess.best_full_jpg = None
            sess.best_embedding = None
            sess.best_embedding_stats = None
            expired_biometric_ids[bid] = now_epoch
            if active_biometric_id == bid:
                active_biometric_id = None

        completed = [
            sess for sess in biometric_sessions.values() if sess.status != "capturing"
        ]
        if len(completed) > MAX_STORED_BIOMETRIC_SESSIONS:
            completed.sort(key=lambda s: s.completed_at or s.started_at)
            for old_sess in completed[:-MAX_STORED_BIOMETRIC_SESSIONS]:
                biometric_sessions.pop(old_sess.id, None)
                old_sess.best_portrait_jpg = None
                old_sess.best_full_jpg = None
                old_sess.best_embedding = None
                old_sess.best_embedding_stats = None
                expired_biometric_ids[old_sess.id] = now_epoch

    def _finalize_biometric_locked(
        sess: BiometricCaptureSession, now_epoch: float, stop_reason: str
    ) -> None:
        nonlocal active_biometric_id
        if sess.status != "capturing":
            return
        has_img = sess.best_portrait_jpg is not None
        sess.status = "completed" if has_img else "no_face"
        sess.stop_reason = (
            stop_reason
            if has_img
            else ("no_face_found" if stop_reason == "timeout" else stop_reason)
        )
        sess.completed_at = now_epoch
        sess.expires_at = now_epoch + (BIOMETRIC_TTL_SEC if has_img else 60.0)
        if active_biometric_id == sess.id:
            active_biometric_id = None
        log(
            f"Biometric capture {sess.id} ended: status={sess.status} "
            f"reason={sess.stop_reason} best={sess.best_score if has_img else 'none'} "
            f"frames={sess.frames_analyzed}"
        )

    class FaceApiHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:
            # Keep journal clean; errors are logged explicitly.
            return

        def _send_json(self, code: int, body_bytes: bytes) -> None:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body_bytes)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body_bytes)

        def _send_jpeg(self, code: int, img_bytes: bytes) -> None:
            self.send_response(code)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(img_bytes)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(img_bytes)

        def _check_auth(self) -> bool:
            hdr = self.headers.get("Authorization", "")
            token = hdr[7:].strip() if hdr.lower().startswith("bearer ") else ""
            if not token or not hmac.compare_digest(token, AUTH_TOKEN):
                self._send_json(
                    401,
                    json.dumps({"error": "Unauthorized Jetson face API client."}).encode("utf-8"),
                )
                return False
            return True

        def _read_small_json(self) -> dict | None:
            try:
                content_len = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                return None
            if content_len == 0:
                return {}
            if content_len < 0 or content_len > 8192:
                return None
            raw = self.rfile.read(content_len)
            try:
                parsed = json.loads(raw.decode("utf-8"))
                return parsed if isinstance(parsed, dict) else None
            except Exception:
                return None

        def do_GET(self) -> None:
            if not self._check_auth():
                return
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/health":
                payload = {
                    "ok": True,
                    "detectorProvider": det_provider,
                    "embedderProvider": rec_provider,
                    "syncVersion": sync_version,
                    "peopleCount": len(people),
                    "groupCount": len(groups),
                    "framesProcessed": frames_processed,
                    "facesDetected": faces_detected,
                    "framesSkippedMotion": frames_skipped_motion,
                    "servoStillGate": SERVO_STILL_GATE,
                    "servoStill": servo_still_cached,
                    "servoGateReason": servo_gate_reason,
                    "detThresh": DET_THRESH,
                    "minFacePx": MIN_FACE_PX,
                    "longRangeTiles": LONG_RANGE_TILES,
                    "modelDir": MODEL_DIR,
                    "advertisedUrl": advertised_infer_url,
                }
                self._send_json(200, json.dumps(payload, separators=(",", ":")).encode("utf-8"))
                return
            if parsed.path == "/inspect":
                self._send_json(200, inspect_bytes)
                return

            if parsed.path == "/biometric/current":
                now_ep = time.time()
                now_mn = time.monotonic()
                with biometric_lock:
                    _purge_expired_biometric_locked(now_ep)
                    cur = (
                        biometric_sessions.get(active_biometric_id)
                        if active_biometric_id
                        else None
                    )
                    if cur is None and biometric_sessions:
                        cur = max(
                            biometric_sessions.values(),
                            key=lambda s: s.started_at,
                        )
                    pub = cur.to_public_dict(now_ep, now_mn) if cur else None
                self._send_json(
                    200,
                    json.dumps({"ok": True, "session": pub}, separators=(",", ":")).encode("utf-8"),
                )
                return

            if parsed.path.startswith("/biometric/"):
                parts = [p for p in parsed.path.split("/") if p]
                if len(parts) == 2 and parts[0] == "biometric":
                    bid = parts[1]
                    if not BIOMETRIC_UUID_RE.match(bid):
                        self._send_json(400, b'{"error":"Invalid biometric session ID."}')
                        return
                    now_ep = time.time()
                    now_mn = time.monotonic()
                    with biometric_lock:
                        _purge_expired_biometric_locked(now_ep)
                        sess = biometric_sessions.get(bid)
                        is_exp = bid in expired_biometric_ids
                        pub = sess.to_public_dict(now_ep, now_mn) if sess else None
                    if pub is not None:
                        self._send_json(
                            200,
                            json.dumps({"ok": True, "session": pub}, separators=(",", ":")).encode("utf-8"),
                        )
                    elif is_exp:
                        self._send_json(
                            410,
                            b'{"error":"Biometric capture expired after 10 minutes and was discarded."}',
                        )
                    else:
                        self._send_json(404, b'{"error":"Biometric capture session not found."}')
                    return

                if len(parts) == 3 and parts[0] == "biometric" and parts[2] == "image":
                    bid = parts[1]
                    if not BIOMETRIC_UUID_RE.match(bid):
                        self._send_json(400, b'{"error":"Invalid biometric session ID."}')
                        return
                    qs = urllib.parse.parse_qs(parsed.query)
                    variant = qs.get("variant", ["portrait"])[0]
                    now_ep = time.time()
                    with biometric_lock:
                        _purge_expired_biometric_locked(now_ep)
                        sess = biometric_sessions.get(bid)
                        is_exp = bid in expired_biometric_ids
                        img_bytes = (
                            (sess.best_full_jpg if variant == "full" else sess.best_portrait_jpg)
                            if sess
                            else None
                        )
                    if is_exp:
                        self._send_json(
                            410,
                            b'{"error":"Biometric capture expired after 10 minutes and was discarded."}',
                        )
                    elif sess is None or img_bytes is None:
                        self._send_json(404, b'{"error":"No captured biometric image available."}')
                    else:
                        self._send_jpeg(200, img_bytes)
                    return

                if len(parts) == 3 and parts[0] == "biometric" and parts[2] == "embedding":
                    bid = parts[1]
                    if not BIOMETRIC_UUID_RE.match(bid):
                        self._send_json(400, b'{"error":"Invalid biometric session ID."}')
                        return
                    now_ep = time.time()
                    emb_payload: dict | None = None
                    with biometric_lock:
                        _purge_expired_biometric_locked(now_ep)
                        sess = biometric_sessions.get(bid)
                        is_exp = bid in expired_biometric_ids
                        if sess is not None and sess.best_embedding is not None:
                            emb_copy = list(sess.best_embedding)
                            stats_copy = (
                                dict(sess.best_embedding_stats)
                                if sess.best_embedding_stats is not None
                                else None
                            )
                            emb_payload = {
                                "ok": True,
                                "format": "mnm-arcface-embedding-v1",
                                "model": "w600k_mbf.onnx",
                                "detector": "det_500m.onnx",
                                "dimensions": len(emb_copy),
                                "normalized": True,
                                "sessionId": sess.id,
                                "capturedAt": sess.best_captured_iso,
                                "expiresAt": (
                                    datetime.fromtimestamp(
                                        sess.expires_at, tz=timezone.utc
                                    ).isoformat()
                                    if sess.expires_at is not None
                                    else None
                                ),
                                "biometricScore": (
                                    round(sess.best_score, 1)
                                    if sess.best_score >= 0.0
                                    else None
                                ),
                                "grade": (
                                    sess.best_metrics.get("grade")
                                    if sess.best_metrics
                                    else None
                                ),
                                "embedding": emb_copy,
                                "embeddingStats": stats_copy,
                            }
                    if is_exp:
                        self._send_json(
                            410,
                            b'{"error":"Biometric capture expired after 10 minutes and was discarded."}',
                        )
                    elif emb_payload is None:
                        self._send_json(
                            404, b'{"error":"No captured biometric embedding available."}'
                        )
                    else:
                        self._send_json(
                            200,
                            json.dumps(emb_payload, separators=(",", ":")).encode("utf-8"),
                        )
                    return

            self._send_json(404, b'{"error":"Not found."}')

        def do_POST(self) -> None:
            nonlocal active_biometric_id
            if not self._check_auth():
                return
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/biometric/start":
                body = self._read_small_json()
                if body is None:
                    self._send_json(400, b'{"error":"Invalid biometric start payload."}')
                    return
                try:
                    target_score = float(body.get("targetScore", 82.0))
                except (TypeError, ValueError):
                    target_score = 82.0
                target_score = max(50.0, min(95.0, target_score))

                try:
                    max_dur = float(body.get("maxDurationSec", 20.0))
                except (TypeError, ValueError):
                    max_dur = 20.0
                max_dur = max(5.0, min(60.0, max_dur))

                try:
                    settle_sec = float(body.get("settleSec", 2.5))
                except (TypeError, ValueError):
                    settle_sec = 2.5
                settle_sec = max(1.0, min(8.0, settle_sec))

                now_ep = time.time()
                now_mn = time.monotonic()
                new_id = str(uuid.uuid4())
                with biometric_lock:
                    _purge_expired_biometric_locked(now_ep)
                    if active_biometric_id and active_biometric_id in biometric_sessions:
                        _finalize_biometric_locked(
                            biometric_sessions[active_biometric_id], now_ep, "replaced"
                        )
                    new_sess = BiometricCaptureSession(
                        id=new_id,
                        status="capturing",
                        stop_reason=None,
                        started_at=now_ep,
                        started_mono=now_mn,
                        completed_at=None,
                        expires_at=None,
                        target_score=target_score,
                        max_duration_sec=max_dur,
                        settle_sec=settle_sec,
                    )
                    biometric_sessions[new_id] = new_sess
                    active_biometric_id = new_id
                    pub = new_sess.to_public_dict(now_ep, now_mn)
                log(
                    f"Biometric capture started id={new_id} target={target_score:.1f} "
                    f"max={max_dur:.1f}s settle={settle_sec:.1f}s"
                )
                self._send_json(
                    200,
                    json.dumps({"ok": True, "session": pub}, separators=(",", ":")).encode("utf-8"),
                )
                return

            if parsed.path.startswith("/biometric/") and parsed.path.endswith("/stop"):
                parts = [p for p in parsed.path.split("/") if p]
                if len(parts) == 3 and parts[0] == "biometric" and parts[2] == "stop":
                    bid = parts[1]
                    if not BIOMETRIC_UUID_RE.match(bid):
                        self._send_json(400, b'{"error":"Invalid biometric session ID."}')
                        return
                    now_ep = time.time()
                    now_mn = time.monotonic()
                    with biometric_lock:
                        _purge_expired_biometric_locked(now_ep)
                        sess = biometric_sessions.get(bid)
                        is_exp = bid in expired_biometric_ids
                        if sess is not None and sess.status == "capturing":
                            _finalize_biometric_locked(sess, now_ep, "manual_stop")
                        pub = sess.to_public_dict(now_ep, now_mn) if sess else None
                    if pub is not None:
                        self._send_json(
                            200,
                            json.dumps({"ok": True, "session": pub}, separators=(",", ":")).encode("utf-8"),
                        )
                    elif is_exp:
                        self._send_json(
                            410,
                            b'{"error":"Biometric capture expired after 10 minutes and was discarded."}',
                        )
                    else:
                        self._send_json(404, b'{"error":"Biometric capture session not found."}')
                    return

            if parsed.path != "/infer":
                self._send_json(404, b'{"error":"Not found."}')
                return

            qs = urllib.parse.parse_qs(parsed.query)
            try:
                det_thresh = float(qs.get("det_thresh", ["0.45"])[0])
            except (TypeError, ValueError):
                det_thresh = 0.45
            det_thresh = max(0.15, min(0.95, det_thresh))

            try:
                max_faces = int(qs.get("max_faces", ["12"])[0])
            except (TypeError, ValueError):
                max_faces = 12
            max_faces = max(1, min(20, max_faces))

            try:
                content_len = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                content_len = 0
            if content_len < 100 or content_len > MAX_INFER_IMAGE_BYTES:
                self._send_json(
                    400,
                    json.dumps({"error": "Uploaded image must be between 100 bytes and 8 MB."}).encode("utf-8"),
                )
                return

            raw = self.rfile.read(content_len)
            if len(raw) != content_len:
                self._send_json(400, b'{"error":"Incomplete image upload body."}')
                return

            t0 = time.perf_counter()
            arr = np.frombuffer(raw, dtype=np.uint8)
            img_bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
            t_decode = time.perf_counter()
            if img_bgr is None or img_bgr.size == 0:
                self._send_json(400, b'{"error":"Failed to decode uploaded image."}')
                return

            h, w = img_bgr.shape[:2]
            t_det_start = time.perf_counter()
            embedded_items: list[tuple[np.ndarray, float, np.ndarray, np.ndarray, np.ndarray]] = []
            with infer_lock:
                detections = detector.detect(img_bgr, det_thresh=det_thresh)
                t_det_end = time.perf_counter()
                t_emb_start = t_det_end
                for box, dscore, kps in detections[:max_faces]:
                    emb_res = embedder.embed(img_bgr, kps)
                    if emb_res is not None:
                        aligned_112, emb = emb_res
                        embedded_items.append((box, dscore, kps, aligned_112, emb))
            t_emb_end = time.perf_counter()

            faces_out: list[dict] = []
            for idx, (box, dscore, kps, aligned_112, emb) in enumerate(embedded_items):
                crop_b64 = encode_face_crop_b64(img_bgr, box)
                aligned_b64 = encode_aligned_b64(aligned_112)
                if not crop_b64 or not aligned_b64:
                    continue
                metrics = evaluate_face_metrics(img_bgr, box, dscore, kps, aligned_112)
                bins64 = [round(float(emb[i * 8 : (i + 1) * 8].mean()), 5) for i in range(64)]
                faces_out.append(
                    {
                        "index": idx,
                        "detScore": round(float(dscore), 4),
                        **metrics,
                        "cropBase64": crop_b64,
                        "alignedBase64": aligned_b64,
                        "embedding": [round(float(x), 6) for x in emb.tolist()],
                        "embeddingStats": {
                            "min": round(float(emb.min()), 5),
                            "max": round(float(emb.max()), 5),
                            "mean": round(float(emb.mean()), 5),
                            "std": round(float(emb.std()), 5),
                            "norm": round(float(np.linalg.norm(emb)), 6),
                            "bins64": bins64,
                        },
                    }
                )
            t_total_end = time.perf_counter()

            resp_payload = {
                "ok": True,
                "imageWidth": int(w),
                "imageHeight": int(h),
                "timingMs": {
                    "decode": round((t_decode - t0) * 1000.0, 1),
                    "detect": round((t_det_end - t_det_start) * 1000.0, 1),
                    "alignEmbed": round((t_emb_end - t_emb_start) * 1000.0, 1),
                    "total": round((t_total_end - t0) * 1000.0, 1),
                },
                "providers": {
                    "detector": det_provider,
                    "embedder": rec_provider,
                },
                "faces": faces_out,
            }
            self._send_json(200, json.dumps(resp_payload, separators=(",", ":")).encode("utf-8"))

        def do_DELETE(self) -> None:
            nonlocal active_biometric_id
            if not self._check_auth():
                return
            parsed = urllib.parse.urlparse(self.path)
            parts = [p for p in parsed.path.split("/") if p]
            if len(parts) == 2 and parts[0] == "biometric":
                bid = parts[1]
                if not BIOMETRIC_UUID_RE.match(bid):
                    self._send_json(400, b'{"error":"Invalid biometric session ID."}')
                    return
                now_ep = time.time()
                with biometric_lock:
                    _purge_expired_biometric_locked(now_ep)
                    sess = biometric_sessions.pop(bid, None)
                    if sess is not None:
                        sess.best_portrait_jpg = None
                        sess.best_full_jpg = None
                        sess.best_embedding = None
                        sess.best_embedding_stats = None
                    if active_biometric_id == bid:
                        active_biometric_id = None
                    expired_biometric_ids[bid] = now_ep
                log(f"Biometric capture {bid} discarded manually")
                self._send_json(200, b'{"ok":true,"discarded":true}')
                return
            self._send_json(404, b'{"error":"Not found."}')

    httpd = ReusableHTTPServer((FACE_API_HOST, FACE_API_PORT), FaceApiHandler)
    api_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    api_thread.start()

    def sync_from_vps(now_mono: float) -> None:
        nonlocal sync_version, people, groups, false_positives, last_sync_at
        params: dict[str, str] = {"infer_url": advertised_infer_url}
        if sync_version is not None:
            params["since_version"] = str(sync_version)
        qs = "?" + urllib.parse.urlencode(params)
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

    def refresh_servo_still_state(now_mono: float, now_epoch: float) -> bool:
        nonlocal servo_still_cached, servo_gate_reason, servo_last_poll_mono
        nonlocal servo_motion_ended_epoch, servo_last_warn_mono, last_motion_log_still
        if not SERVO_STILL_GATE:
            servo_still_cached = True
            servo_gate_reason = "disabled"
            return True
        if now_mono - servo_last_poll_mono >= SERVO_STATUS_POLL_SEC:
            servo_last_poll_mono = now_mono
            try:
                req = urllib.request.Request(
                    SERVO_STATUS_URL,
                    method="GET",
                    headers={
                        "Authorization": f"Bearer {SERVO_API_TOKEN}",
                        "User-Agent": "jetson-face-recog/1.0",
                    },
                )
                with urllib.request.urlopen(req, timeout=0.5) as resp:
                    st_json = json.loads(resp.read().decode("utf-8"))
                moving_now = bool(st_json.get("inMotion") or st_json.get("moving"))
                ms_since = st_json.get("msSinceLastMotion")
                if moving_now:
                    servo_motion_ended_epoch = now_epoch
                    servo_still_cached = False
                    servo_gate_reason = "moving"
                else:
                    if ms_since is not None:
                        try:
                            servo_motion_ended_epoch = now_epoch - max(
                                0.0, float(ms_since) / 1000.0
                            )
                        except (TypeError, ValueError):
                            pass
                    settle_ms = SERVO_SETTLE_SEC * 1000.0
                    if ms_since is not None and float(ms_since) < settle_ms:
                        servo_still_cached = False
                        servo_gate_reason = "settling"
                    else:
                        servo_still_cached = True
                        servo_gate_reason = "still"
            except Exception as err:
                # Fail open if local servo status daemon is temporarily unavailable.
                servo_still_cached = True
                servo_gate_reason = "servo_status_unavailable"
                if now_mono - servo_last_warn_mono >= 60.0:
                    servo_last_warn_mono = now_mono
                    log(f"Servo status check unavailable (failing open): {err}")

        if last_motion_log_still is not None and last_motion_log_still != servo_still_cached:
            log(
                f"Servo gate -> {'still (face detection active)' if servo_still_cached else servo_gate_reason + ' (pausing detection)'}"
            )
        last_motion_log_still = servo_still_cached
        return servo_still_cached

    while running:
        now_mono = time.monotonic()
        now_epoch = time.time()

        if sync_version is None or now_mono - last_sync_at >= SYNC_INTERVAL_SEC:
            sync_from_vps(now_mono)

        servo_still = refresh_servo_still_state(now_mono, now_epoch)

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

        frame_post_motion = bool(
            st is not None
            and (
                not SERVO_STILL_GATE
                or servo_motion_ended_epoch <= 0.0
                or st.st_mtime >= servo_motion_ended_epoch + SERVO_SETTLE_SEC
            )
        )
        can_detect_frame = servo_still and frame_post_motion

        # Ephemeral Biometric Capture Mode (zero DB/model training, RAM-only 10m TTL)
        cap_meta: tuple[str, int, float] | None = None
        with biometric_lock:
            _purge_expired_biometric_locked(now_epoch)
            if active_biometric_id and active_biometric_id in biometric_sessions:
                bsess = biometric_sessions[active_biometric_id]
                if bsess.status == "capturing":
                    cap_meta = (bsess.id, bsess.last_frame_mtime_ns, bsess.best_score)

        handled_biometric_frame = False
        is_capturing_biometric = cap_meta is not None
        if cap_meta is not None:
            cap_id, cap_last_mtime_ns, cur_best_score = cap_meta
            if not can_detect_frame:
                if st is not None and st.st_mtime_ns != last_mtime_ns:
                    last_mtime_ns = st.st_mtime_ns
                    frames_skipped_motion += 1
            elif st is not None and st.st_mtime_ns != cap_last_mtime_ns:
                last_mtime_ns = st.st_mtime_ns
                handled_biometric_frame = True
                img_bgr = cv2.imread(FRAME_PATH)
                if img_bgr is not None:
                    with infer_lock:
                        detections = detector.detect(img_bgr, det_thresh=0.55)
                    scored_candidates: list[tuple[dict, np.ndarray, np.ndarray]] = []
                    for box, dscore, kps in detections:
                        metrics = score_biometric_face(img_bgr, box, dscore, kps)
                        if metrics is not None:
                            scored_candidates.append((metrics, box, kps))

                    best_frame = (
                        max(scored_candidates, key=lambda item: item[0]["score"])
                        if scored_candidates
                        else None
                    )
                    new_portrait: bytes | None = None
                    new_full: bytes | None = None
                    new_embedding: list[float] | None = None
                    new_emb_stats: dict | None = None
                    if best_frame is not None and best_frame[0]["score"] > cur_best_score:
                        new_portrait = encode_biometric_portrait_jpg(
                            img_bgr, best_frame[1], best_frame[2]
                        )
                        new_full = encode_full_frame_jpg(img_bgr)
                        with infer_lock:
                            emb_res = embedder.embed(img_bgr, best_frame[2])
                        if emb_res is not None:
                            _, emb = emb_res
                            new_embedding = [round(float(x), 6) for x in emb.tolist()]
                            new_emb_stats = {
                                "min": round(float(emb.min()), 5),
                                "max": round(float(emb.max()), 5),
                                "mean": round(float(emb.mean()), 5),
                                "std": round(float(emb.std()), 5),
                                "norm": round(float(np.linalg.norm(emb)), 6),
                                "bins64": [
                                    round(float(emb[i * 8 : (i + 1) * 8].mean()), 5)
                                    for i in range(64)
                                ],
                            }

                    with biometric_lock:
                        sess_obj = biometric_sessions.get(cap_id)
                        if sess_obj and sess_obj.status == "capturing":
                            sess_obj.last_frame_mtime_ns = st.st_mtime_ns
                            sess_obj.frames_analyzed += 1
                            sess_obj.current_face_count = len(scored_candidates)
                            if best_frame is not None:
                                sess_obj.faces_evaluated += 1
                                sess_obj.current_score = best_frame[0]["score"]
                                if (
                                    best_frame[0]["score"] > sess_obj.best_score
                                    and new_portrait is not None
                                    and new_embedding is not None
                                ):
                                    sess_obj.best_score = best_frame[0]["score"]
                                    sess_obj.best_metrics = best_frame[0]
                                    sess_obj.best_portrait_jpg = new_portrait
                                    sess_obj.best_full_jpg = new_full
                                    sess_obj.best_embedding = new_embedding
                                    sess_obj.best_embedding_stats = new_emb_stats
                                    sess_obj.best_updated_mono = now_mono
                                    sess_obj.best_captured_iso = datetime.now(
                                        timezone.utc
                                    ).isoformat()
                                    sess_obj.best_revision += 1

            with biometric_lock:
                sess_obj = biometric_sessions.get(cap_id)
                if sess_obj and sess_obj.status == "capturing":
                    if (
                        sess_obj.best_score >= max(sess_obj.target_score + 10.0, 92.0)
                        and sess_obj.faces_evaluated >= 2
                        and (now_mono - sess_obj.best_updated_mono) >= 1.5
                    ):
                        _finalize_biometric_locked(sess_obj, time.time(), "peak_locked")
                    elif (
                        sess_obj.best_score >= sess_obj.target_score
                        and sess_obj.faces_evaluated >= 3
                        and (now_mono - sess_obj.best_updated_mono) >= sess_obj.settle_sec
                    ):
                        _finalize_biometric_locked(sess_obj, time.time(), "target_reached")
                    elif (now_mono - sess_obj.started_mono) >= sess_obj.max_duration_sec:
                        _finalize_biometric_locked(sess_obj, time.time(), "timeout")
                is_capturing_biometric = bool(
                    sess_obj is not None and sess_obj.status == "capturing"
                )

        if (
            not is_capturing_biometric
            and not handled_biometric_frame
            and st is not None
            and st.st_mtime_ns != last_mtime_ns
            and not can_detect_frame
        ):
            last_mtime_ns = st.st_mtime_ns
            frames_skipped_motion += 1

        if (
            can_detect_frame
            and not is_capturing_biometric
            and not handled_biometric_frame
            and st is not None
            and st.st_mtime_ns != last_mtime_ns
        ):
            last_mtime_ns = st.st_mtime_ns
            img_bgr = cv2.imread(FRAME_PATH)
            if img_bgr is not None:
                frames_processed += 1
                captured_iso = datetime.now(timezone.utc).isoformat()
                frame_faces: list[tuple[np.ndarray, float, np.ndarray, np.ndarray, np.ndarray]] = []
                with infer_lock:
                    detections = detector.detect(img_bgr)
                    for box, det_score, kps in detections:
                        emb_res = embedder.embed(img_bgr, kps)
                        if emb_res is not None:
                            aligned_112, emb = emb_res
                            frame_faces.append((box, det_score, kps, aligned_112, emb))
                for box, det_score, kps, aligned_112, emb in frame_faces:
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

        time.sleep(0.20 if is_capturing_biometric else POLL_INTERVAL_SEC)

    for sess in active_sightings.values():
        if sess.dirty and sess.frame_count > 0:
            outbound_events.append(sess.to_event())
    if outbound_events:
        try:
            http_post_json(FACE_INGEST_URL, {"events": list(outbound_events)[:25]})
        except Exception:
            pass

    httpd.shutdown()
    httpd.server_close()
    log("Jetson face recognition stopped cleanly.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
