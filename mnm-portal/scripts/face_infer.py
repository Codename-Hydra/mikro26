#!/usr/bin/env python3
"""On-demand CPU ONNX face inference & architecture inspector for MnM Portal."""

import argparse
import base64
import json
import os
import sys
import time

import cv2
import numpy as np
import onnxruntime as ort

MODEL_DIR = os.environ.get("FACE_MODEL_DIR", "/var/lib/mnm-face-models")
DET_MODEL_PATH = os.path.join(MODEL_DIR, "det_500m.onnx")
REC_MODEL_PATH = os.path.join(MODEL_DIR, "w600k_mbf.onnx")

DET_INPUT_SIZE = (640, 640)
NMS_THRESH = 0.40
MIN_FACE_PX = 48
MIN_LAPLACIAN_VAR = 45.0
LIVE_DET_THRESH = 0.65

# Standard ArcFace 112x112 5-point reference landmarks (matching jetson-face-recog.py).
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


def normalize_vec(v: np.ndarray) -> np.ndarray:
    arr = np.asarray(v, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(arr))
    if norm <= 1e-12:
        return np.zeros_like(arr, dtype=np.float32)
    return arr / norm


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
        self.sess = ort.InferenceSession(
            model_path, sess_options=opts, providers=["CPUExecutionProvider"]
        )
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

    def detect(
        self, img_bgr: np.ndarray, det_thresh: float = 0.45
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


class ArcFaceEmbedder:
    def __init__(self, model_path: str) -> None:
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        opts.inter_op_num_threads = 1
        self.sess = ort.InferenceSession(
            model_path, sess_options=opts, providers=["CPUExecutionProvider"]
        )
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
    resized = cv2.resize(crop, (160, 160), interpolation=cv2.INTER_AREA)
    ok, enc = cv2.imencode(".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), 82])
    if not ok:
        return None
    return base64.b64encode(enc.tobytes()).decode("ascii")


def encode_aligned_b64(aligned_112: np.ndarray) -> str | None:
    ok, enc = cv2.imencode(".jpg", aligned_112, [int(cv2.IMWRITE_JPEG_QUALITY), 88])
    if not ok:
        return None
    return base64.b64encode(enc.tobytes()).decode("ascii")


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

    issues: list[str] = []
    if bw < MIN_FACE_PX or bh < MIN_FACE_PX:
        issues.append(f"Face box {int(round(bw))}x{int(round(bh))}px is smaller than {MIN_FACE_PX}px minimum")
    if eye_dist_ratio < 0.16:
        issues.append(f"Inter-ocular ratio {eye_dist_ratio:.2f} < 0.16 (extreme profile/tiny face)")
    if not pose_ok:
        issues.append("Extreme head yaw/roll landmark geometry")
    if lap_var < MIN_LAPLACIAN_VAR:
        issues.append(f"Laplacian sharpness {lap_var:.1f} < {MIN_LAPLACIAN_VAR:.0f} (blurry crop)")
    if det_score < LIVE_DET_THRESH:
        issues.append(f"Detection score {det_score:.2f} < {LIVE_DET_THRESH:.2f} live Jetson gate")

    passed_live_det_gate = bool(det_score >= LIVE_DET_THRESH)
    passed_live_quality_gate = bool(
        bw >= MIN_FACE_PX
        and bh >= MIN_FACE_PX
        and eye_dist_ratio >= 0.16
        and pose_ok
        and lap_var >= MIN_LAPLACIAN_VAR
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


def run_infer(det_thresh: float, max_faces: int) -> int:
    t0 = time.perf_counter()
    raw = sys.stdin.buffer.read()
    if not raw:
        sys.stderr.write(json.dumps({"error": "Empty image stdin payload."}))
        return 2

    arr = np.frombuffer(raw, dtype=np.uint8)
    img_bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    t_decode = time.perf_counter()
    if img_bgr is None or img_bgr.size == 0:
        sys.stderr.write(json.dumps({"error": "Failed to decode uploaded image."}))
        return 2

    h, w = img_bgr.shape[:2]
    detector = ScrfdDetector(DET_MODEL_PATH)
    embedder = ArcFaceEmbedder(REC_MODEL_PATH)

    t_det_start = time.perf_counter()
    detections = detector.detect(img_bgr, det_thresh=det_thresh)
    t_det_end = time.perf_counter()

    faces_out: list[dict] = []
    t_emb_start = time.perf_counter()
    for idx, (box, det_score, kps) in enumerate(detections[:max_faces]):
        emb_res = embedder.embed(img_bgr, kps)
        if emb_res is None:
            continue
        aligned_112, emb = emb_res
        crop_b64 = encode_face_crop_b64(img_bgr, box)
        aligned_b64 = encode_aligned_b64(aligned_112)
        if not crop_b64 or not aligned_b64:
            continue

        metrics = evaluate_face_metrics(img_bgr, box, det_score, kps, aligned_112)
        bins64 = [round(float(emb[i * 8 : (i + 1) * 8].mean()), 5) for i in range(64)]

        faces_out.append(
            {
                "index": idx,
                "detScore": round(float(det_score), 4),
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
    t_end = time.perf_counter()

    payload = {
        "ok": True,
        "imageWidth": int(w),
        "imageHeight": int(h),
        "timingMs": {
            "decode": round((t_decode - t0) * 1000.0, 1),
            "detect": round((t_det_end - t_det_start) * 1000.0, 1),
            "alignEmbed": round((t_end - t_emb_start) * 1000.0, 1),
            "total": round((t_end - t0) * 1000.0, 1),
        },
        "faces": faces_out,
    }
    sys.stdout.write(json.dumps(payload, separators=(",", ":")))
    return 0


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


def _classify_scrfd_stage(idx: int, op: str, weight_shape: list[int] | None, kpss_or_stride: int = 0) -> str:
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
) -> dict:
    data = open(path, "rb").read()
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
            outputs: list[str] = []
            name = ""
            op_type = ""
            attrs: dict[str, object] = {}
            for f2, w2, v2 in _iter_fields(v):
                if f2 == 1 and w2 == 2:
                    inputs.append(v2.decode("utf-8", "ignore"))
                elif f2 == 2 and w2 == 2:
                    outputs.append(v2.decode("utf-8", "ignore"))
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
            bn_dims = [init_dims[i][0] for i in node["inputs"][1:] if i in init_dims and init_dims[i]]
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

    sess = ort.InferenceSession(path, providers=["CPUExecutionProvider"])
    sess_inputs = [{"name": i.name, "shape": [str(d) for d in i.shape], "type": i.type} for i in sess.get_inputs()]
    sess_outputs = [{"name": o.name, "shape": [str(d) for d in o.shape], "type": o.type} for o in sess.get_outputs()]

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
        "inputs": sess_inputs,
        "outputs": sess_outputs,
        "layers": layers,
    }


def run_inspect() -> int:
    models = [
        _inspect_single_onnx(
            "scrfd_500m",
            DET_MODEL_PATH,
            "SCRFD-500M (Buffalo_S Detector)",
            "Multi-scale anchor-free face bounding box & 5-point facial landmark detector",
        ),
        _inspect_single_onnx(
            "arcface_mbf",
            REC_MODEL_PATH,
            "ArcFace MobileFaceNet (W600K_MBF)",
            "5-point affine aligned 112x112 face embedding extractor on S^511 hypersphere",
        ),
    ]
    sys.stdout.write(json.dumps({"ok": True, "liveInspected": True, "models": models}, separators=(",", ":")))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="MnM ONNX face inference helper")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_infer = sub.add_parser("infer", help="Run face detection & embedding on image from stdin")
    p_infer.add_argument("--det-thresh", type=float, default=0.45)
    p_infer.add_argument("--max-faces", type=int, default=12)

    sub.add_parser("inspect", help="Inspect ONNX graph & layer architecture")

    args = parser.parse_args()
    if args.cmd == "infer":
        det_thresh = max(0.15, min(0.95, float(args.det_thresh)))
        max_faces = max(1, min(32, int(args.max_faces)))
        return run_infer(det_thresh, max_faces)
    if args.cmd == "inspect":
        return run_inspect()
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        sys.stderr.write(json.dumps({"error": str(exc)}))
        sys.exit(1)
