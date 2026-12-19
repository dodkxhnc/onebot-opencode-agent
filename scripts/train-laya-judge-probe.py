#!/usr/bin/env python3
"""Fit a CPU-only speech probe; choose models and thresholds on val, then open test."""
import argparse
import hashlib
import json
import os
import sys
import tempfile
import time
from importlib.metadata import version
from pathlib import Path

import numpy as np
import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from services.judge_probe import (BASE_MODEL, FEATURES, POOLING, SCHEMA_VERSION, SPEECH_QUESTION,
                                  MODEL_FILES, file_digest, make_head, pool_speech_rows, text_features)
from services.laya_server import QUESTIONS

SPLITS = ('train', 'train-extra', 'val', 'test')


@torch.inference_mode()
def encode(model_path, texts, batch_size, progress_path):
    import laya
    from laya.common import _can_use_cpu_windows, _cpu_window_encoder, collate_items

    # Laya may normalize tokenizer_config.json during load. Give it a disposable
    # copy of that file, with read-only use of links to all other model files.
    with tempfile.TemporaryDirectory(prefix='judge-model-') as tmp:
        view = Path(tmp)
        (view / 'tokenizer').mkdir()
        for source in model_path.iterdir():
            if source.name != 'tokenizer':
                (view / source.name).symlink_to(source.resolve())
        for source in (model_path / 'tokenizer').iterdir():
            target = view / 'tokenizer' / source.name
            if source.name == 'tokenizer_config.json':
                target.write_bytes(source.read_bytes())
            else:
                target.symlink_to(source.resolve())
        agent = laya.load(str(view), device='cpu')
        model_files = {name: file_digest(view / name) for name in MODEL_FILES}
        if agent.parallel_options or agent.cfg.get('encoder') != 'jhu-clsp/mmBERT-base':
            raise ValueError(f'Expected sequential {BASE_MODEL}')
        encoder = agent.model.encoder.eval()
        encoder.requires_grad_(False)
        internal = {name: agent._to_internal(question) for name, question in QUESTIONS.items()}
        encoded = []
        for text in texts:
            items = agent._encode_state(text, list(internal), internal)
            if any(item['state_stats']['truncated'] for item in items):
                raise ValueError('A dataset window was truncated; use the model that produced the decisions')
            encoded.append(items[:1])  # Only the speech row goes through the encoder.
        order = sorted(range(len(texts)), key=lambda i: len(encoded[i][0]['ids']))
        shape = (len(texts), 2 * encoder.config.hidden_size)
        result = torch.empty(shape)
        completed = 0
        if progress_path.exists():
            with np.load(progress_path, allow_pickle=False) as saved:
                completed = int(saved['completed'])
                saved_vectors = saved['vectors']
                if (not 0 <= completed <= len(order) or saved_vectors.shape != (completed, shape[1])
                        or saved_vectors.dtype != np.float32 or not np.isfinite(saved_vectors).all()):
                    raise ValueError(f'Invalid partial cache: {progress_path}')
                result[order[:completed]] = torch.from_numpy(saved_vectors)
        for start in range(completed, len(order), batch_size):
            indices = order[start:start + batch_size]
            batch = collate_items([encoded[i] for i in indices], agent.tok.pad_token_id)
            ids, mask = batch['input_ids'], batch['attention_mask']
            with torch.autocast('cpu', dtype=agent.dtype_for(2), enabled=agent.amp_enabled):
                if _can_use_cpu_windows(encoder, ids, mask):
                    hidden = _cpu_window_encoder(encoder, ids, mask)
                else:
                    hidden = encoder(input_ids=ids, attention_mask=mask).last_hidden_state
            result[indices] = pool_speech_rows(hidden, mask)
            done = start + len(indices)
            if (start - completed) % (batch_size * 10) == 0 or done == len(order):
                def save_progress(path):
                    with path.open('wb') as handle:
                        np.savez(handle, completed=done, vectors=result[order[:done]].numpy())

                atomic_write(progress_path, save_progress)
                print(f'Encoded {done}/{len(order)} unique windows', flush=True)
    return result.numpy(), model_files


