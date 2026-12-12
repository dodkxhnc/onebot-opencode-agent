#!/usr/bin/env python3
"""
Train and evaluate a dedicated AI-vibe diagnostic head on top of Laya 0.4.31's
ModernBERT encoder (zero extra encoder RAM when served alongside Laya).

Compares:
  1. Style-Only linear/MLP baseline (18 pure linguistic surface features)
  2. Laya-Embedding-Only probe (1536-dim ModernBERT mean+std pooled representation)
  3. Laya-Hybrid probe (Laya ModernBERT embedding + standardized style features)

Evaluates on:
  - Speaker-disjoint blind evaluation
  - Optional topic-debiased hard evaluation
  - Optional audit of held-out owners and bot configuration eras
"""
import argparse
import json
import math
import re
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
import laya


ASSISTANT_RE = re.compile(
    r"作为(?:一个|一名)?(?:AI|人工智能|机器人|语言模型|助手)|如果(?:你|您)(?:还有|需要)|"
    r"很高兴|随时(?:欢迎|问我|联系)|综上所述|总而言之|总的来说|需要注意的是|值得注意的是"
)
RP_RE = re.compile(r"[（(][^）()\n]{2,26}[）)]|\*[^*\n]{2,24}\*")
CJK_SPACE_RE = re.compile(r"[\u4e00-\u9fff]\s+[\u4e00-\u9fff]")
TWO_PART_COMMA_RE = re.compile(r"^[^，,。！？\n]{4,24}[，,][^，,。！？\n]{4,24}$")


def strip_header(state: str) -> list[str]:
    """Extract raw utterance lines from formatted state."""
    lines = [ln.strip() for ln in str(state or "").splitlines() if ln.strip()]
    if lines and (lines[0].startswith("同发言人连续消息") or lines[0].startswith("单条群消息")):
        lines = lines[1:]
    cleaned = []
    for ln in lines:
        cleaned.append(re.sub(r"^\d+\.\s*", "", ln))
    return cleaned or [""]


def extract_style_features(state: str) -> np.ndarray:
    """18 pure topic-agnostic Chinese chat linguistic features."""
    lines = strip_header(state)
    n = max(1, len(lines))
    lens = [len(x) for x in lines]
    avg_len = sum(lens) / n
    max_len = max(lens)
    min_len = min(lens)
    std_len = float(np.std(lens)) if n > 1 else 0.0

    comma_lines = sum(1 for x in lines if ("，" in x or "," in x)) / n
    total_commas = sum(x.count("，") + x.count(",") for x in lines) / n
    period_end = sum(1 for x in lines if x.endswith("。")) / n
    period_any = sum(1 for x in lines if "。" in x) / n
    qmark = sum(1 for x in lines if ("？" in x or "?" in x)) / n
    excl = sum(1 for x in lines if ("！" in x or "!" in x)) / n
    cjk_space = sum(1 for x in lines if CJK_SPACE_RE.search(x)) / n
    rp_rate = sum(1 for x in lines if RP_RE.search(x)) / n
    corner_quote = sum(1 for x in lines if ("「" in x or "」" in x)) / n
    curly_quote = sum(1 for x in lines if ("“" in x or "”" in x)) / n
    ellipsis = sum(1 for x in lines if ("…" in x or "..." in x)) / n
    two_part = sum(1 for x in lines if TWO_PART_COMMA_RE.match(x)) / n
    assistant_hit = sum(1 for x in lines if ASSISTANT_RE.search(x)) / n
    is_single = 1.0 if n == 1 else 0.0

    return np.array([
        math.log1p(avg_len),
        math.log1p(max_len),
        math.log1p(min_len),
        math.log1p(std_len),
        comma_lines,
        math.log1p(total_commas),
        period_end,
        period_any,
        qmark,
        excl,
        cjk_space,
        rp_rate,
        corner_quote,
        curly_quote,
        ellipsis,
        two_part,
        assistant_hit,
        is_single,
    ], dtype=np.float32)


def load_jsonl(path: Path) -> list[dict]:
    rows = []
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


