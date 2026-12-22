"""One-off: summarize MLR_Review_Checklist.xlsx (areas, items)."""

from __future__ import annotations

import sys

import pandas as pd

path = sys.argv[1]
df = pd.read_excel(path)
print("total checks:", len(df))
print()
print(df.groupby(["Review Area", "Sub-Category"]).size().to_string())
print()
print("--- all checklist items ---")
for _, row in df.iterrows():
    print(f"{row['Review Area']:<12}| {row['Checklist Item']}")