def atomic_write(path, write):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=f'.{path.name}-', delete=False) as handle:
        temporary = Path(handle.name)
    try:
        write(temporary)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def load_data(args):
    manifest = json.loads((args.dataset / 'manifest.json').read_text())
    if manifest['schema_version'] != 1:
        raise ValueError('Unsupported dataset manifest schema')
    rows = {}
    for split in SPLITS:
        path = args.dataset / f'{split}.jsonl'
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != manifest['datasets'][split]['sha256']:
            raise ValueError(f'{path} differs from manifest; rebuild dataset')
        rows[split] = [json.loads(line) for line in data.split(b'\n') if line]
    latest = manifest['latest_prompt_sha']
    for split in ('train', 'val', 'test'):
        if any(row['prompt_sha'] != latest for row in rows[split]):
            raise ValueError(f'{split} must use only prompt {latest}')
        if {row['label'] for row in rows[split]} != {0, 1}:
            raise ValueError(f'{split} requires both labels')
    return manifest, rows


def embeddings(args, manifest, rows):
    started = time.perf_counter()
    if version('laya') != '0.4.31':
        raise ValueError('Judge probe requires Laya 0.4.31')
    signature = {
        'laya': version('laya'), 'transformers': version('transformers'), 'torch': version('torch'),
        'pooling': POOLING, 'questions': QUESTIONS,
        'model_files': {name: file_digest(args.model / name) for name in MODEL_FILES},
        'splits': {split: manifest['datasets'][split]['sha256'] for split in SPLITS},
    }
    key = hashlib.sha256(json.dumps(signature, sort_keys=True).encode()).hexdigest()[:20]
    cache = args.dataset / f'embeddings-{key}.npz'
    if cache.exists():
        width = 2 * json.loads((args.model / 'encoder/config.json').read_text())['hidden_size']
        try:
            with np.load(cache, allow_pickle=False) as stored:
                values = {split: stored[split] for split in SPLITS}
                original = json.loads(stored['metadata'].item())
            if set(original['model_files']) != set(MODEL_FILES) or not all(
                       value.shape == (len(rows[split]), width) and value.dtype == np.float32
                       and np.isfinite(value).all() for split, value in values.items()):
                raise ValueError('invalid embedding shape, type or values')
        except (KeyError, ValueError, OSError) as exc:
            print(f'Rebuilding invalid embedding cache ({type(exc).__name__})', flush=True)
        else:
            return values, {'cache_hit': True, 'seconds': time.perf_counter() - started,
                            **original, 'signature': signature}
    texts = list(dict.fromkeys(row['input'] for split in SPLITS for row in rows[split]))
    index = {text: i for i, text in enumerate(texts)}
    progress = cache.with_suffix('.partial.npz')
    vectors, model_files = encode(args.model, texts, args.batch_size, progress)
    values = {split: vectors[np.array([index[row['input']] for row in rows[split]], dtype=int)] for split in SPLITS}
    original = {'unique_windows': len(texts), 'cold_seconds': time.perf_counter() - started, 'model_files': model_files}

    def save(path):
        with path.open('wb') as handle:
            np.savez(handle, metadata=json.dumps(original), **values)

    atomic_write(cache, save)
    progress.unlink(missing_ok=True)
    return values, {'cache_hit': False, 'seconds': time.perf_counter() - started,
                    **original, 'signature': signature}


RECALL_TARGETS = (0.95, 0.90, 0.85)
# Leave a small margin for batched CPU logits vs single-window runtime scores.
THRESHOLD_MARGIN = 1e-6


def cohorts(rows, high_volume_groups):
    groups = np.array([row['group_id'] for row in rows], dtype=str)
    masks = {'overall': np.ones(len(groups), dtype=bool)}
    if high_volume_groups:
        high_volume = np.isin(groups, high_volume_groups)
        masks.update(high_volume=high_volume, other_groups=~high_volume)
    per_group = {group: groups == group for group in sorted(set(groups))}
    return masks, per_group


def group_weights(rows):
    _, inverse, counts = np.unique([row['group_id'] for row in rows], return_inverse=True, return_counts=True)
    # Square-root inverse frequency boosts smaller groups without assigning a
    # singleton the same aggregate weight as an entire established group.
    weights = counts[inverse].astype(float) ** -0.5
    return (weights / weights.mean()).astype(np.float32)


def recall_threshold(labels, scores, target):
    positive = np.sort(scores[labels == 1])[::-1]
    if not len(positive):
        return None
    # Keep threshold ties; threshold is the last positive we need to retain.
    return float(positive[int(np.ceil(target * len(positive))) - 1])