@torch.no_grad()
def encode_texts(encoder, tok, texts: list[str], batch_size: int = 32, max_length: int = 256) -> torch.Tensor:
    """Mean + std pooling of ModernBERT last_hidden_state over non-padding tokens."""
    if not texts:
        return torch.empty((0, 2 * encoder.config.hidden_size))
    embs = []
    for i in range(0, len(texts), batch_size):
        batch = texts[i:i + batch_size]
        enc = tok(batch, return_tensors="pt", padding=True, truncation=True, max_length=max_length)
        out = encoder(**enc)
        h = out.last_hidden_state.float()  # [B, T, D]
        mask = enc["attention_mask"].unsqueeze(-1).float()  # [B, T, 1]
        denom = mask.sum(dim=1).clamp(min=1.0)
        mean = (h * mask).sum(dim=1) / denom
        var = (((h - mean.unsqueeze(1)) ** 2) * mask).sum(dim=1) / denom
        std = torch.sqrt(var.clamp(min=1e-6))
        embs.append(torch.cat([mean, std], dim=-1).cpu())
    return torch.cat(embs, dim=0)


class ResidualProbe(nn.Module):
    def __init__(self, in_dim: int, hidden_dim: int = 128, dropout: float = 0.35):
        super().__init__()
        self.norm = nn.LayerNorm(in_dim)
        self.linear = nn.Linear(in_dim, 1)
        self.mlp = nn.Sequential(
            nn.Linear(in_dim, hidden_dim),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, 1),
        )
        # Initialize residual MLP small so linear probe dominates early
        nn.init.zeros_(self.mlp[-1].weight)
        nn.init.zeros_(self.mlp[-1].bias)
        self.log_temp = nn.Parameter(torch.zeros(1))

    def raw_logit(self, x: torch.Tensor) -> torch.Tensor:
        x = self.norm(x)
        return (self.linear(x) + 0.5 * self.mlp(x)).squeeze(-1)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        temp = torch.exp(self.log_temp).clamp(0.25, 5.0)
        return self.raw_logit(x) / temp


def roc_auc(y_true: np.ndarray, y_prob: np.ndarray) -> float | None:
    pos = y_prob[y_true == 1]
    neg = y_prob[y_true == 0]
    if len(pos) == 0 or len(neg) == 0:
        return None
    # Mann-Whitney U
    diff = pos[:, None] - neg[None, :]
    return float(((diff > 0).sum() + 0.5 * (diff == 0).sum()) / (len(pos) * len(neg)))


def ece_binary(y_true: np.ndarray, y_prob: np.ndarray, bins: int = 10) -> float:
    edges = np.linspace(0.0, 1.0, bins + 1)
    ece = 0.0
    n = len(y_true)
    for i in range(bins):
        lo, hi = edges[i], edges[i + 1]
        mask = (y_prob >= lo) & (y_prob <= hi if i == bins - 1 else y_prob < hi)
        cnt = int(mask.sum())
        if cnt > 0:
            ece += (cnt / n) * abs(float(y_true[mask].mean()) - float(y_prob[mask].mean()))
    return float(ece)


def eval_metrics(y_true: np.ndarray, y_prob: np.ndarray) -> dict:
    if not len(y_true):
        return {"n": 0}
    pred = (y_prob >= 0.5).astype(int)
    acc = float((pred == y_true).mean())
    tp = int(((pred == 1) & (y_true == 1)).sum())
    fp = int(((pred == 1) & (y_true == 0)).sum())
    fn = int(((pred == 0) & (y_true == 1)).sum())
    tn = int(((pred == 0) & (y_true == 0)).sum())
    prec = tp / max(1, tp + fp)
    rec = tp / max(1, tp + fn)
    f1 = 2 * prec * rec / max(1e-9, prec + rec)
    eps = 1e-7
    p = np.clip(y_prob, eps, 1.0 - eps)
    bce = float(-(y_true * np.log(p) + (1 - y_true) * np.log(1 - p)).mean())
    auc = roc_auc(y_true, y_prob)
    return {
        "n": int(len(y_true)),
        "acc": round(acc, 4),
        "f1": round(f1, 4),
        "prec": round(prec, 4),
        "rec": round(rec, 4),
        "auc": round(auc, 4) if auc is not None else None,
        "bce": round(bce, 4),
        "ece": round(ece_binary(y_true, y_prob), 4),
        "mean_p_ai": round(float(y_prob.mean()), 4),
        "cm": {"tp": tp, "fp": fp, "fn": fn, "tn": tn},
    }


