"""Run the frozen, descriptive BM25/RRF pilot on a seeded synthetic fixture."""
import json
import math
import random
import re
from collections import Counter
from pathlib import Path

from fastembed import TextEmbedding

MODEL = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
CACHE = "/model-cache"
METRIC = "Document-level Recall@5"
TOPICS = [
    ("solar panels", "photovoltaic modules"), ("wind turbines", "aerogenerators"),
    ("water quality", "aquatic purity"), ("urban traffic", "city congestion"),
    ("soil erosion", "topsoil loss"), ("hearing protection", "noise shielding"),
    ("crop irrigation", "field watering"), ("warehouse stock", "inventory levels"),
    ("building insulation", "thermal barriers"), ("train schedules", "railway timetables"),
    ("forest regrowth", "woodland recovery"), ("library lending", "book circulation"),
    ("coastal flooding", "shoreline inundation"), ("road paving", "asphalt surfacing"),
    ("electric batteries", "rechargeable cells"), ("street lighting", "public illumination"),
    ("weather forecasts", "meteorological predictions"), ("bridge inspection", "viaduct assessment"),
    ("recycling bins", "waste sorting containers"), ("public parks", "municipal green spaces"),
]
AIMS = [
    ("installation", "setting up"), ("maintenance", "routine upkeep"),
    ("monitoring", "ongoing observation"), ("evaluation", "measuring outcomes"),
    ("cost planning", "budget estimation"), ("safety review", "risk assessment"),
]


def fixture():
    rng = random.Random(42)
    pairs = []
    for topic, synonym in TOPICS:
        for aim, paraphrase in AIMS:
            index = len(pairs)
            text = f"A field guide to {aim} for {topic}. This handbook covers practical {aim} and planning for {topic}."
            query = rng.choice((f"{topic} {aim}", f"{synonym} {paraphrase}", f"{topic} {paraphrase}"))
            pairs.append((index, text, query))
    rng.shuffle(pairs)
    return pairs[:80], pairs[80:]


def tokens(text):
    return re.findall(r"[a-z0-9]+", text.lower())


def compare(partition, encoder, constants):
    docs = [record[1] for record in partition]
    queries = [record[2] for record in partition]
    counts = [Counter(tokens(doc)) for doc in docs]
    average = sum(sum(c.values()) for c in counts) / len(docs)
    frequencies = Counter(term for c in counts for term in c)
    doc_vectors = list(encoder.embed(docs))
    query_vectors = list(encoder.embed(queries))
    rows = {k: [] for k in constants}
    for target, (query, vector) in enumerate(zip(queries, query_vectors)):
        def bm25(doc):
            count = counts[doc]
            norm = 1.2 * (0.25 + 0.75 * sum(count.values()) / average)
            return sum(math.log1p((len(docs) - frequencies[t] + 0.5) / (frequencies[t] + 0.5))
                       * count[t] * 2.2 / (count[t] + norm) for t in set(tokens(query)) if count[t])

        sparse = sorted(range(len(docs)), key=lambda d: (-bm25(d), partition[d][0]))
        dense = sorted(range(len(docs)), key=lambda d: (-float(doc_vectors[d] @ vector), partition[d][0]))
        sr = {doc: rank for rank, doc in enumerate(sparse, 1)}
        dr = {doc: rank for rank, doc in enumerate(dense, 1)}
        for k in constants:
            fused = sorted(range(len(docs)), key=lambda d: (-(1/(k + sr[d]) + 1/(k + dr[d])), partition[d][0]))
            rrf_rank = fused.index(target) + 1
            rows[k].append({"query": query, "relevant_document": partition[target][0],
                            "bm25_rank": sr[target], "rrf_rank": rrf_rank,
                            "recall_difference": int(rrf_rank <= 5) - int(sr[target] <= 5)})
    return rows


def run():
    development, test = fixture()
    encoder = TextEmbedding(MODEL, cache_dir=CACHE, local_files_only=True, threads=2)
    tuning = compare(development, encoder, (10, 30, 60))
    dev_scores = {k: sum(row["rrf_rank"] <= 5 for row in rows) / len(rows) for k, rows in tuning.items()}
    k = max(dev_scores, key=lambda value: (dev_scores[value], value))
    rows = compare(test, encoder, (k,))[k]
    bm25 = sum(row["bm25_rank"] <= 5 for row in rows) / len(rows)
    rrf = sum(row["rrf_rank"] <= 5 for row in rows) / len(rows)
    return {
        "summary": {"baseline": "BM25", "metric": METRIC, "baselineValue": bm25, "proposedValue": rrf},
        "details": {"seed": 42, "development_documents": 80, "test_documents": 40,
                    "test_queries": 40, "relevant_per_query": 1, "encoder": MODEL, "rrf_k": k,
                    "development_scores": dev_scores, "queries": rows},
        "code": Path(__file__).read_text(encoding="utf-8"),
    }


if __name__ == "__main__":
    print(json.dumps(run(), allow_nan=False))