def select_thresholds(labels, scores, masks):
    positive_masks = [mask for mask in masks.values() if np.any(labels[mask] == 1)]
    return {str(target): max(0.0, min(recall_threshold(labels[m], scores[m], target) for m in positive_masks)
                            - THRESHOLD_MARGIN)
            for target in RECALL_TARGETS}


def at_threshold(labels, scores, threshold):
    kept = scores >= threshold
    tp = int(np.sum(kept & (labels == 1)))
    fp = int(np.sum(kept & (labels == 0)))
    fn = int(np.sum(~kept & (labels == 1)))
    tn = int(np.sum(~kept & (labels == 0)))
    return {'threshold': threshold, 'tp': tp, 'fp': fp, 'fn': fn, 'tn': tn,
            'recall': tp / (tp + fn) if tp + fn else None,
            'silent_filtered': tn / (tn + fp) if tn + fp else None,
            'precision': tp / (tp + fp) if tp + fp else None}


def score_metrics(labels, scores):
    from sklearn.metrics import average_precision_score, roc_auc_score

    pos = int(labels.sum())
    neg = len(labels) - pos
    if not len(labels):
        return dict(n=0, pos=0, neg=0, roc_auc=None, pr_auc_ap=None, brier=None, ece=None)
    bins = np.minimum((scores * 10).astype(int), 9)
    ece = sum(abs(np.sum((labels - scores)[bins == i])) for i in range(10)) / len(labels)
    return dict(n=len(labels), pos=pos, neg=neg,
                roc_auc=float(roc_auc_score(labels, scores)) if pos and neg else None,
                pr_auc_ap=float(average_precision_score(labels, scores)) if pos and neg else None,
                brier=float(np.mean((scores - labels) ** 2)), ece=float(ece))


def split_metrics(labels, scores, masks, thresholds):
    return {group: {**score_metrics(labels[m], scores[m]),
                    'work_points': {target: at_threshold(labels[m], scores[m], value)
                                    for target, value in thresholds.items()}}
            for group, m in masks.items()}


def audit_cases(labels, scores, masks, thresholds):
    def examples(indices):
        ordered = indices[np.argsort(scores[indices])]
        if len(ordered) > 5:
            ordered = ordered[np.linspace(0, len(ordered) - 1, 5, dtype=int)]
        return [{'line': int(i) + 1, 'prob': float(scores[i])} for i in ordered]

    return {group: {target: {'false_negative': examples(np.flatnonzero(m & (labels == 1) & (scores < value))),
                             'true_negative': examples(np.flatnonzero(m & (labels == 0) & (scores < value)))}
                    for target, value in thresholds.items()} for group, m in masks.items()}


def test_frontier(labels, scores, masks):
    """Descriptive test-only frontier; never feed these thresholds back into the model."""
    frontier = {}
    for group, mask in masks.items():
        if not np.any(labels[mask] == 1):
            continue
        thresholds = {str(target): recall_threshold(labels[mask], scores[mask], target) for target in RECALL_TARGETS}
        frontier[group] = {
            'work_points': {target: at_threshold(labels[mask], scores[mask], value) for target, value in thresholds.items()},
            'cases': audit_cases(labels, scores, {group: mask}, thresholds)[group],
        }
    return frontier


def fit_mlp(x, y, weights, hidden_dim, dropout, decay):
    torch.manual_seed(42)
    head = make_head(x.shape[1], hidden_dim, dropout)
    loss = torch.nn.functional.binary_cross_entropy_with_logits
    optimizer = torch.optim.AdamW(head.parameters(), lr=0.001, weight_decay=decay)
    x, y, weights = map(torch.from_numpy, (x, y.astype(np.float32), weights))
    for _ in range(30):
        for index in torch.randperm(len(y)).split(64):
            optimizer.zero_grad()
            cost = loss(head(x[index]).flatten(), y[index], weight=weights[index])
            cost.backward()
            optimizer.step()
    return head.eval()


@torch.inference_mode()
def logits(head, values):
    return head(torch.from_numpy(values)).flatten().numpy().astype(np.float64)