def train_probe(
    X_train: torch.Tensor,
    y_train: torch.Tensor,
    X_val: torch.Tensor,
    y_val: torch.Tensor,
    seed: int = 42,
    epochs: int = 80,
    lr: float = 1e-3,
    weight_decay: float = 2e-2,
    hidden_dim: int = 128,
) -> ResidualProbe:
    torch.manual_seed(seed)
    model = ResidualProbe(X_train.shape[1], hidden_dim=hidden_dim)
    opt = torch.optim.AdamW(
        [p for n, p in model.named_parameters() if n != "log_temp"],
        lr=lr,
        weight_decay=weight_decay,
    )

    best_loss = float("inf")
    best_state = None
    N = X_train.shape[0]
    bs = 64

    for epoch in range(epochs):
        model.train()
        perm = torch.randperm(N)
        for i in range(0, N, bs):
            idx = perm[i:i + bs]
            xb, yb = X_train[idx], y_train[idx]
            # Smooth binary target slightly (0.03)
            yb_smooth = yb * 0.94 + 0.03
            logits = model.raw_logit(xb)
            loss = F.binary_cross_entropy_with_logits(logits, yb_smooth)
            opt.zero_grad()
            loss.backward()
            opt.step()

        model.eval()
        with torch.no_grad():
            val_loss = F.binary_cross_entropy_with_logits(model.raw_logit(X_val), y_val).item()
        if val_loss < best_loss:
            best_loss = val_loss
            best_state = {k: v.clone() for k, v in model.state_dict().items()}

    model.load_state_dict(best_state)

    # Temperature scaling on internal calibration split
    model.eval()
    with torch.no_grad():
        val_logits = model.raw_logit(X_val)
    temp_opt = torch.optim.LBFGS([model.log_temp], lr=0.1, max_iter=50)

    def closure():
        temp_opt.zero_grad()
        temp = torch.exp(model.log_temp).clamp(0.25, 5.0)
        loss = F.binary_cross_entropy_with_logits(val_logits / temp, y_val)
        loss.backward()
        return loss

    temp_opt.step(closure)
    model.eval()
    return model


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset-dir", default="data/laya/datasets/ai-vibe-v1")
    parser.add_argument("--model-dir", default="data/laya/model")
    parser.add_argument("--out-dir", default="data/laya/models/ai-vibe-probe-v1")
    parser.add_argument("--threads", type=int, default=6)
    args = parser.parse_args()

    torch.set_num_threads(args.threads)
    ds_dir = Path(args.dataset_dir)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    train_rows = load_jsonl(ds_dir / "train.jsonl")
    cal_rows = load_jsonl(ds_dir / "calibration.jsonl")
    eval_rows = load_jsonl(ds_dir / "eval-with-meta.jsonl")
    hard_rows = load_jsonl(ds_dir / "hard-eval.jsonl")
    audit_rows = load_jsonl(ds_dir / "audit-self.jsonl")
    for label in ("human", "ai"):
        if sum(row["expected"]["ai_vibe"] == label for row in train_rows) < 2:
            parser.error(f"Training needs at least two examples of class {label}")
    for name, rows in (("Calibration", cal_rows), ("Evaluation", eval_rows)):
        if {row["expected"]["ai_vibe"] for row in rows} != {"human", "ai"}:
            parser.error(f"{name} needs both human and AI examples")

    def prep_text(r):
        return "\n".join(strip_header(r["state"]))

    splits = (train_rows, cal_rows, eval_rows, hard_rows, audit_rows)
    started = time.monotonic()
    print("Loading Laya ModernBERT encoder...", flush=True)
    agent = laya.load(args.model_dir, device="cpu")
    encoder = agent.model.encoder.eval()
    E_tr, E_cal, E_ev, E_hd, E_au = (
        encode_texts(encoder, agent.tok, [prep_text(row) for row in rows]) for rows in splits
    )
    print(f"Encoded {sum(map(len, splits))} items in {time.monotonic() - started:.1f}s", flush=True)

    def style_features(rows):
        if not rows:
            return torch.empty((0, 18))
        return torch.tensor(np.stack([extract_style_features(row["state"]) for row in rows]))

    S_tr, S_cal, S_ev, S_hd, S_au = map(style_features, splits)

    # Standardize style features using train split only
    s_mean = S_tr.mean(dim=0, keepdim=True)
    s_std = S_tr.std(dim=0, keepdim=True).clamp(min=1e-5)
    S_tr_n = (S_tr - s_mean) / s_std
    S_cal_n = (S_cal - s_mean) / s_std
    S_ev_n = (S_ev - s_mean) / s_std
    S_hd_n = (S_hd - s_mean) / s_std
    S_au_n = (S_au - s_mean) / s_std

    # L2-normalize encoder embeddings per half (mean + std) for clean geometry
    def norm_emb(E):
        d = E.shape[1] // 2
        return torch.cat([F.normalize(E[:, :d], dim=-1), F.normalize(E[:, d:], dim=-1)], dim=-1)

    En_tr, En_cal, En_ev, En_hd, En_au = map(norm_emb, (E_tr, E_cal, E_ev, E_hd, E_au))

    y_tr = torch.tensor([1.0 if r["expected"]["ai_vibe"] == "ai" else 0.0 for r in train_rows])
    y_cal = torch.tensor([1.0 if r["expected"]["ai_vibe"] == "ai" else 0.0 for r in cal_rows])
    y_ev = np.array([1 if r["expected"]["ai_vibe"] == "ai" else 0 for r in eval_rows])
    y_hd = np.array([1 if r["expected"]["ai_vibe"] == "ai" else 0 for r in hard_rows])

    configs = {
        "style_only": (S_tr_n, S_cal_n, S_ev_n, S_hd_n, S_au_n, 32, 3e-3, 1e-2),
        "laya_emb_only": (En_tr, En_cal, En_ev, En_hd, En_au, 128, 1e-3, 3e-2),
        "laya_hybrid": (
            torch.cat([En_tr, S_tr_n * 0.25], dim=-1),
            torch.cat([En_cal, S_cal_n * 0.25], dim=-1),
            torch.cat([En_ev, S_ev_n * 0.25], dim=-1),
            torch.cat([En_hd, S_hd_n * 0.25], dim=-1),
            torch.cat([En_au, S_au_n * 0.25], dim=-1),
            128, 1e-3, 3e-2,
        ),
    }

    report = {}
    saved_models = {}

    for name, (Xtr, Xcal, Xev, Xhd, Xau, hdim, lr, wd) in configs.items():
        m = train_probe(
            Xtr, y_tr, Xcal, y_cal,
            hidden_dim=hdim, lr=lr, weight_decay=wd,
        )
        saved_models[name] = m
        with torch.no_grad():
            p_ev = torch.sigmoid(m(Xev)).numpy()
            p_hd = torch.sigmoid(m(Xhd)).numpy()
            p_au = torch.sigmoid(m(Xau)).numpy()

        win_mask = np.array([r["meta"]["granularity"] == "window" for r in eval_rows])
        sgl_mask = ~win_mask

        # Bucketed self-audit
        audit_buckets = {}
        for i, r in enumerate(audit_rows):
            b = r["meta"]["bucket"]
            audit_buckets.setdefault(b, []).append(float(p_au[i]))
        audit_summary = {
            b: {
                "n": len(vals),
                "mean_ai_score_pct": round(float(np.mean(vals)) * 100, 1),
                "median_ai_score_pct": round(float(np.median(vals)) * 100, 1),
                "flagged_ai_rate_pct": round(float(np.mean([v >= 0.5 for v in vals])) * 100, 1),
            }
            for b, vals in audit_buckets.items()
        }

        report[name] = {
            "temperature": round(float(torch.exp(m.log_temp).item()), 4),
            "blind_eval_all": eval_metrics(y_ev, p_ev),
            "blind_eval_windows": eval_metrics(y_ev[win_mask], p_ev[win_mask]),
            "blind_eval_singles": eval_metrics(y_ev[sgl_mask], p_ev[sgl_mask]),
            "hard_eval_topic_matched": eval_metrics(y_hd, p_hd),
            "zero_leakage_self_audit": audit_summary,
        }

    # Save best deployable hybrid probe + embedding-only probe
    torch.save({
        "version": 1,
        "base_model": args.model_dir,
        "style_scale": 0.25,
        "style_mean": s_mean.squeeze(0),
        "style_std": s_std.squeeze(0),
        "hybrid_state_dict": saved_models["laya_hybrid"].state_dict(),
        "hybrid_in_dim": int(En_tr.shape[1] + S_tr_n.shape[1]),
        "hybrid_hidden_dim": 128,
        "emb_only_state_dict": saved_models["laya_emb_only"].state_dict(),
        "emb_only_in_dim": int(En_tr.shape[1]),
        "emb_only_hidden_dim": 128,
    }, out_dir / "probe.pt")

    summary = json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False)
    (out_dir / "report.json").write_text(summary, encoding="utf-8")
    print(summary)


if __name__ == "__main__":
    main()