def train(args, manifest, rows, vectors, extraction):
    from scipy.special import expit
    from sklearn.linear_model import LogisticRegression

    started = time.perf_counter()
    val_rows = rows['val']
    val_y = np.array([row['label'] for row in val_rows])
    val_masks, val_groups = cohorts(val_rows, manifest.get('high_volume_groups', []))
    ranking_masks = {name: mask for name, mask in val_masks.items() if name != 'overall'} or val_groups
    trials = []
    winners = {}
    pools = ['latest', 'with_older'] if rows['train-extra'] else ['latest']
    for pool in pools:
        training_rows = rows['train'] + (rows['train-extra'] if pool == 'with_older' else [])
        train_y = np.array([row['label'] for row in training_rows])
        emb = np.concatenate((vectors['train'], vectors['train-extra'])) if pool == 'with_older' else vectors['train']
        for use_features in (False, True):
            x = with_features(emb, training_rows) if use_features else emb
            val_x = with_features(vectors['val'], val_rows) if use_features else vectors['val']
            mean = x.mean(axis=0)
            scale = x.std(axis=0).clip(1e-4)
            x = (x - mean) / scale
            val_x = (val_x - mean) / scale
            for weighting, weights in [('original', np.ones(len(train_y), dtype=np.float32)),
                                       ('balanced_groups', group_weights(training_rows))]:
                configurations = [('logistic', {'C': c}) for c in (0.0001, 0.001, 0.01, 0.1, 1.0)]
                if use_features:
                    configurations += [('mlp', {'hidden_dim': 32, 'dropout': 0.35, 'decay': d}) for d in (0.01, 0.1)]
                for kind, config in configurations:
                    if kind == 'logistic':
                        fitted = LogisticRegression(C=config['C'], max_iter=1000, tol=1e-5).fit(x, train_y, sample_weight=weights)
                        head = make_head(x.shape[1])
                        with torch.no_grad():
                            head.weight.copy_(torch.from_numpy(fitted.coef_))
                            head.bias.copy_(torch.from_numpy(fitted.intercept_))
                    else:
                        head = fit_mlp(x, train_y, weights, **config)
                    val_logits = logits(head, val_x)
                    scores = expit(val_logits)
                    thresholds = select_thresholds(val_y, scores, val_masks)
                    metrics = split_metrics(val_y, scores, val_masks, thresholds)
                    # Rank for the actual veto use: mean Silent savings across
                    # cohorts and high-recall operating points; break ties by AP.
                    work = [at_threshold(val_y[mask], scores[mask], value)['silent_filtered']
                            for mask in ranking_masks.values() if np.any(val_y[mask] == 0)
                            for value in thresholds.values()]
                    key = (float(np.mean(work)) if work else 0.0, metrics['overall']['pr_auc_ap'])
                    trial = dict(model=kind, config=config, weighting=weighting, pool=pool,
                                 features='hybrid' if use_features else 'embeddings', val_score=key[0], val=metrics)
                    trials.append(trial)
                    family = (trial['features'], kind, weighting, pool)
                    if family not in winners or key > winners[family][0]:
                        winners[family] = (key, trial, head, mean, scale, use_features, val_logits)

    best_family = max(winners, key=lambda family: winners[family][0])
    calibrated = {}
    for family, (_, _, _, _, _, _, val_logits) in winners.items():
        platt = LogisticRegression(C=1.0, tol=1e-8).fit(val_logits[:, None], val_y)
        slope, intercept = float(platt.coef_[0, 0]), float(platt.intercept_[0])
        if slope <= 0:
            slope, intercept = 1.0, 0.0
        calibration = {'method': 'platt' if (slope, intercept) != (1.0, 0.0) else 'identity',
                       'slope': slope, 'intercept': intercept}
        val_scores = expit(val_logits * slope + intercept)
        calibrated[family] = (calibration, val_scores, select_thresholds(val_y, val_scores, val_masks))
    selection_seconds = time.perf_counter() - started

    test_rows = rows['test']
    test_y = np.array([row['label'] for row in test_rows])
    test_masks, test_groups = cohorts(test_rows, manifest.get('high_volume_groups', []))
    comparisons = []
    for family, (_, trial, head, mean, scale, use_features, _) in winners.items():
        calibration, _, thresholds = calibrated[family]
        values = with_features(vectors['test'], test_rows) if use_features else vectors['test']
        scores = expit(logits(head, (values - mean) / scale) * calibration['slope'] + calibration['intercept'])
        comparisons.append({'trial': trial, 'calibration': calibration,
                            'test': split_metrics(test_y, scores, test_masks, thresholds)})

    _, winner, head, mean, scale, use_features, _ = winners[best_family]
    calibration, val_scores, thresholds = calibrated[best_family]
    test_x = with_features(vectors['test'], test_rows) if use_features else vectors['test']
    test_logits = logits(head, (test_x - mean) / scale)
    test_scores = expit(test_logits * calibration['slope'] + calibration['intercept'])
    test_results = split_metrics(test_y, test_scores, test_masks, thresholds)
    test_cases = audit_cases(test_y, test_scores, test_masks, thresholds)
    descriptive_frontier = test_frontier(test_y, test_scores, test_masks)
    base = dict(schema_version=SCHEMA_VERSION, base_model=BASE_MODEL, speech_question=SPEECH_QUESTION, pooling=POOLING,
                calibration=calibration, recommended_threshold=thresholds['0.95'], thresholds=thresholds)
    report = {**base, 'dataset': manifest, 'extraction': extraction, 'selection_seconds': selection_seconds,
              'test_evaluation_seconds': time.perf_counter() - started - selection_seconds,
              'winner': winner, 'trials': trials, 'comparisons': comparisons,
              'threshold_policy': 'single threshold per target, meets target overall and in configured validation cohorts with positives',
              'val_calibrated': {**split_metrics(val_y, val_scores, val_masks, thresholds),
                                 'per_group': split_metrics(val_y, val_scores, val_groups, thresholds)},
              'test': {**test_results, 'per_group': split_metrics(test_y, test_scores, test_groups, thresholds)},
              'test_uncalibrated': {g: score_metrics(test_y[m], expit(test_logits[m])) for g, m in test_masks.items()},
              'test_cases': test_cases, 'test_descriptive_frontier': descriptive_frontier}
    checkpoint = {**base, 'feature_names': list(FEATURES) if use_features else [],
                  'hidden_dim': winner['config'].get('hidden_dim', 0), 'head': head.state_dict(),
                  'mean': torch.from_numpy(mean), 'scale': torch.from_numpy(scale), 'report': 'report.json',
                  'model_files': extraction['model_files']}
    args.out.mkdir(parents=True, exist_ok=True, mode=0o700)
    atomic_write(args.out / 'probe.pt', lambda path: torch.save(checkpoint, path))
    atomic_write(args.out / 'report.json', lambda path: path.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False)))
    print(json.dumps({**base, 'selection_seconds': selection_seconds, 'test': test_results}, ensure_ascii=False, indent=2))


def with_features(vectors, rows):
    features = np.asarray([text_features(row['input']) for row in rows], dtype=np.float32)
    return np.concatenate((vectors, features), axis=1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--threads', type=int, default=2)
    parser.add_argument('--batch-size', type=int, default=12)
    parser.add_argument('--model', type=Path, default=os.environ.get('LAYA_MODEL_PATH') or ROOT / 'data/laya/model')
    parser.add_argument('--dataset', type=Path, default=ROOT / 'data/laya/datasets/judge')
    parser.add_argument('--out', type=Path, default=ROOT / 'data/laya/models/judge-probe')
    parser.add_argument('--extract-only', action='store_true')
    args = parser.parse_args()
    if args.threads < 1 or args.batch_size < 1:
        parser.error('--threads and --batch-size must be positive')
    os.environ['TOKENIZERS_PARALLELISM'] = 'false'
    os.environ.setdefault('HF_HUB_OFFLINE', '1')
    os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')
    for variable in ('OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'NUMEXPR_NUM_THREADS', 'TORCH_NUM_THREADS'):
        os.environ[variable] = str(args.threads)
    from threadpoolctl import threadpool_limits

    # Limit thread pools already loaded by NumPy and PyTorch as well as future imports.
    with threadpool_limits(limits=args.threads):
        torch.set_num_threads(args.threads)
        torch.set_num_interop_threads(1)
        manifest, rows = load_data(args)
        vectors, extraction = embeddings(args, manifest, rows)
        print(json.dumps({k: extraction[k] for k in ('cache_hit', 'unique_windows', 'seconds')}), flush=True)
        if not args.extract_only:
            train(args, manifest, rows, vectors, extraction)


if __name__ == '__main__':
    main()
